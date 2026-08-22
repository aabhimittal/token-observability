/**
 * Cost anomaly detection.
 *
 * Spend series are spiky and frequently contain the very outliers we want to
 * find, so mean/stddev is the wrong tool — a single 20x day inflates the
 * standard deviation enough to hide itself. This uses the median and the
 * median absolute deviation (MAD) instead, which tolerate up to 50% of the
 * sample being contaminated:
 *
 *   z = 0.6745 * (x - median) / MAD        (Iglewicz & Hoaglin, |z| > 3.5)
 *
 * The 0.6745 factor rescales MAD to be a consistent estimator of sigma for
 * normally distributed data, so the familiar "how many sigmas" intuition
 * still applies.
 *
 * Real spend data breaks that formula in two ways, both handled below:
 *   - MAD = 0 whenever more than half the days are identical (a flat
 *     workload, or a mostly-idle project). Every non-identical day would
 *     otherwise score infinity. We fall back to a ratio-vs-median rule.
 *   - The current day is always partial, so it looks like a huge drop. It is
 *     excluded from both the baseline and the results.
 */
import { dailyCostByKey, type BreakdownDimension, type Filters } from "./analytics.js";
import { round6 } from "./pricing.js";
import type { SqlDriver } from "./storage.js";

export interface AnomalyContributor {
  key: string;
  costUsd: number;
  /** cost above this key's own median day */
  deltaUsd: number;
  /** share of the day's total excess attributable to this key (0..1) */
  share: number;
}

export interface Anomaly {
  day: string;
  costUsd: number;
  /** median daily cost across the baseline window */
  baselineUsd: number;
  /** excess over the baseline (negative for drops) */
  deltaUsd: number;
  /** x / median; Infinity is clamped away and reported as null */
  ratio: number | null;
  /** robust z-score, or null when MAD was 0 and the ratio rule fired instead */
  robustZ: number | null;
  direction: "spike" | "drop";
  severity: "warning" | "info";
  /** what drove the day, biggest contribution first */
  contributors: AnomalyContributor[];
}

export interface AnomalyOptions {
  now?: Date;
  /** |robust z| at or above this is anomalous (default 3.5) */
  threshold?: number;
  /** ratio-vs-median rule used when MAD is 0 (default 3 = 3x the median) */
  flatSeriesRatio?: number;
  /** ignore days whose absolute deviation is below this, in USD (default 1) */
  minAbsDeltaUsd?: number;
  /** minimum complete days required before detecting anything (default 7) */
  minDays?: number;
  /** dimension used to explain a day (default "model") */
  by?: BreakdownDimension;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Median absolute deviation about the median. */
export function mad(values: number[], center = median(values)): number {
  if (values.length === 0) return 0;
  return median(values.map((v) => Math.abs(v - center)));
}

const MAD_TO_SIGMA = 0.6745;

/**
 * Detect anomalous spend days within the filter window. Returns most extreme
 * first. An empty result is the normal, healthy outcome.
 */
export async function detectAnomalies(
  db: SqlDriver,
  f: Filters = {},
  opts: AnomalyOptions = {},
): Promise<Anomaly[]> {
  const now = opts.now ?? new Date();
  const threshold = opts.threshold ?? 3.5;
  const flatRatio = opts.flatSeriesRatio ?? 3;
  const minAbsDelta = opts.minAbsDeltaUsd ?? 1;
  const minDays = opts.minDays ?? 7;
  const by = opts.by ?? "model";

  const rows = await dailyCostByKey(db, f, by);
  const today = now.toISOString().slice(0, 10);

  // Per-day totals and per-key detail, excluding the partial current day.
  const dayTotals = new Map<string, number>();
  const perKey = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.day >= today) continue;
    dayTotals.set(r.day, (dayTotals.get(r.day) ?? 0) + r.costUsd);
    let keys = perKey.get(r.day);
    if (!keys) perKey.set(r.day, (keys = new Map()));
    keys.set(r.key, (keys.get(r.key) ?? 0) + r.costUsd);
  }
  if (dayTotals.size < minDays) return [];

  const days = [...dayTotals.keys()].sort();
  const values = days.map((d) => dayTotals.get(d)!);
  const center = median(values);
  const deviation = mad(values, center);

  // Per-key medians, so a spike can be attributed rather than just reported.
  const keyNames = new Set<string>();
  for (const keys of perKey.values()) for (const k of keys.keys()) keyNames.add(k);
  const keyMedians = new Map<string, number>();
  for (const name of keyNames) {
    keyMedians.set(
      name,
      median(days.map((d) => perKey.get(d)?.get(name) ?? 0)),
    );
  }

  const anomalies: Anomaly[] = [];
  for (const day of days) {
    const value = dayTotals.get(day)!;
    const delta = value - center;
    if (Math.abs(delta) < minAbsDelta) continue;

    let robustZ: number | null = null;
    let flagged = false;
    if (deviation > 0) {
      robustZ = (MAD_TO_SIGMA * delta) / deviation;
      flagged = Math.abs(robustZ) >= threshold;
    } else if (center > 0) {
      // Flat baseline: MAD is 0, so fall back to a ratio rule.
      flagged = value >= center * flatRatio || value <= center / flatRatio;
    } else {
      // Baseline is zero spend; any real money is notable.
      flagged = value > 0;
    }
    if (!flagged) continue;

    const direction: "spike" | "drop" = delta >= 0 ? "spike" : "drop";
    const dayKeys = perKey.get(day) ?? new Map<string, number>();
    const contributions = [...dayKeys.entries()]
      .map(([key, costUsd]) => ({ key, costUsd, deltaUsd: costUsd - (keyMedians.get(key) ?? 0) }))
      .filter((c) => (direction === "spike" ? c.deltaUsd > 0 : c.deltaUsd < 0))
      .sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));
    const totalExcess = contributions.reduce((sum, c) => sum + Math.abs(c.deltaUsd), 0);

    anomalies.push({
      day,
      costUsd: round6(value),
      baselineUsd: round6(center),
      deltaUsd: round6(delta),
      ratio: center > 0 ? round6(value / center) : null,
      robustZ: robustZ == null ? null : round6(robustZ),
      direction,
      // A drop is usually an outage or a deploy pause: worth surfacing, but
      // it is not costing anyone money.
      severity: direction === "spike" ? "warning" : "info",
      contributors: contributions.slice(0, 5).map((c) => ({
        key: c.key,
        costUsd: round6(c.costUsd),
        deltaUsd: round6(c.deltaUsd),
        share: totalExcess > 0 ? round6(Math.abs(c.deltaUsd) / totalExcess) : 0,
      })),
    });
  }

  return anomalies.sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));
}
