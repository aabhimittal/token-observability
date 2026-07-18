import { beforeEach, describe, expect, it } from "vitest";
import { breakdown, summary, timeseries } from "../src/analytics.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { isoDaysAgo, memDb, seedEvent } from "./helpers.js";

describe("analytics", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();

  beforeEach(async () => {
    db = await memDb();
  });

  it("summarizes totals with cache hit rate", async () => {
    await seedEvent(db, pricing, { model: "claude-sonnet-5", promptTokens: 600, cacheReadTokens: 400, completionTokens: 100 });
    await seedEvent(db, pricing, { model: "claude-sonnet-5", promptTokens: 1000, completionTokens: 100 });

    const s = await summary(db, {});
    expect(s.current.events).toBe(2);
    expect(s.current.promptTokens).toBe(1600);
    expect(s.current.cacheReadTokens).toBe(400);
    // 400 cached of 2000 total input
    expect(s.current.cacheHitRate).toBeCloseTo(0.2, 6);
    expect(s.current.costUsd).toBeGreaterThan(0);
    expect(s.previous).toBeNull();
  });

  it("computes previous-window comparison", async () => {
    const now = new Date();
    await seedEvent(db, pricing, { model: "m", ts: isoDaysAgo(1, now), costUsd: 10, promptTokens: 10, completionTokens: 1 });
    await seedEvent(db, pricing, { model: "m", ts: isoDaysAgo(8, now), costUsd: 4, promptTokens: 10, completionTokens: 1 });

    const s = await summary(db, { from: isoDaysAgo(7, now), to: now.toISOString() });
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(10);
    expect(s.previous?.events).toBe(1);
    expect(s.previous?.costUsd).toBeCloseTo(4);
  });

  it("filters by project and model", async () => {
    await seedEvent(db, pricing, { model: "a", project: "p1" });
    await seedEvent(db, pricing, { model: "b", project: "p1" });
    await seedEvent(db, pricing, { model: "a", project: "p2" });

    expect((await summary(db, { project: "p1" })).current.events).toBe(2);
    expect((await summary(db, { project: "p1", model: "a" })).current.events).toBe(1);
  });

  it("buckets a daily timeseries with token composition", async () => {
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T10:00:00Z", cacheReadTokens: 50, cacheWriteTokens: 25 });
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T15:00:00Z" });
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-02T09:00:00Z" });

    const points = await timeseries(db, {}, "day");
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ bucket: "2026-07-01", events: 2, cacheReadTokens: 50, cacheWriteTokens: 25 });
    expect(points[1]).toMatchObject({ bucket: "2026-07-02", events: 1 });
  });

  it("buckets an hourly timeseries", async () => {
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T10:05:00Z" });
    await seedEvent(db, pricing, { model: "m", ts: "2026-07-01T10:55:00Z" });
    const points = await timeseries(db, {}, "hour");
    expect(points).toHaveLength(1);
    expect(points[0].bucket).toBe("2026-07-01T10:00:00Z");
    expect(points[0].events).toBe(2);
  });

  it("breaks down by model ordered by cost, with cache columns", async () => {
    await seedEvent(db, pricing, { model: "claude-opus-4-8", promptTokens: 100_000, completionTokens: 10_000 });
    await seedEvent(db, pricing, { model: "claude-haiku-4-5", promptTokens: 100_000, completionTokens: 10_000, cacheReadTokens: 5_000 });

    const rows = await breakdown(db, {}, "model");
    expect(rows).toHaveLength(2);
    expect(rows[0].key).toBe("claude-opus-4-8"); // pricier first
    expect(rows[0].costUsd).toBeGreaterThan(rows[1].costUsd);
    expect(rows[1].cacheReadTokens).toBe(5_000);
  });

  it("orders breakdown by tokens when requested", async () => {
    await seedEvent(db, pricing, { model: "expensive", promptTokens: 10, completionTokens: 10, costUsd: 100 });
    await seedEvent(db, pricing, { model: "chatty", promptTokens: 500_000, completionTokens: 10_000, costUsd: 1 });

    const byCost = await breakdown(db, {}, "model", "cost");
    expect(byCost[0].key).toBe("expensive");
    const byTokens = await breakdown(db, {}, "model", "tokens");
    expect(byTokens[0].key).toBe("chatty");
  });

  it("rejects invalid breakdown dimensions", async () => {
    await expect(breakdown(db, {}, "evil; DROP TABLE events" as never)).rejects.toThrow(/invalid breakdown/);
  });
});
