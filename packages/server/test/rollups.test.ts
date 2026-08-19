import { beforeEach, describe, expect, it } from "vitest";
import { breakdown, summary, timeseries } from "../src/analytics.js";
import { PricingCatalog } from "../src/pricing.js";
import { runRollup, rollupState, shiftDay, utcDay } from "../src/rollups.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb, seedEvent } from "./helpers.js";

const pricing = new PricingCatalog();
const now = new Date("2026-07-20T12:00:00Z");

async function seedDay(
  db: SqlDriver,
  day: string,
  costs: number[],
  opts: { model?: string; project?: string; latencyMs?: number } = {},
) {
  for (let i = 0; i < costs.length; i++) {
    await seedEvent(db, pricing, {
      model: opts.model ?? "claude-sonnet-5",
      project: opts.project ?? "test-project",
      ts: `${day}T0${i % 9}:00:00.000Z`,
      costUsd: costs[i],
      promptTokens: 100,
      completionTokens: 20,
      cacheReadTokens: 5,
      latencyMs: opts.latencyMs ?? 1000,
    });
  }
}

describe("date helpers", () => {
  it("shifts days across month and year boundaries", () => {
    expect(shiftDay("2026-07-31", 1)).toBe("2026-08-01");
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDay("2024-03-01", -1)).toBe("2024-02-29"); // leap year
    expect(shiftDay("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("formats a UTC day", () => {
    expect(utcDay(new Date("2026-07-20T23:59:59.999Z"))).toBe("2026-07-20");
  });
});

describe("runRollup", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
  });

  it("aggregates complete days and leaves today alone", async () => {
    await seedDay(db, "2026-07-18", [1, 2, 3]);
    await seedDay(db, "2026-07-19", [4, 5]);
    await seedDay(db, "2026-07-20", [99]); // today — still filling up

    const result = await runRollup(db, { now });
    expect(result.daysRolled).toEqual(["2026-07-18", "2026-07-19"]);
    expect(result.rolledThrough).toBe("2026-07-19");

    const rows = await db.all<{ day: string; events: number; cost_usd: number }>(
      "SELECT day, events, cost_usd FROM events_daily ORDER BY day",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ day: "2026-07-18", events: 3 });
    expect(rows[0].cost_usd).toBeCloseTo(6);
    expect(rows[1].cost_usd).toBeCloseTo(9);
  });

  it("is idempotent across repeated runs", async () => {
    await seedDay(db, "2026-07-18", [1, 2, 3]);
    await runRollup(db, { now });
    await runRollup(db, { now });
    await runRollup(db, { now });

    const row = await db.get<{ n: number; cost: number }>(
      "SELECT COUNT(*) AS n, SUM(cost_usd) AS cost FROM events_daily",
    );
    expect(row!.n).toBe(1);
    expect(row!.cost).toBeCloseTo(6);
  });

  it("picks up events that arrive late for an already-rolled day", async () => {
    await seedDay(db, "2026-07-18", [10]);
    await runRollup(db, { now });

    // An SDK buffer drains after an outage, backdated to a rolled day.
    await seedDay(db, "2026-07-18", [5]);
    await runRollup(db, { now });

    const row = await db.get<{ events: number; cost: number }>(
      "SELECT SUM(events) AS events, SUM(cost_usd) AS cost FROM events_daily WHERE day = '2026-07-18'",
    );
    expect(row!.events).toBe(2);
    expect(row!.cost).toBeCloseTo(15);
  });

  it("does not regress the frontier when only lookback days are re-rolled", async () => {
    await seedDay(db, "2026-07-16", [1]);
    await seedDay(db, "2026-07-19", [1]);
    await runRollup(db, { now });
    expect((await rollupState(db)).rolledThrough).toBe("2026-07-19");

    await runRollup(db, { now });
    expect((await rollupState(db)).rolledThrough).toBe("2026-07-19");
  });

  it("preserves weighted average latency through the rollup", async () => {
    await seedDay(db, "2026-07-18", [1, 1], { latencyMs: 100 });
    await seedDay(db, "2026-07-19", [1, 1, 1, 1, 1, 1], { latencyMs: 700 });
    const before = await summary(db, {});

    await runRollup(db, { now, retentionDays: 0 });
    const after = await summary(db, {});
    // 2 events at 100ms and 6 at 700ms -> 550ms, not the 400ms an unweighted
    // average of the two daily averages would give.
    expect(before.current.avgLatencyMs).toBeCloseTo(550);
    expect(after.current.avgLatencyMs).toBeCloseTo(550);
  });
});

describe("retention pruning", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
  });

  it("prunes raw events older than the retention window", async () => {
    await seedDay(db, "2026-07-10", [5]);
    await seedDay(db, "2026-07-18", [7]);
    await seedDay(db, "2026-07-20", [9]);

    const result = await runRollup(db, { now, retentionDays: 5 });
    expect(result.rawEventsPruned).toBe(1);
    expect(result.rawPrunedBefore).toBe("2026-07-15T00:00:00.000Z");

    const raw = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events");
    expect(raw!.n).toBe(2);
  });

  it("never prunes past what has been rolled up", async () => {
    // Retention of 0 days would prune everything, including today's events
    // that no rollup covers yet.
    await seedDay(db, "2026-07-18", [5]);
    await seedDay(db, "2026-07-20", [9]); // today, not rolled

    const result = await runRollup(db, { now, retentionDays: 0 });
    expect(result.retentionClampedTo).toBe("2026-07-19");
    expect(result.rawPrunedBefore).toBe("2026-07-19T00:00:00.000Z");

    const remaining = await db.all<{ ts: string }>("SELECT ts FROM events ORDER BY ts");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].ts.slice(0, 10)).toBe("2026-07-20");
  });

  it("does not re-roll a pruned day and wipe its rollup", async () => {
    await seedDay(db, "2026-07-10", [5]);
    await seedDay(db, "2026-07-18", [7]);
    await runRollup(db, { now, retentionDays: 5 });

    const before = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events_daily");
    // A later run whose lookback window reaches back over the pruned day.
    await runRollup(db, { now, retentionDays: 5, lookbackDays: 30 });
    const after = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events_daily");
    expect(after!.n).toBe(before!.n);

    const pruned = await db.get<{ cost: number }>(
      "SELECT cost_usd AS cost FROM events_daily WHERE day = '2026-07-10'",
    );
    expect(pruned!.cost).toBeCloseTo(5);
  });

  it("does nothing when retention is not configured", async () => {
    await seedDay(db, "2026-01-01", [5]);
    const result = await runRollup(db, { now });
    expect(result.rawEventsPruned).toBe(0);
    expect(result.rawPrunedBefore).toBe("");
    expect((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events"))!.n).toBe(1);
  });
});

describe("queries spanning the prune boundary", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
    // 10 days of history, $2/day, two models.
    for (let d = 10; d >= 1; d--) {
      const day = shiftDay("2026-07-20", -d);
      await seedDay(db, day, [1], { model: "claude-sonnet-5" });
      await seedDay(db, day, [1], { model: "claude-haiku-4-5" });
    }
    await seedDay(db, "2026-07-20", [1], { model: "claude-sonnet-5" });
  });

  it("returns identical totals before and after pruning", async () => {
    const before = await summary(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() });
    await runRollup(db, { now, retentionDays: 3 });
    const after = await summary(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() });

    expect(after.current.events).toBe(before.current.events);
    expect(after.current.costUsd).toBeCloseTo(before.current.costUsd, 6);
    expect(after.current.totalTokens).toBe(before.current.totalTokens);
    expect(after.current.cacheReadTokens).toBe(before.current.cacheReadTokens);
  });

  it("returns an identical daily timeseries after pruning", async () => {
    const before = await timeseries(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() });
    await runRollup(db, { now, retentionDays: 3 });
    const after = await timeseries(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() });

    expect(after.map((p) => p.bucket)).toEqual(before.map((p) => p.bucket));
    for (let i = 0; i < before.length; i++) {
      expect(after[i].costUsd).toBeCloseTo(before[i].costUsd, 6);
      expect(after[i].events).toBe(before[i].events);
    }
  });

  it("returns an identical breakdown after pruning", async () => {
    const before = await breakdown(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() }, "model");
    await runRollup(db, { now, retentionDays: 3 });
    const after = await breakdown(db, { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() }, "model");

    expect(after.map((r) => r.key)).toEqual(before.map((r) => r.key));
    for (let i = 0; i < before.length; i++) {
      expect(after[i].costUsd).toBeCloseTo(before[i].costUsd, 6);
      expect(after[i].events).toBe(before[i].events);
    }
  });

  it("applies filters consistently across both sources", async () => {
    await runRollup(db, { now, retentionDays: 3 });
    const filtered = await summary(db, {
      model: "claude-haiku-4-5",
      from: "2026-07-01T00:00:00.000Z",
      to: now.toISOString(),
    });
    // One event per day for 10 days on that model, none today.
    expect(filtered.current.events).toBe(10);
  });

  it("serves a window that lies entirely in rolled-up history", async () => {
    await runRollup(db, { now, retentionDays: 3 });
    const s = await summary(db, {
      from: "2026-07-11T00:00:00.000Z",
      to: "2026-07-13T00:00:00.000Z",
    });
    expect(s.current.events).toBe(4); // 2 days x 2 models
  });

  it("serves a window that lies entirely in raw history", async () => {
    await runRollup(db, { now, retentionDays: 3 });
    const s = await summary(db, {
      from: "2026-07-18T00:00:00.000Z",
      to: now.toISOString(),
    });
    expect(s.current.events).toBeGreaterThan(0);
    expect(s.current.costUsd).toBeGreaterThan(0);
  });

  it("keeps hourly queries on raw data only", async () => {
    await runRollup(db, { now, retentionDays: 3 });
    const hourly = await timeseries(
      db,
      { from: "2026-07-01T00:00:00.000Z", to: now.toISOString() },
      "hour",
    );
    // Sub-day resolution is gone for pruned days, so every bucket returned
    // must come from the days still held raw.
    expect(hourly.length).toBeGreaterThan(0);
    for (const point of hourly) {
      expect(point.bucket >= "2026-07-17").toBe(true);
    }
  });
});
