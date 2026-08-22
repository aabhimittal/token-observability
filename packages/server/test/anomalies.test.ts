import { beforeEach, describe, expect, it } from "vitest";
import { detectAnomalies, mad, median } from "../src/anomalies.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb, seedEvent } from "./helpers.js";

const pricing = new PricingCatalog();
const now = new Date("2026-07-31T12:00:00Z");

/** Seed one event per day: costs[0] is the oldest. */
async function seedSeries(
  db: SqlDriver,
  costs: number[],
  opts: { model?: string; project?: string; startDay?: number } = {},
) {
  const start = opts.startDay ?? costs.length;
  for (let i = 0; i < costs.length; i++) {
    const day = new Date(now.getTime() - (start - i) * 86_400_000);
    await seedEvent(db, pricing, {
      model: opts.model ?? "claude-sonnet-5",
      project: opts.project ?? "test-project",
      ts: `${day.toISOString().slice(0, 10)}T09:00:00.000Z`,
      costUsd: costs[i],
      promptTokens: 100,
      completionTokens: 10,
    });
  }
}

describe("robust statistics", () => {
  it("computes the median for odd and even samples", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  it("computes MAD about the median", () => {
    // median 3, deviations [2,1,0,1,2] -> median 1
    expect(mad([1, 2, 3, 4, 5])).toBe(1);
  });

  it("returns 0 MAD for a constant series", () => {
    expect(mad([7, 7, 7, 7])).toBe(0);
  });

  it("is not dragged by a single extreme outlier", () => {
    const clean = [10, 10, 11, 9, 10, 10, 11];
    const contaminated = [...clean, 100_000];
    // A mean/stddev baseline would move sharply here; the median barely does.
    expect(Math.abs(median(contaminated) - median(clean))).toBeLessThan(1);
  });
});

describe("detectAnomalies", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
  });

  it("returns nothing for a stable series", async () => {
    await seedSeries(db, [10, 11, 9, 10, 10.5, 9.5, 10, 10, 11, 9]);
    expect(await detectAnomalies(db, {}, { now })).toEqual([]);
  });

  it("flags a large single-day spike", async () => {
    await seedSeries(db, [10, 11, 9, 10, 10, 9, 10, 11, 10, 250]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].direction).toBe("spike");
    expect(found[0].costUsd).toBeCloseTo(250);
    expect(found[0].baselineUsd).toBeCloseTo(10, 0);
    expect(found[0].robustZ!).toBeGreaterThan(3.5);
    expect(found[0].severity).toBe("warning");
  });

  it("does not let one huge outlier mask a second one", async () => {
    // With mean/stddev the 200 would inflate sigma enough to hide the 150.
    await seedSeries(db, [10, 10, 11, 9, 10, 10, 11, 9, 150, 200]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found.map((a) => Math.round(a.costUsd)).sort((x, y) => x - y)).toEqual([150, 200]);
  });

  it("attributes a spike to the model that caused it", async () => {
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10], { model: "claude-haiku-4-5" });
    // A different model shows up only on the spike day.
    await seedEvent(db, pricing, {
      model: "claude-fable-5",
      ts: `${new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)}T10:00:00.000Z`,
      costUsd: 400,
      promptTokens: 100,
      completionTokens: 10,
    });
    await seedSeries(db, [10], { model: "claude-haiku-4-5", startDay: 1 });

    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].contributors[0].key).toBe("claude-fable-5");
    expect(found[0].contributors[0].share).toBeGreaterThan(0.9);
  });

  it("excludes the partial current day", async () => {
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);
    // Today has barely started, so its total is far below the baseline.
    await seedEvent(db, pricing, {
      model: "claude-sonnet-5",
      ts: now.toISOString(),
      costUsd: 0.05,
      promptTokens: 1,
      completionTokens: 1,
    });
    const found = await detectAnomalies(db, {}, { now });
    expect(found.find((a) => a.day === now.toISOString().slice(0, 10))).toBeUndefined();
  });

  it("uses a ratio rule when MAD is zero", async () => {
    // A perfectly flat baseline makes MAD 0, which would divide by zero.
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10, 10, 40]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].robustZ).toBeNull();
    expect(found[0].ratio).toBeCloseTo(4);
  });

  it("does not flag small absolute swings on a tiny baseline", async () => {
    // 10x on cents is noise, not an incident.
    await seedSeries(db, [0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.1]);
    expect(await detectAnomalies(db, {}, { now })).toEqual([]);
  });

  it("requires a minimum number of days", async () => {
    await seedSeries(db, [10, 10, 500]);
    expect(await detectAnomalies(db, {}, { now })).toEqual([]);
    // With the requirement lowered, the same data does produce a finding.
    expect(await detectAnomalies(db, {}, { now, minDays: 3 })).toHaveLength(1);
  });

  it("flags a sharp drop as informational rather than a warning", async () => {
    await seedSeries(db, [100, 100, 100, 100, 100, 100, 100, 100, 100, 1]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].direction).toBe("drop");
    expect(found[0].severity).toBe("info");
    expect(found[0].deltaUsd).toBeLessThan(0);
  });

  it("respects a custom threshold", async () => {
    await seedSeries(db, [10, 11, 9, 10, 10, 9, 10, 11, 10, 25]);
    const strict = await detectAnomalies(db, {}, { now, threshold: 50 });
    const loose = await detectAnomalies(db, {}, { now, threshold: 2 });
    expect(strict.length).toBeLessThan(loose.length);
  });

  it("scopes detection to a project filter", async () => {
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10, 10, 10], { project: "calm" });
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10, 10, 900], { project: "spiky" });

    expect(await detectAnomalies(db, { project: "calm" }, { now })).toEqual([]);
    expect(await detectAnomalies(db, { project: "spiky" }, { now })).toHaveLength(1);
  });

  it("handles an all-zero-cost history without dividing by zero", async () => {
    await seedSeries(db, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toEqual([]);
  });

  it("flags the first real spend after an idle baseline", async () => {
    await seedSeries(db, [0, 0, 0, 0, 0, 0, 0, 0, 0, 50]);
    const found = await detectAnomalies(db, {}, { now });
    expect(found).toHaveLength(1);
    expect(found[0].ratio).toBeNull(); // no meaningful ratio against a zero median
    expect(found[0].direction).toBe("spike");
  });

  it("returns an empty list for an empty database", async () => {
    expect(await detectAnomalies(db, {}, { now })).toEqual([]);
  });

  it("attributes by an alternate dimension", async () => {
    await seedSeries(db, [10, 10, 10, 10, 10, 10, 10, 10, 10], { project: "steady" });
    await seedEvent(db, pricing, {
      model: "claude-sonnet-5",
      project: "burst",
      ts: `${new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)}T10:00:00.000Z`,
      costUsd: 500,
      promptTokens: 10,
      completionTokens: 1,
    });
    await seedSeries(db, [10], { project: "steady", startDay: 1 });

    const found = await detectAnomalies(db, {}, { now, by: "project" });
    expect(found[0].contributors[0].key).toBe("burst");
  });
});
