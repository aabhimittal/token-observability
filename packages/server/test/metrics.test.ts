import { beforeEach, describe, expect, it } from "vitest";
import { Counter, escapeLabel, metrics, renderMetrics, resetMetricsCache } from "../src/metrics.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb, seedEvent } from "./helpers.js";

const pricing = new PricingCatalog();
const now = new Date("2026-07-20T12:00:00.000Z");

/** Parse `name{labels} value` lines into a lookup. */
function parse(body: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of body.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const idx = line.lastIndexOf(" ");
    out.set(line.slice(0, idx), Number(line.slice(idx + 1)));
  }
  return out;
}

describe("Counter", () => {
  it("accumulates and renders without labels", () => {
    const c = new Counter("test_total", "help");
    c.inc();
    c.inc(4);
    expect(c.get()).toBe(5);
    expect(c.render()).toEqual([
      "# HELP test_total help",
      "# TYPE test_total counter",
      "test_total 5",
    ]);
  });

  it("renders zero for an untouched counter", () => {
    expect(new Counter("empty_total", "h").render().at(-1)).toBe("empty_total 0");
  });

  it("keeps label sets separate", () => {
    const c = new Counter("labelled_total", "h");
    c.inc(1, { severity: "warning" });
    c.inc(2, { severity: "critical" });
    c.inc(1, { severity: "warning" });
    expect(c.get({ severity: "warning" })).toBe(2);
    expect(c.get({ severity: "critical" })).toBe(2);
    expect(c.render()).toContain('labelled_total{severity="warning"} 2');
  });

  it("escapes label values per the exposition format", () => {
    expect(escapeLabel('quote"inside')).toBe('quote\\"inside');
    expect(escapeLabel("back\\slash")).toBe("back\\\\slash");
    expect(escapeLabel("line\nbreak")).toBe("line\\nbreak");
  });
});

describe("renderMetrics", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
    metrics.reset();
    resetMetricsCache();
  });

  it("renders process counters and database gauges", async () => {
    metrics.eventsIngested.inc(7);
    metrics.eventsDuplicate.inc(2);
    await seedEvent(db, pricing, {
      model: "claude-sonnet-5",
      ts: "2026-07-19T00:00:00.000Z",
      costUsd: 12,
      promptTokens: 500,
      completionTokens: 100,
    });

    const body = await renderMetrics(db, { now, cacheMs: 0 });
    const values = parse(body);
    expect(values.get("tokenlens_events_ingested_total")).toBe(7);
    expect(values.get("tokenlens_events_duplicate_total")).toBe(2);
    expect(values.get("tokenlens_spend_usd_30d")).toBeCloseTo(12);
    expect(values.get("tokenlens_events_30d")).toBe(1);
    expect(values.get('tokenlens_model_spend_usd_30d{model="claude-sonnet-5"}')).toBeCloseTo(12);
  });

  it("exposes budget gauges including burn rate and runway", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p",
      "monthly",
      100,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      project: "p",
      ts: "2026-07-10T00:00:00.000Z",
      costUsd: 40,
    });

    const values = parse(await renderMetrics(db, { now, cacheMs: 0 }));
    expect(values.get('tokenlens_budget_utilization{project="p",period="monthly"}')).toBeCloseTo(0.4);
    expect(
      values.get('tokenlens_budget_burn_rate_usd_per_day{project="p",period="monthly"}'),
    ).toBeGreaterThan(0);
  });

  it("uses -1 as the sentinel for a budget that never exhausts", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "idle",
      "monthly",
      100,
      now.toISOString(),
    ]);
    const values = parse(await renderMetrics(db, { now, cacheMs: 0 }));
    // Prometheus samples must be numeric; null would break the scrape.
    expect(values.get('tokenlens_budget_days_to_exhaustion{project="idle",period="monthly"}')).toBe(-1);
  });

  it("renders an empty database without emitting NaN", async () => {
    const body = await renderMetrics(db, { now, cacheMs: 0 });
    expect(body).not.toContain("NaN");
    expect(body).not.toContain("undefined");
    expect(body).not.toContain("null");
    expect(body.endsWith("\n")).toBe(true);
  });

  it("escapes hostile model names in label values", async () => {
    await seedEvent(db, pricing, {
      model: 'evil"model',
      ts: "2026-07-19T00:00:00.000Z",
      costUsd: 1,
    });
    const body = await renderMetrics(db, { now, cacheMs: 0 });
    expect(body).toContain('model="evil\\"model"');
    // Each sample line still parses as exactly one name/value pair.
    for (const line of body.trim().split("\n")) {
      if (line.startsWith("#")) continue;
      expect(/^[a-zA-Z_][a-zA-Z0-9_]*(\{.*\})? -?[\d.e+-]+$/i.test(line)).toBe(true);
    }
  });

  it("caps the number of per-model series", async () => {
    for (let i = 0; i < 20; i++) {
      await seedEvent(db, pricing, { model: `model-${i}`, ts: "2026-07-19T00:00:00.000Z", costUsd: 1 });
    }
    const body = await renderMetrics(db, { now, cacheMs: 0, maxModelSeries: 5 });
    const series = body.split("\n").filter((l) => l.startsWith("tokenlens_model_spend_usd_30d{"));
    expect(series).toHaveLength(5);
  });

  it("serves a cached body within the cache window", async () => {
    metrics.eventsIngested.inc(1);
    const first = await renderMetrics(db, { now, cacheMs: 60_000 });
    metrics.eventsIngested.inc(100);
    const second = await renderMetrics(db, { now, cacheMs: 60_000 });
    expect(second).toBe(first);

    // Past the window, the fresh value shows up.
    const later = new Date(now.getTime() + 61_000);
    const third = await renderMetrics(db, { now: later, cacheMs: 60_000 });
    expect(parse(third).get("tokenlens_events_ingested_total")).toBe(101);
  });
});
