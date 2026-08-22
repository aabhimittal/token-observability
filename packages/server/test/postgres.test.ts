/**
 * Postgres backend conformance. Runs only when TEST_PG_URL points at a
 * reachable PostgreSQL database (CI provides a postgres:16 service
 * container). Exercises the code paths where the dialects genuinely differ:
 * partial-index upserts, RETURNING vs lastInsertRowid, int8/numeric
 * marshalling, GREATEST vs MAX, and DDL in migrations.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openStorage, type SqlDriver } from "../src/storage.js";
import { PricingCatalog } from "../src/pricing.js";
import { breakdown, summary, timeseries } from "../src/analytics.js";
import { budgetStatus, recommendations } from "../src/recommendations.js";
import { detectAnomalies } from "../src/anomalies.js";
import { addChannel, checkBudgetAlerts } from "../src/alerts.js";
import { runRollup } from "../src/rollups.js";
import { renderMetrics, resetMetricsCache } from "../src/metrics.js";
import { insertEvent } from "../src/db.js";
import { isoDaysAgo, PG_URL, resetPg, seedEvent } from "./helpers.js";

describe.skipIf(!PG_URL)("postgres backend", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();
  const now = new Date("2026-07-17T12:00:00Z");

  beforeAll(async () => {
    db = await openStorage(PG_URL);
  });

  beforeEach(async () => {
    await resetPg(db);
    resetMetricsCache();
  });

  afterAll(async () => {
    await db?.close();
  });

  it("reports the postgres dialect", () => {
    expect(db.dialect).toBe("postgres");
  });

  it("ingests events and aggregates numeric totals as numbers", async () => {
    await seedEvent(db, pricing, { model: "claude-opus-4-8", promptTokens: 100_000, completionTokens: 10_000 });
    await seedEvent(db, pricing, {
      model: "claude-opus-4-8",
      promptTokens: 600,
      cacheReadTokens: 400,
      completionTokens: 50,
    });

    const s = await summary(db, {});
    expect(s.current.events).toBe(2);
    expect(typeof s.current.promptTokens).toBe("number");
    expect(s.current.promptTokens).toBe(100_600);
    expect(s.current.cacheReadTokens).toBe(400);
    expect(s.current.costUsd).toBeGreaterThan(0);
  });

  it("deduplicates on the partial unique index", async () => {
    const e = {
      project: "p",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
      costUsd: 1,
      dedupeKey: "pg-key",
    };
    expect(await insertEvent(db, e)).toBeTypeOf("number");
    expect(await insertEvent(db, e)).toBeNull();
    // Keyless events must not collide with each other.
    await insertEvent(db, { ...e, dedupeKey: undefined });
    await insertEvent(db, { ...e, dedupeKey: undefined });
    expect((await summary(db, {})).current.events).toBe(3);
  });

  it("buckets timeseries by day and hour", async () => {
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T10:05:00.000Z" });
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T10:55:00.000Z" });
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-02T09:00:00.000Z" });

    const daily = await timeseries(db, {}, "day");
    expect(daily.map((p) => p.bucket)).toEqual(["2026-07-01", "2026-07-02"]);
    const hourly = await timeseries(db, {}, "hour");
    expect(hourly[0]).toMatchObject({ bucket: "2026-07-01T10:00:00Z", events: 2 });
  });

  it("breaks down by dimension with both orderings", async () => {
    await seedEvent(db, pricing, { model: "expensive", promptTokens: 10, completionTokens: 10, costUsd: 100 });
    await seedEvent(db, pricing, { model: "chatty", promptTokens: 500_000, completionTokens: 10_000, costUsd: 1 });

    expect((await breakdown(db, {}, "model", "cost"))[0].key).toBe("expensive");
    expect((await breakdown(db, {}, "model", "tokens"))[0].key).toBe("chatty");
  });

  it("runs every recommendation type's SQL", async () => {
    // cache-opportunity
    for (let i = 0; i < 5; i++) {
      await seedEvent(db, pricing, {
        model: "claude-sonnet-5",
        ts: isoDaysAgo(0.5, now),
        promptTokens: 8000,
        completionTokens: 300,
        promptHash: "pg-repeated",
      });
    }
    // model-rightsizing
    for (let i = 0; i < 60; i++) {
      await seedEvent(db, pricing, {
        model: "claude-opus-4-8",
        ts: isoDaysAgo(1.5, now),
        promptTokens: 800,
        completionTokens: 20,
      });
    }
    // prompt-bloat (exercises GREATEST in HAVING)
    for (let i = 0; i < 25; i++) {
      await seedEvent(db, pricing, {
        model: "claude-haiku-4-5",
        ts: isoDaysAgo(2.5, now),
        project: "docs",
        operation: "summarize",
        promptTokens: 12_000,
        completionTokens: 150,
      });
    }
    // latency-outlier
    for (let i = 0; i < 100; i++) {
      await seedEvent(db, pricing, {
        model: "slow-model",
        ts: isoDaysAgo(3.5, now),
        latencyMs: i < 94 ? 1000 : 30_000,
      });
    }
    // budget-risk
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "test-project",
      "monthly",
      1,
      now.toISOString(),
    ]);

    const recs = await recommendations(db, pricing, {}, now);
    const types = new Set(recs.map((r) => r.type));
    expect(types).toContain("cache-opportunity");
    expect(types).toContain("model-rightsizing");
    expect(types).toContain("prompt-bloat");
    expect(types).toContain("latency-outlier");
    expect(types).toContain("budget-risk");
  });

  it("detects anomalies over a postgres daily series", async () => {
    for (let d = 10; d >= 1; d--) {
      await seedEvent(db, pricing, {
        model: "m",
        ts: `${new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)}T09:00:00.000Z`,
        costUsd: d === 1 ? 400 : 10,
      });
    }
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].direction).toBe("spike");
  });

  it("rolls up, prunes, and answers queries across the boundary", async () => {
    for (let d = 10; d >= 1; d--) {
      await seedEvent(db, pricing, {
        model: "claude-sonnet-5",
        ts: `${new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)}T09:00:00.000Z`,
        costUsd: 2,
        latencyMs: 500,
      });
    }
    const before = await summary(db, { from: isoDaysAgo(30, now), to: now.toISOString() });

    const result = await runRollup(db, { now, retentionDays: 3 });
    expect(result.daysRolled.length).toBeGreaterThan(0);
    expect(result.rawEventsPruned).toBeGreaterThan(0);

    const after = await summary(db, { from: isoDaysAgo(30, now), to: now.toISOString() });
    expect(after.current.events).toBe(before.current.events);
    expect(after.current.costUsd).toBeCloseTo(before.current.costUsd, 6);
    expect(after.current.avgLatencyMs).toBeCloseTo(before.current.avgLatencyMs!, 6);
  });

  it("upserts budgets and computes status with a forecast", async () => {
    const upsert = `INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project, period) DO UPDATE SET limit_usd = EXCLUDED.limit_usd`;
    await db.run(upsert, ["p1", "monthly", 100, now.toISOString()]);
    await db.run(upsert, ["p1", "monthly", 250, now.toISOString()]);
    const status = await budgetStatus(db, now);
    expect(status).toHaveLength(1);
    expect(status[0].limitUsd).toBe(250);
    expect(status[0].forecast).toBeDefined();
  });

  it("persists pricing overrides", async () => {
    const catalog = await new PricingCatalog(db).load();
    await catalog.set("pg-model", { inputPerMTok: 1.25, outputPerMTok: 4 });
    const reloaded = await new PricingCatalog(db).load();
    expect(reloaded.get("pg-model").inputPerMTok).toBe(1.25);
  });

  it("dedupes alerts per period via the unique constraint", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "test-project",
      "monthly",
      50,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      ts: "2026-07-05T00:00:00.000Z",
      costUsd: 75,
      promptTokens: 1,
      completionTokens: 1,
    });
    await addChannel(db, { url: "http://127.0.0.1:1/unreachable" });

    const opts = { now, timeoutMs: 300, maxAttempts: 1, sleep: async () => {}, log: () => {} };
    const first = await checkBudgetAlerts(db, opts);
    expect(first).toHaveLength(1);
    expect(first[0].payload.severity).toBe("critical");
    const second = await checkBudgetAlerts(db, opts);
    expect(second).toHaveLength(0);
  });

  it("renders Prometheus metrics from postgres aggregates", async () => {
    await seedEvent(db, pricing, { model: "m", ts: isoDaysAgo(1, now), costUsd: 5 });
    const body = await renderMetrics(db, { now, cacheMs: 0 });
    expect(body).toContain("tokenlens_spend_usd_30d");
    expect(body).not.toContain("NaN");
  });

  it("serializes concurrent transactions", async () => {
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        db.withTransaction(async () => {
          await seedEvent(db, pricing, { model: `tx-${i}` });
          await seedEvent(db, pricing, { model: `tx-${i}` });
        }),
      ),
    );
    const s = await summary(db, {});
    expect(s.current.events).toBe(10);
  });

  it("isolates a read issued concurrently with an open transaction", async () => {
    const write = db.withTransaction(async () => {
      for (let i = 0; i < 8; i++) await seedEvent(db, pricing, { model: "iso", costUsd: 1 });
    });
    const read = summary(db, {});
    const [, s] = await Promise.all([write, read]);
    // Never a partially-applied transaction.
    expect([0, 8]).toContain(s.current.events);
  });

  it("rolls back cleanly and keeps the connection usable", async () => {
    await expect(
      db.withTransaction(async () => {
        await seedEvent(db, pricing, { model: "doomed" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await summary(db, {})).current.events).toBe(0);

    await seedEvent(db, pricing, { model: "after" });
    expect((await summary(db, {})).current.events).toBe(1);
  });
});
