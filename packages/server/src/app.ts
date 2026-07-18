import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { insertEvent } from "./db.js";
import type { SqlDriver } from "./storage.js";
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
import { addChannel, alertHistory, checkBudgetAlerts, listChannels, removeChannel } from "./alerts.js";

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

const channelSchema = z.object({
  url: z.string().url().max(2000),
  secret: z.string().min(8).max(200).optional(),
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

/** express@4 doesn't forward rejected promises — wrap async handlers. */
function h(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

export interface AppOptions {
  db: SqlDriver;
  pricing: PricingCatalog;
  apiKey?: string;
}

export function createApp({ db, pricing, apiKey }: AppOptions): Express {
  const app = express();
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
    res.json({ status: "ok", service: "tokenlens", backend: db.dialect, time: new Date().toISOString() });
  });

  api.post(
    "/events",
    h(async (req, res) => {
      const parsed = ingestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid event payload", details: parsed.error.flatten() });
        return;
      }
      const events = "events" in parsed.data ? parsed.data.events : [parsed.data];
      const ids = await db.withTransaction(async () => {
        const inserted: number[] = [];
        for (const e of events) {
          const costUsd =
            e.costUsd ??
            pricing.cost(e.model, {
              promptTokens: e.promptTokens,
              completionTokens: e.completionTokens,
              cacheReadTokens: e.cacheReadTokens,
              cacheWriteTokens: e.cacheWriteTokens,
            });
          inserted.push(await insertEvent(db, { ...e, costUsd }));
        }
        return inserted;
      });
      res.status(201).json({ inserted: ids.length, ids });
    }),
  );

  api.get(
    "/events",
    h(async (req, res) => {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
      const offset = Math.max(Number(req.query.offset) || 0, 0);
      const rows = await db.all("SELECT * FROM events ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?", [
        limit,
        offset,
      ]);
      res.json({ events: rows });
    }),
  );

  api.get(
    "/metrics/summary",
    h(async (req, res) => {
      res.json(await summary(db, parseFilters(req)));
    }),
  );

  api.get(
    "/metrics/timeseries",
    h(async (req, res) => {
      const interval = req.query.interval === "hour" ? "hour" : "day";
      res.json({ interval, points: await timeseries(db, parseFilters(req), interval) });
    }),
  );

  api.get(
    "/metrics/breakdown",
    h(async (req, res) => {
      const by = (req.query.by as BreakdownDimension) || "model";
      if (!BREAKDOWN_DIMENSIONS.includes(by)) {
        res.status(400).json({ error: `by must be one of ${BREAKDOWN_DIMENSIONS.join(", ")}` });
        return;
      }
      const orderBy = req.query.orderBy === "tokens" ? "tokens" : "cost";
      res.json({ by, rows: await breakdown(db, parseFilters(req), by, orderBy) });
    }),
  );

  api.get(
    "/recommendations",
    h(async (req, res) => {
      res.json({ recommendations: await recommendations(db, pricing, parseFilters(req)) });
    }),
  );

  api.get("/pricing", (_req, res) => {
    res.json({ models: pricing.list() });
  });

  api.put(
    "/pricing/:model",
    h(async (req, res) => {
      const parsed = pricingSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid pricing payload", details: parsed.error.flatten() });
        return;
      }
      await pricing.set(req.params.model, parsed.data);
      res.json({ model: req.params.model, pricing: pricing.get(req.params.model) });
    }),
  );

  api.get(
    "/budgets",
    h(async (_req, res) => {
      res.json({ budgets: await budgetStatus(db) });
    }),
  );

  api.post(
    "/budgets",
    h(async (req, res) => {
      const parsed = budgetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid budget payload", details: parsed.error.flatten() });
        return;
      }
      const { project, period, limitUsd } = parsed.data;
      await db.run(
        `INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project, period) DO UPDATE SET limit_usd = EXCLUDED.limit_usd`,
        [project, period, limitUsd, new Date().toISOString()],
      );
      res.status(201).json({ budgets: await budgetStatus(db) });
    }),
  );

  api.delete(
    "/budgets/:id",
    h(async (req, res) => {
      const result = await db.run("DELETE FROM budgets WHERE id = ?", [Number(req.params.id)]);
      if (result.changes === 0) {
        res.status(404).json({ error: "budget not found" });
        return;
      }
      res.status(204).end();
    }),
  );

  // ---- Alerting ----

  api.get(
    "/alerts/channels",
    h(async (_req, res) => {
      const channels = await listChannels(db);
      // Secrets are write-only.
      res.json({
        channels: channels.map(({ secret, ...rest }) => ({ ...rest, hasSecret: secret != null })),
      });
    }),
  );

  api.post(
    "/alerts/channels",
    h(async (req, res) => {
      const parsed = channelSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid channel payload", details: parsed.error.flatten() });
        return;
      }
      const id = await addChannel(db, parsed.data.url, parsed.data.secret);
      res.status(201).json({ id, url: parsed.data.url, hasSecret: parsed.data.secret != null });
    }),
  );

  api.delete(
    "/alerts/channels/:id",
    h(async (req, res) => {
      const removed = await removeChannel(db, Number(req.params.id));
      if (!removed) {
        res.status(404).json({ error: "channel not found" });
        return;
      }
      res.status(204).end();
    }),
  );

  api.get(
    "/alerts/history",
    h(async (req, res) => {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      res.json({ alerts: await alertHistory(db, limit) });
    }),
  );

  api.post(
    "/alerts/check",
    h(async (_req, res) => {
      const fired = await checkBudgetAlerts(db);
      res.json({ fired });
    }),
  );

  app.use("/api/v1", api);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "internal server error" });
  });

  return app;
}
