import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb } from "./helpers.js";

let server: Server;
let base: string;

async function startApp(apiKey?: string): Promise<{ server: Server; base: string; db: SqlDriver }> {
  const db = await memDb();
  const pricing = await new PricingCatalog(db).load();
  const app = createApp({ db, pricing, apiKey });
  const srv: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server: srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`, db };
}

beforeAll(async () => {
  ({ server, base } = await startApp());
});

afterAll(() => {
  server.close();
});

describe("API", () => {
  it("responds to health checks with the backend and rollup state", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      backend: string;
      rolledThrough: string | null;
      rawPrunedBefore: string | null;
    };
    expect(body.status).toBe("ok");
    expect(body.backend).toBe("sqlite");
    expect(body.rolledThrough).toBeNull();
    expect(body.rawPrunedBefore).toBeNull();
  });

  it("ingests a single event and computes cost from the catalog", async () => {
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: "chat-app",
        model: "claude-opus-4-8",
        promptTokens: 1_000_000,
        completionTokens: 100_000,
      }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { inserted: number }).inserted).toBe(1);

    const summaryRes = await fetch(`${base}/metrics/summary?project=chat-app`);
    const s = (await summaryRes.json()) as { current: { costUsd: number; events: number } };
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(7.5, 4); // $5 + $2.5
  });

  it("ingests a batch of events", async () => {
    const events = Array.from({ length: 5 }, (_, i) => ({
      project: "batch-project",
      model: "claude-haiku-4-5",
      promptTokens: 100 + i,
      completionTokens: 10,
    }));
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { inserted: number }).inserted).toBe(5);
  });

  it("rejects malformed events", async () => {
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "x", model: "m", promptTokens: -5, completionTokens: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("serves timeseries with token composition and breakdown", async () => {
    const ts = await fetch(`${base}/metrics/timeseries?days=7`);
    expect(ts.status).toBe(200);
    const tsBody = (await ts.json()) as {
      interval: string;
      points: Array<{ cacheReadTokens: number; cacheWriteTokens: number }>;
    };
    expect(tsBody.interval).toBe("day");
    expect(tsBody.points.length).toBeGreaterThan(0);
    expect(tsBody.points[0].cacheReadTokens).toBeDefined();
    expect(tsBody.points[0].cacheWriteTokens).toBeDefined();

    const bd = await fetch(`${base}/metrics/breakdown?by=model`);
    const bdBody = (await bd.json()) as { rows: Array<{ key: string }> };
    expect(bdBody.rows.map((r) => r.key)).toContain("claude-opus-4-8");

    const bdTokens = await fetch(`${base}/metrics/breakdown?by=project&orderBy=tokens`);
    expect(bdTokens.status).toBe(200);
  });

  it("rejects unknown breakdown dimensions", async () => {
    const res = await fetch(`${base}/metrics/breakdown?by=nope`);
    expect(res.status).toBe(400);
  });

  it("serves anomalies", async () => {
    const res = await fetch(`${base}/anomalies`);
    expect(res.status).toBe(200);
    expect(Array.isArray(((await res.json()) as { anomalies: unknown[] }).anomalies)).toBe(true);
  });

  it("reports and runs rollup maintenance", async () => {
    const state = await fetch(`${base}/maintenance/rollup`);
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ rolledThrough: "", rawPrunedBefore: "" });

    const run = await fetch(`${base}/maintenance/rollup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(run.status).toBe(200);
    const body = (await run.json()) as { daysRolled: string[]; rawEventsPruned: number };
    expect(Array.isArray(body.daysRolled)).toBe(true);
    expect(body.rawEventsPruned).toBe(0);
  });

  it("rejects an out-of-range retention window", async () => {
    const res = await fetch(`${base}/maintenance/rollup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retentionDays: -5 }),
    });
    expect(res.status).toBe(400);
  });

  it("manages budgets", async () => {
    const create = await fetch(`${base}/budgets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "chat-app", period: "monthly", limitUsd: 500 }),
    });
    expect(create.status).toBe(201);
    const body = (await create.json()) as {
      budgets: Array<{
        id: number;
        project: string;
        spendUsd: number;
        forecast: { burnRateUsdPerDay: number; daysToExhaustion: number | null };
      }>;
    };
    const budget = body.budgets.find((b) => b.project === "chat-app");
    expect(budget).toBeDefined();
    expect(budget!.spendUsd).toBeGreaterThan(0);
    expect(budget!.forecast).toBeDefined();
    expect(typeof budget!.forecast.burnRateUsdPerDay).toBe("number");

    const del = await fetch(`${base}/budgets/${budget!.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
  });

  it("exposes and overrides pricing", async () => {
    const list = await fetch(`${base}/pricing`);
    const models = ((await list.json()) as { models: Record<string, unknown> }).models;
    expect(models["claude-opus-4-8"]).toBeDefined();

    const put = await fetch(`${base}/pricing/custom-model`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inputPerMTok: 1.5, outputPerMTok: 6 }),
    });
    expect(put.status).toBe(200);
    const updated = await fetch(`${base}/pricing`);
    const updatedModels = ((await updated.json()) as { models: Record<string, { inputPerMTok: number }> }).models;
    expect(updatedModels["custom-model"].inputPerMTok).toBe(1.5);
  });

  it("serves recommendations", async () => {
    const res = await fetch(`${base}/recommendations`);
    expect(res.status).toBe(200);
    expect(Array.isArray(((await res.json()) as { recommendations: unknown[] }).recommendations)).toBe(true);
  });

  it("manages alert channels without exposing secrets, and runs checks", async () => {
    const create = await fetch(`${base}/alerts/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://example.com/hook",
        secret: "hook-secret-1",
        minSeverity: "critical",
        projectFilter: "chat-app",
        format: "slack",
      }),
    });
    expect(create.status).toBe(201);
    const created = (await create.json()) as { id: number; hasSecret: boolean; format: string };
    expect(created.hasSecret).toBe(true);
    expect(created.format).toBe("slack");

    const list = await fetch(`${base}/alerts/channels`);
    const channels = ((await list.json()) as { channels: Array<Record<string, unknown>> }).channels;
    expect(channels).toHaveLength(1);
    expect(channels[0].hasSecret).toBe(true);
    expect(channels[0].secret).toBeUndefined();
    expect(channels[0].minSeverity).toBe("critical");
    expect(channels[0].projectFilter).toBe("chat-app");

    const check = await fetch(`${base}/alerts/check`, { method: "POST" });
    expect(check.status).toBe(200);
    expect(Array.isArray(((await check.json()) as { fired: unknown[] }).fired)).toBe(true);

    const history = await fetch(`${base}/alerts/history`);
    expect(history.status).toBe(200);

    const del = await fetch(`${base}/alerts/channels/${created.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
  });
});

describe("API auth", () => {
  it("enforces x-api-key when configured", async () => {
    const { server: authServer, base: authBase } = await startApp("secret");
    try {
      expect((await fetch(`${authBase}/health`)).status).toBe(200); // health stays open
      expect((await fetch(`${authBase}/metrics/summary`)).status).toBe(401);
      expect(
        (await fetch(`${authBase}/metrics/summary`, { headers: { "x-api-key": "secret" } })).status,
      ).toBe(200);
    } finally {
      authServer.close();
    }
  });
});
