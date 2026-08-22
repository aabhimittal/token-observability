import type { SqlDriver } from "./storage.js";

export interface Filters {
  project?: string;
  model?: string;
  provider?: string;
  operation?: string;
  /** inclusive ISO timestamp lower bound */
  from?: string;
  /** exclusive ISO timestamp upper bound */
  to?: string;
}

const FILTER_COLUMNS: Array<[keyof Filters, string]> = [
  ["project", "project"],
  ["model", "model"],
  ["provider", "provider"],
  ["operation", "operation"],
];

function filterClauses(f: Filters): { clauses: string[]; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  for (const [key, column] of FILTER_COLUMNS) {
    const value = f[key];
    if (value) {
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }
  return { clauses, params };
}

function whereClause(f: Filters): { sql: string; params: (string | number)[] } {
  const { clauses, params } = filterClauses(f);
  if (f.from) {
    clauses.push("ts >= ?");
    params.push(f.from);
  }
  if (f.to) {
    clauses.push("ts < ?");
    params.push(f.to);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

// ---------------------------------------------------------------------------
// Rollup-aware query planning
// ---------------------------------------------------------------------------

/** UTC day (YYYY-MM-DD) containing an ISO timestamp. */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Raw events before this instant have been pruned; anything older must be
 * read from the `events_daily` rollup. Empty string / missing = nothing
 * pruned, which is the default and keeps queries on the raw-only path.
 */
export async function prunedBefore(db: SqlDriver): Promise<string | null> {
  const row = await db.get<{ raw_pruned_before: string }>(
    "SELECT raw_pruned_before FROM rollup_state WHERE id = 1",
  );
  const value = row?.raw_pruned_before ?? "";
  return value === "" ? null : value;
}

interface Plan {
  /** raw-events filters, or null when the window lies entirely in rollups */
  raw: Filters | null;
  /** [fromDay, toDayExclusive) to read from events_daily, or null */
  rollup: { fromDay: string | null; toDayExclusive: string } | null;
}

/**
 * Split a query window at the prune boundary. Because rollup rows are whole
 * UTC days, a window that starts mid-day inside the pruned range widens to
 * that day's start — sub-day precision does not survive pruning.
 */
export async function planQuery(db: SqlDriver, f: Filters): Promise<Plan> {
  const boundary = await prunedBefore(db);
  if (!boundary) return { raw: f, rollup: null };
  // Window starts at/after the boundary: raw data covers it entirely.
  if (f.from && f.from >= boundary) return { raw: f, rollup: null };
  const boundaryDay = dayOf(boundary);
  const rollupTo = f.to && dayOf(f.to) < boundaryDay ? dayOf(f.to) : boundaryDay;
  const rollup = { fromDay: f.from ? dayOf(f.from) : null, toDayExclusive: rollupTo };
  // Window ends before the boundary: rollups cover it entirely.
  if (f.to && f.to <= boundary) return { raw: null, rollup };
  return { raw: { ...f, from: boundary }, rollup };
}

function rollupWhere(
  f: Filters,
  range: { fromDay: string | null; toDayExclusive: string },
): { sql: string; params: (string | number)[] } {
  const { clauses, params } = filterClauses(f);
  if (range.fromDay) {
    clauses.push("day >= ?");
    params.push(range.fromDay);
  }
  clauses.push("day < ?");
  params.push(range.toDayExclusive);
  return { sql: `WHERE ${clauses.join(" AND ")}`, params };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface SummaryTotals {
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number | null;
  /** cacheRead / (cacheRead + prompt) — share of input served from cache */
  cacheHitRate: number;
}

interface RawTotals {
  events: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  latency_sum: number | null;
  latency_count: number | null;
}

const ZERO_TOTALS: RawTotals = {
  events: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  total_tokens: 0,
  cost_usd: 0,
  latency_sum: 0,
  latency_count: 0,
};

function addTotals(a: RawTotals, b: RawTotals): RawTotals {
  return {
    events: a.events + b.events,
    prompt_tokens: (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0),
    completion_tokens: (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0),
    cache_read_tokens: (a.cache_read_tokens ?? 0) + (b.cache_read_tokens ?? 0),
    cache_write_tokens: (a.cache_write_tokens ?? 0) + (b.cache_write_tokens ?? 0),
    total_tokens: (a.total_tokens ?? 0) + (b.total_tokens ?? 0),
    cost_usd: (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
    latency_sum: (a.latency_sum ?? 0) + (b.latency_sum ?? 0),
    latency_count: (a.latency_count ?? 0) + (b.latency_count ?? 0),
  };
}

function finishTotals(t: RawTotals): SummaryTotals {
  const prompt = t.prompt_tokens ?? 0;
  const cacheRead = t.cache_read_tokens ?? 0;
  const inputTotal = prompt + cacheRead;
  const latencyCount = t.latency_count ?? 0;
  return {
    events: t.events,
    promptTokens: prompt,
    completionTokens: t.completion_tokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: t.cache_write_tokens ?? 0,
    totalTokens: t.total_tokens ?? 0,
    costUsd: t.cost_usd ?? 0,
    avgLatencyMs: latencyCount > 0 ? (t.latency_sum ?? 0) / latencyCount : null,
    cacheHitRate: inputTotal > 0 ? cacheRead / inputTotal : 0,
  };
}

const TOTALS_COLUMNS = `
  COUNT(*) AS events,
  SUM(prompt_tokens) AS prompt_tokens,
  SUM(completion_tokens) AS completion_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(total_tokens) AS total_tokens,
  SUM(cost_usd) AS cost_usd,
  SUM(latency_ms) AS latency_sum,
  COUNT(latency_ms) AS latency_count`;

const ROLLUP_TOTALS_COLUMNS = `
  SUM(events) AS events,
  SUM(prompt_tokens) AS prompt_tokens,
  SUM(completion_tokens) AS completion_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(total_tokens) AS total_tokens,
  SUM(cost_usd) AS cost_usd,
  SUM(latency_sum) AS latency_sum,
  SUM(latency_count) AS latency_count`;

async function totals(db: SqlDriver, f: Filters): Promise<SummaryTotals> {
  const plan = await planQuery(db, f);
  let acc = ZERO_TOTALS;
  if (plan.raw) {
    const { sql, params } = whereClause(plan.raw);
    const row = await db.get<RawTotals>(`SELECT ${TOTALS_COLUMNS} FROM events ${sql}`, params);
    if (row) acc = addTotals(acc, row);
  }
  if (plan.rollup) {
    const { sql, params } = rollupWhere(f, plan.rollup);
    const row = await db.get<RawTotals>(
      `SELECT ${ROLLUP_TOTALS_COLUMNS} FROM events_daily ${sql}`,
      params,
    );
    // SUM() over no rows yields NULL, and events would be NULL too.
    if (row) acc = addTotals(acc, { ...row, events: row.events ?? 0 });
  }
  return finishTotals(acc);
}

export interface Summary {
  current: SummaryTotals;
  /** same-length window immediately preceding [from, to) — null when no window given */
  previous: SummaryTotals | null;
}

export async function summary(db: SqlDriver, f: Filters): Promise<Summary> {
  const current = await totals(db, f);
  let previous: SummaryTotals | null = null;
  if (f.from && f.to) {
    const from = new Date(f.from).getTime();
    const to = new Date(f.to).getTime();
    const len = to - from;
    if (len > 0) {
      previous = await totals(db, {
        ...f,
        from: new Date(from - len).toISOString(),
        to: new Date(from).toISOString(),
      });
    }
  }
  return { current, previous };
}

// ---------------------------------------------------------------------------
// Timeseries
// ---------------------------------------------------------------------------

export interface TimeseriesPoint {
  bucket: string;
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
}

interface RawBucket extends RawTotals {
  bucket: string;
}

function toPoint(bucket: string, t: RawTotals): TimeseriesPoint {
  const s = finishTotals(t);
  return {
    bucket,
    events: s.events,
    promptTokens: s.promptTokens,
    completionTokens: s.completionTokens,
    cacheReadTokens: s.cacheReadTokens,
    cacheWriteTokens: s.cacheWriteTokens,
    totalTokens: s.totalTokens,
    costUsd: s.costUsd,
  };
}

/**
 * Bucketed usage. Hourly buckets read raw events only — sub-day resolution
 * does not survive rollup pruning, so hourly queries covering pruned days
 * return only the days still held raw.
 */
export async function timeseries(
  db: SqlDriver,
  f: Filters,
  interval: "hour" | "day" = "day",
): Promise<TimeseriesPoint[]> {
  // ISO-8601 TEXT timestamps make bucketing a dialect-neutral substring.
  const bucketExpr = interval === "hour" ? "substr(ts, 1, 13) || ':00:00Z'" : "substr(ts, 1, 10)";
  const plan = interval === "hour" ? { raw: f, rollup: null } : await planQuery(db, f);
  const merged = new Map<string, RawTotals>();
  const add = (bucket: string, t: RawTotals) => {
    merged.set(bucket, addTotals(merged.get(bucket) ?? ZERO_TOTALS, t));
  };

  if (plan.raw) {
    const { sql, params } = whereClause(plan.raw);
    const rows = await db.all<RawBucket>(
      `SELECT ${bucketExpr} AS bucket, ${TOTALS_COLUMNS} FROM events ${sql} GROUP BY ${bucketExpr}`,
      params,
    );
    for (const r of rows) add(r.bucket, r);
  }
  if (plan.rollup) {
    const { sql, params } = rollupWhere(f, plan.rollup);
    const rows = await db.all<RawBucket>(
      `SELECT day AS bucket, ${ROLLUP_TOTALS_COLUMNS} FROM events_daily ${sql} GROUP BY day`,
      params,
    );
    for (const r of rows) add(r.bucket, r);
  }

  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([bucket, t]) => toPoint(bucket, t));
}

// ---------------------------------------------------------------------------
// Breakdown
// ---------------------------------------------------------------------------

export const BREAKDOWN_DIMENSIONS = ["model", "project", "provider", "operation", "user_id"] as const;
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number];

export interface BreakdownRow {
  key: string;
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number | null;
}

export async function breakdown(
  db: SqlDriver,
  f: Filters,
  by: BreakdownDimension,
  orderBy: "cost" | "tokens" = "cost",
): Promise<BreakdownRow[]> {
  // `by` is interpolated into SQL, so it must be a known column name.
  if (!BREAKDOWN_DIMENSIONS.includes(by)) {
    throw new Error(`invalid breakdown dimension: ${by}`);
  }
  const plan = await planQuery(db, f);
  const merged = new Map<string, RawTotals>();
  const add = (key: string, t: RawTotals) => {
    merged.set(key, addTotals(merged.get(key) ?? ZERO_TOTALS, t));
  };

  if (plan.raw) {
    const { sql, params } = whereClause(plan.raw);
    const rows = await db.all<RawTotals & { key: string }>(
      `SELECT ${by} AS key, ${TOTALS_COLUMNS} FROM events ${sql} GROUP BY ${by}`,
      params,
    );
    for (const r of rows) add(r.key, r);
  }
  if (plan.rollup) {
    const { sql, params } = rollupWhere(f, plan.rollup);
    const rows = await db.all<RawTotals & { key: string }>(
      `SELECT ${by} AS key, ${ROLLUP_TOTALS_COLUMNS} FROM events_daily ${sql} GROUP BY ${by}`,
      params,
    );
    for (const r of rows) add(r.key, r);
  }

  return [...merged.entries()]
    .map(([key, t]) => {
      const s = finishTotals(t);
      return {
        key,
        events: s.events,
        promptTokens: s.promptTokens,
        completionTokens: s.completionTokens,
        cacheReadTokens: s.cacheReadTokens,
        cacheWriteTokens: s.cacheWriteTokens,
        totalTokens: s.totalTokens,
        costUsd: s.costUsd,
        avgLatencyMs: s.avgLatencyMs,
      };
    })
    .sort((a, b) => (orderBy === "tokens" ? b.totalTokens - a.totalTokens : b.costUsd - a.costUsd));
}

/**
 * Daily cost per key (default: per model), rollup-aware. Feeds anomaly
 * detection, which needs a stable per-day series and per-key contributions.
 */
export async function dailyCostByKey(
  db: SqlDriver,
  f: Filters,
  by: BreakdownDimension = "model",
): Promise<Array<{ day: string; key: string; costUsd: number }>> {
  if (!BREAKDOWN_DIMENSIONS.includes(by)) {
    throw new Error(`invalid breakdown dimension: ${by}`);
  }
  const plan = await planQuery(db, f);
  // Nested rather than a joined string key: project/model names may contain
  // any character, including whatever separator we would have picked.
  const merged = new Map<string, Map<string, number>>();
  const add = (day: string, key: string, cost: number) => {
    let byKey = merged.get(day);
    if (!byKey) merged.set(day, (byKey = new Map()));
    byKey.set(key, (byKey.get(key) ?? 0) + cost);
  };

  if (plan.raw) {
    const { sql, params } = whereClause(plan.raw);
    const rows = await db.all<{ day: string; key: string; cost_usd: number }>(
      `SELECT substr(ts, 1, 10) AS day, ${by} AS key, SUM(cost_usd) AS cost_usd
       FROM events ${sql} GROUP BY substr(ts, 1, 10), ${by}`,
      params,
    );
    for (const r of rows) add(r.day, r.key, r.cost_usd ?? 0);
  }
  if (plan.rollup) {
    const { sql, params } = rollupWhere(f, plan.rollup);
    const rows = await db.all<{ day: string; key: string; cost_usd: number }>(
      `SELECT day, ${by} AS key, SUM(cost_usd) AS cost_usd
       FROM events_daily ${sql} GROUP BY day, ${by}`,
      params,
    );
    for (const r of rows) add(r.day, r.key, r.cost_usd ?? 0);
  }

  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([day, byKey]) => [...byKey.entries()].map(([key, costUsd]) => ({ day, key, costUsd })));
}
