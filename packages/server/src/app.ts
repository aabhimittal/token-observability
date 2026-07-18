import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { insertEvent, type Db } from "./db.js";
import {
  BREAKDOWN_DIMENSIONS,
  breakdown,
  summary,
  timeseries,
  type BreakdownDimension,
  type Filters,
} from "./analytics.js";
import { PricingCatalog } from "./pricing.js";
import { budgetStatus, recommendations } from "./recommendations.js";

const eventSchema = z.object({
  ts: z.string().datetime({ offset: true }).optional(),
  project: z.string().min(1).max(200),
  provider: z.string().max(200).optional(),
  model: z.string().min(1).max(200),
  operation: z.string().max(200).optional(),
  userId: z.string().max(200).optional(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  latencyMs: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  promptHash: z.string().max(200).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const ingestSchema = z.union([eventSchema, z.object({ events: z.array(eventSchema).min(1).max(1000) })]);

const budgetSchema = z.object({
  project: z.string().min(1).max(200),
  period: z.enum(["daily", "monthly"]),
  limitUsd: z.number().positive(),
});

const pricingSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

function parseFilters(req: Request): Filters {
  const q = req.query;
  const str = (k: string) => (typeof q[k] === "string" && q[k] ? (q[k] as string) : undefined);
  const filters: Filters = {
    project: str("project"),
    model: str("model"),
    provider: str("provider"),
    operation: str("operation"),
    from: str("from"),
    to: str("to"),
  };
  const days = str("days");
  if (days && !filters.from && !filters.to) {
    const n = Number(days);
    if (Number.isFinite(n) && n > 0 && n <= 365) {
      const now = new Date();
      filters.to = now.toISOString();
      filters.from = new Date(now.getTime() - n * 86_400_000).toISOString();
    }
  }
  return filters;
}

export interface AppOptions {
  db: Db;
  apiKey?: string;
}

export function createApp({ db, apiKey }: AppOptions): Express {
  const app = express();
  const pricing = new PricingCatalog(db);
  app.use(express.json({ limit: "5mb" }));

  const api = express.Router();

  if (apiKey) {
    api.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === "/health") return next();
      const provided = req.header("x-api-key") ?? req.header("authorization")?.replace(/^Bearer /, "");
      if (provided !== apiKey) {
        res.status(401).json({ error: "invalid or missing API key" });
        return;
      }
      next();
    });
  }

  api.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "tokenlens", time: new Date().toISOString() });
  });

  api.post("/events", (req, res) => {
    const parsed = ingestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid event payload", details: parsed.error.flatten() });
      return;
    }
    const events = "events" in parsed.data ? parsed.data.events : [parsed.data];
    const ids: number[] = [];
    db.exec("BEGIN");
    try {
      for (const e of events) {
        const costUsd =
          e.costUsd ??
          pricing.cost(e.model, {
            promptTokens: e.promptTokens,
            completionTokens: e.completionTokens,
            cacheReadTokens: e.cacheReadTokens,
            cacheWriteTokens: e.cacheWriteTokens,
          });
        ids.push(insertEvent(db, { ...e, costUsd }));
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    res.status(201).json({ inserted: ids.length, ids });
  });

  api.get("/events", (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const rows = db
      .prepare("SELECT * FROM events ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?")
      .all(limit, offset);
    res.json({ events: rows });
  });

  api.get("/metrics/summary", (req, res) => {
    res.json(summary(db, parseFilters(req)));
  });

  api.get("/metrics/timeseries", (req, res) => {
    const interval = req.query.interval === "hour" ? "hour" : "day";
    res.json({ interval, points: timeseries(db, parseFilters(req), interval) });
  });

  api.get("/metrics/breakdown", (req, res) => {
    const by = (req.query.by as BreakdownDimension) || "model";
    if (!BREAKDOWN_DIMENSIONS.includes(by)) {
      res.status(400).json({ error: `by must be one of ${BREAKDOWN_DIMENSIONS.join(", ")}` });
      return;
    }
    res.json({ by, rows: breakdown(db, parseFilters(req), by) });
  });

  api.get("/recommendations", (req, res) => {
    res.json({ recommendations: recommendations(db, pricing, parseFilters(req)) });
  });

  api.get("/pricing", (_req, res) => {
    res.json({ models: pricing.list() });
  });

  api.put("/pricing/:model", (req, res) => {
    const parsed = pricingSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid pricing payload", details: parsed.error.flatten() });
      return;
    }
    pricing.set(req.params.model, parsed.data);
    res.json({ model: req.params.model, pricing: pricing.get(req.params.model) });
  });

  api.get("/budgets", (_req, res) => {
    res.json({ budgets: budgetStatus(db) });
  });

  api.post("/budgets", (req, res) => {
    const parsed = budgetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid budget payload", details: parsed.error.flatten() });
      return;
    }
    const { project, period, limitUsd } = parsed.data;
    db.prepare(
      `INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(project, period) DO UPDATE SET limit_usd = excluded.limit_usd`,
    ).run(project, period, limitUsd, new Date().toISOString());
    res.status(201).json({ budgets: budgetStatus(db) });
  });

  api.delete("/budgets/:id", (req, res) => {
    const result = db.prepare("DELETE FROM budgets WHERE id = ?").run(Number(req.params.id));
    if (result.changes === 0) {
      res.status(404).json({ error: "budget not found" });
      return;
    }
    res.status(204).end();
  });

  app.use("/api/v1", api);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "internal server error" });
  });

  return app;
}
