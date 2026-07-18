import type { Db } from "./db.js";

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

function totals(db: Db, f: Filters): SummaryTotals {
  const { sql, params } = whereClause(f);
  const row = db
    .prepare(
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
    )
    .get(...params) as unknown as RawTotals;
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

export function summary(db: Db, f: Filters): Summary {
  const current = totals(db, f);
  let previous: SummaryTotals | null = null;
  if (f.from && f.to) {
    const from = new Date(f.from).getTime();
    const to = new Date(f.to).getTime();
    const len = to - from;
    if (len > 0) {
      previous = totals(db, {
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
  totalTokens: number;
  costUsd: number;
}

export function timeseries(db: Db, f: Filters, interval: "hour" | "day" = "day"): TimeseriesPoint[] {
  const { sql, params } = whereClause(f);
  const fmt = interval === "hour" ? "%Y-%m-%dT%H:00:00Z" : "%Y-%m-%d";
  const rows = db
    .prepare(
      `SELECT
         strftime('${fmt}', ts) AS bucket,
         COUNT(*) AS events,
         SUM(prompt_tokens) AS prompt_tokens,
         SUM(completion_tokens) AS completion_tokens,
         SUM(total_tokens) AS total_tokens,
         SUM(cost_usd) AS cost_usd
       FROM events ${sql}
       GROUP BY bucket
       ORDER BY bucket`,
    )
    .all(...params) as unknown as Array<{
    bucket: string;
    events: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost_usd: number;
  }>;
  return rows.map((r) => ({
    bucket: r.bucket,
    events: r.events,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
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
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number | null;
}

export function breakdown(db: Db, f: Filters, by: BreakdownDimension): BreakdownRow[] {
  if (!BREAKDOWN_DIMENSIONS.includes(by)) {
    throw new Error(`invalid breakdown dimension: ${by}`);
  }
  const { sql, params } = whereClause(f);
  const rows = db
    .prepare(
      `SELECT
         ${by} AS key,
         COUNT(*) AS events,
         SUM(prompt_tokens) AS prompt_tokens,
         SUM(completion_tokens) AS completion_tokens,
         SUM(total_tokens) AS total_tokens,
         SUM(cost_usd) AS cost_usd,
         AVG(latency_ms) AS avg_latency
       FROM events ${sql}
       GROUP BY ${by}
       ORDER BY cost_usd DESC`,
    )
    .all(...params) as unknown as Array<{
    key: string;
    events: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost_usd: number;
    avg_latency: number | null;
  }>;
  return rows.map((r) => ({
    key: r.key,
    events: r.events,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    totalTokens: r.total_tokens,
    costUsd: r.cost_usd,
    avgLatencyMs: r.avg_latency,
  }));
}
