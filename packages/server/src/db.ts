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
  metadata?: Record<string, unknown>;
}

export async function insertEvent(
  db: SqlDriver,
  e: UsageEventInput & { costUsd: number },
): Promise<number> {
  const totalTokens =
    e.promptTokens + e.completionTokens + (e.cacheReadTokens ?? 0) + (e.cacheWriteTokens ?? 0);
  return db.insertReturningId(
    `INSERT INTO events (
       ts, project, provider, model, operation, user_id,
       prompt_tokens, completion_tokens, total_tokens,
       cache_read_tokens, cache_write_tokens, latency_ms, cost_usd, prompt_hash, metadata
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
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
      JSON.stringify(e.metadata ?? {}),
    ],
  );
}
