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

function whereClause(f: Filters): { sql: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (f.project) {
    clauses.push("project = ?");
    params.push(f.project);
  }
  if (f.model) {
    clauses.push("model = ?");
    params.push(f.model);
  }
  if (f.provider) {
    clauses.push("provider = ?");
    params.push(f.provider);
  }
  if (f.operation) {
    clauses.push("operation = ?");
    params.push(f.operation);
  }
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
  avg_latency: number | null;
}

async function totals(db: SqlDriver, f: Filters): Promise<SummaryTotals> {
  const { sql, params } = whereClause(f);
  const row = (await db.get<RawTotals>(
    `SELECT
       COUNT(*) AS events,
       SUM(prompt_tokens) AS prompt_tokens,
       SUM(completion_tokens) AS completion_tokens,
       SUM(cache_read_tokens) AS cache_read_tokens,
       SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(total_tokens) AS total_tokens,
       SUM(cost_usd) AS cost_usd,
       AVG(latency_ms) AS avg_latency
     FROM events ${sql}`,
    params,
  ))!;
  const prompt = row.prompt_tokens ?? 0;
  const cacheRead = row.cache_read_tokens ?? 0;
  const inputTotal = prompt + cacheRead;
  return {
    events: row.events,
    promptTokens: prompt,
    completionTokens: row.completion_tokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: row.cache_write_tokens ?? 0,
    totalTokens: row.total_tokens ?? 0,
    costUsd: row.cost_usd ?? 0,
    avgLatencyMs: row.avg_latency,
    cacheHitRate: inputTotal > 0 ? cacheRead / inputTotal : 0,
  };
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

export async function timeseries(
  db: SqlDriver,
  f: Filters,
  interval: "hour" | "day" = "day",
): Promise<TimeseriesPoint[]> {
  const { sql, params } = whereClause(f);
  // ISO-8601 TEXT timestamps make bucketing a dialect-neutral substring.
  const bucketExpr =
    interval === "hour" ? "substr(ts, 1, 13) || ':00:00Z'" : "substr(ts, 1, 10)";
  const rows = await db.all<{
    bucket: string;
    events: number;
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number;
    cost_usd: number;
  }>(
    `SELECT
       ${bucketExpr} AS bucket,
       COUNT(*) AS events,
       SUM(prompt_tokens) AS prompt_tokens,
       SUM(completion_tokens) AS completion_tokens,
       SUM(cache_read_tokens) AS cache_read_tokens,
       SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(total_tokens) AS total_tokens,
       SUM(cost_usd) AS cost_usd
     FROM events ${sql}
     GROUP BY ${bucketExpr}
     ORDER BY bucket`,
    params,
  );
  return rows.map((r) => ({
    bucket: r.bucket,
    events: r.events,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    totalTokens: r.total_tokens,
    costUsd: r.cost_usd,
  }));
}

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
  if (!BREAKDOWN_DIMENSIONS.includes(by)) {
    throw new Error(`invalid breakdown dimension: ${by}`);
  }
  const { sql, params } = whereClause(f);
  const orderExpr = orderBy === "tokens" ? "SUM(total_tokens)" : "SUM(cost_usd)";
  const rows = await db.all<{
    key: string;
    events: number;
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number;
    cost_usd: number;
    avg_latency: number | null;
  }>(
    `SELECT
       ${by} AS key,
       COUNT(*) AS events,
       SUM(prompt_tokens) AS prompt_tokens,
       SUM(completion_tokens) AS completion_tokens,
       SUM(cache_read_tokens) AS cache_read_tokens,
       SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(total_tokens) AS total_tokens,
       SUM(cost_usd) AS cost_usd,
       AVG(latency_ms) AS avg_latency
     FROM events ${sql}
     GROUP BY ${by}
     ORDER BY ${orderExpr} DESC`,
    params,
  );
  return rows.map((r) => ({
    key: r.key,
    events: r.events,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    totalTokens: r.total_tokens,
    costUsd: r.cost_usd,
    avgLatencyMs: r.avg_latency,
  }));
}
