import { describe, expect, it } from "vitest";
import { ewmaBurnRate, forecastBudget } from "../src/forecast.js";

const periodStart = new Date("2026-07-01T00:00:00Z");
const periodEnd = new Date("2026-08-01T00:00:00Z");
const now = new Date("2026-07-16T00:00:00Z");

describe("ewmaBurnRate", () => {
  it("returns 0 for an empty series", () => {
    expect(ewmaBurnRate({ dailySpend: [] })).toBe(0);
  });

  it("returns the single value for a one-day series", () => {
    expect(ewmaBurnRate({ dailySpend: [12.5] })).toBeCloseTo(12.5);
  });

  it("equals the constant for a flat series", () => {
    expect(ewmaBurnRate({ dailySpend: [10, 10, 10, 10] })).toBeCloseTo(10);
  });

  it("weights recent days more heavily than a plain mean", () => {
    // Traffic doubled in the last few days.
    const series = [10, 10, 10, 10, 20, 20, 20];
    const mean = series.reduce((a, b) => a + b) / series.length;
    const ewma = ewmaBurnRate({ dailySpend: series });
    expect(ewma).toBeGreaterThan(mean);
    expect(ewma).toBeLessThanOrEqual(20);
  });

  it("reacts faster with a higher alpha", () => {
    const series = [1, 1, 1, 1, 100];
    const slow = ewmaBurnRate({ dailySpend: series, alpha: 0.2 });
    const fast = ewmaBurnRate({ dailySpend: series, alpha: 0.9 });
    expect(fast).toBeGreaterThan(slow);
  });

  it("handles a series of zeros", () => {
    expect(ewmaBurnRate({ dailySpend: [0, 0, 0] })).toBe(0);
  });
});

describe("forecastBudget", () => {
  const base = { limitUsd: 100, periodStart, periodEnd, now };

  it("projects the exhaustion date at the current burn rate", () => {
    const f = forecastBudget({ ...base, spendUsd: 50, burnRateUsdPerDay: 10 });
    expect(f.daysToExhaustion).toBeCloseTo(5);
    expect(f.exhaustionDate?.slice(0, 10)).toBe("2026-07-21");
    expect(f.exhaustsThisPeriod).toBe(true);
  });

  it("reports zero runway once the limit is already spent", () => {
    const f = forecastBudget({ ...base, spendUsd: 120, burnRateUsdPerDay: 10 });
    expect(f.daysToExhaustion).toBe(0);
    expect(f.exhaustsThisPeriod).toBe(true);
  });

  it("treats spend exactly at the limit as exhausted", () => {
    const f = forecastBudget({ ...base, spendUsd: 100, burnRateUsdPerDay: 1 });
    expect(f.daysToExhaustion).toBe(0);
  });

  it("never exhausts at a zero burn rate", () => {
    const f = forecastBudget({ ...base, spendUsd: 20, burnRateUsdPerDay: 0 });
    expect(f.daysToExhaustion).toBeNull();
    expect(f.exhaustionDate).toBeNull();
    expect(f.exhaustsThisPeriod).toBe(false);
    expect(f.forecastEndOfPeriodUsd).toBeCloseTo(20);
  });

  it("flags exhaustion beyond the period end as out of period", () => {
    // $1/day with $50 to go lands well past 1 August.
    const f = forecastBudget({ ...base, spendUsd: 50, burnRateUsdPerDay: 1 });
    expect(f.daysToExhaustion).toBeCloseTo(50);
    expect(f.exhaustsThisPeriod).toBe(false);
    expect(f.exhaustionDate).not.toBeNull();
  });

  it("forecasts end-of-period spend from the remaining days", () => {
    // 16 days remain in July at $2/day on top of $30 spent.
    const f = forecastBudget({ ...base, spendUsd: 30, burnRateUsdPerDay: 2 });
    expect(f.forecastEndOfPeriodUsd).toBeCloseTo(30 + 2 * 16, 5);
  });

  it("clamps remaining time at the period end", () => {
    const f = forecastBudget({
      ...base,
      spendUsd: 30,
      burnRateUsdPerDay: 5,
      now: new Date("2026-08-05T00:00:00Z"),
    });
    // Past the period end: no negative remaining days inflating the forecast.
    expect(f.forecastEndOfPeriodUsd).toBeCloseTo(30);
  });
});
