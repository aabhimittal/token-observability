import type { SqlDriver } from "./storage.js";

export interface UsageEventInput {
  ts?: string;
  project: string;
  provider?: string;
  model: string;
  operation?: string;
  userId?: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latencyMs?: number;
  costUsd?: number;
  promptHash?: string;
  /**
   * Caller-supplied idempotency key. SDK delivery is at-least-once — a flush
   * that times out after the server committed will be retried — so a stable
   * key per logical event is what keeps a retry from double-counting spend.
   */
  dedupeKey?: string;
  metadata?: Record<string, unknown>;
}

function eventParams(e: UsageEventInput & { costUsd: number }): unknown[] {
  const totalTokens =
    e.promptTokens + e.completionTokens + (e.cacheReadTokens ?? 0) + (e.cacheWriteTokens ?? 0);
  return [
    e.ts ?? new Date().toISOString(),
    e.project,
    e.provider ?? "",
    e.model,
    e.operation ?? "",
    e.userId ?? "",
    e.promptTokens,
    e.completionTokens,
    totalTokens,
    e.cacheReadTokens ?? 0,
    e.cacheWriteTokens ?? 0,
    e.latencyMs ?? null,
    e.costUsd,
    e.promptHash ?? "",
    e.dedupeKey ?? "",
    JSON.stringify(e.metadata ?? {}),
  ];
}

const INSERT_SQL = `INSERT INTO events (
   ts, project, provider, model, operation, user_id,
   prompt_tokens, completion_tokens, total_tokens,
   cache_read_tokens, cache_write_tokens, latency_ms, cost_usd, prompt_hash, dedupe_key, metadata
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Insert one event. Returns its id, or null when a row with the same
 * `dedupeKey` already exists (the insert was a no-op).
 */
export async function insertEvent(
  db: SqlDriver,
  e: UsageEventInput & { costUsd: number },
): Promise<number | null> {
  const params = eventParams(e);
  if (!e.dedupeKey) {
    return db.insertReturningId(INSERT_SQL, params);
  }
  // The unique index is partial (dedupe_key <> ''), so the conflict target
  // has to repeat the predicate for both dialects to match it.
  return db.insertReturningIdOrNull(
    `${INSERT_SQL} ON CONFLICT (dedupe_key) WHERE dedupe_key <> '' DO NOTHING`,
    params,
  );
}
