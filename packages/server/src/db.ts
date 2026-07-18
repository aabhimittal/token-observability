import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  project TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  cost_usd REAL NOT NULL,
  prompt_hash TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS idx_events_project_ts ON events (project, ts);
CREATE INDEX IF NOT EXISTS idx_events_model_ts ON events (model, ts);
CREATE INDEX IF NOT EXISTS idx_events_prompt_hash ON events (prompt_hash);

CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('daily', 'monthly')),
  limit_usd REAL NOT NULL CHECK (limit_usd > 0),
  created_at TEXT NOT NULL,
  UNIQUE (project, period)
);

CREATE TABLE IF NOT EXISTS pricing_overrides (
  model TEXT PRIMARY KEY,
  input_per_mtok REAL NOT NULL,
  output_per_mtok REAL NOT NULL,
  cache_read_per_mtok REAL,
  cache_write_per_mtok REAL
);
`;

export function openDb(path: string = process.env.TOKENLENS_DB ?? "tokenlens.db"): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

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

export interface InsertedEvent extends Required<Omit<UsageEventInput, "metadata" | "latencyMs" | "costUsd">> {
  id: number;
  latencyMs: number | null;
  costUsd: number;
  totalTokens: number;
  metadata: Record<string, unknown>;
}

export function insertEvent(db: Db, e: UsageEventInput & { costUsd: number }): number {
  const stmt = db.prepare(`
    INSERT INTO events (
      ts, project, provider, model, operation, user_id,
      prompt_tokens, completion_tokens, total_tokens,
      cache_read_tokens, cache_write_tokens, latency_ms, cost_usd, prompt_hash, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const totalTokens =
    e.promptTokens + e.completionTokens + (e.cacheReadTokens ?? 0) + (e.cacheWriteTokens ?? 0);
  const result = stmt.run(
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
  );
  return Number(result.lastInsertRowid);
}
