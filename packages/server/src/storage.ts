/**
 * Storage layer: one small SQL-driver interface with two backends —
 * SQLite (Node's built-in node:sqlite, the zero-dependency default) and
 * PostgreSQL (via `pg`). SQL throughout the codebase is written with `?`
 * placeholders and a dialect-neutral subset (ISO-8601 TEXT timestamps,
 * substr() bucketing, explicit aggregates in HAVING); the Postgres driver
 * rewrites placeholders to $1..$n.
 */
import { DatabaseSync } from "node:sqlite";

export type Row = Record<string, unknown>;
export type Dialect = "sqlite" | "postgres";

export interface SqlDriver {
  readonly dialect: Dialect;
  all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** INSERT returning the new row's id (RETURNING on pg, lastInsertRowid on sqlite). */
  insertReturningId(sql: string, params?: unknown[]): Promise<number>;
  exec(sql: string): Promise<void>;
  /**
   * Run `fn` inside BEGIN/COMMIT. Transactions are serialized driver-wide
   * (single connection), so concurrent callers queue rather than interleave.
   */
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** GREATEST(a, b) — SQLite spells the scalar form MAX(a, b). */
export function greatest2(dialect: Dialect, a: string, b: string): string {
  return dialect === "postgres" ? `GREATEST(${a}, ${b})` : `MAX(${a}, ${b})`;
}

const SQLITE_SCHEMA = `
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
  latency_ms REAL,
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

CREATE TABLE IF NOT EXISTS alert_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
  url TEXT NOT NULL,
  secret TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  budget_id INTEGER NOT NULL,
  project TEXT NOT NULL,
  period TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  period_start TEXT NOT NULL,
  spend_usd REAL NOT NULL,
  limit_usd REAL NOT NULL,
  projected_usd REAL NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (budget_id, severity, period_start)
);
`;

const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  ts TEXT NOT NULL,
  project TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  prompt_tokens BIGINT NOT NULL,
  completion_tokens BIGINT NOT NULL,
  total_tokens BIGINT NOT NULL,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION,
  cost_usd DOUBLE PRECISION NOT NULL,
  prompt_hash TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS idx_events_project_ts ON events (project, ts);
CREATE INDEX IF NOT EXISTS idx_events_model_ts ON events (model, ts);
CREATE INDEX IF NOT EXISTS idx_events_prompt_hash ON events (prompt_hash);

CREATE TABLE IF NOT EXISTS budgets (
  id BIGSERIAL PRIMARY KEY,
  project TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('daily', 'monthly')),
  limit_usd DOUBLE PRECISION NOT NULL CHECK (limit_usd > 0),
  created_at TEXT NOT NULL,
  UNIQUE (project, period)
);

CREATE TABLE IF NOT EXISTS pricing_overrides (
  model TEXT PRIMARY KEY,
  input_per_mtok DOUBLE PRECISION NOT NULL,
  output_per_mtok DOUBLE PRECISION NOT NULL,
  cache_read_per_mtok DOUBLE PRECISION,
  cache_write_per_mtok DOUBLE PRECISION
);

CREATE TABLE IF NOT EXISTS alert_channels (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
  url TEXT NOT NULL,
  secret TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_history (
  id BIGSERIAL PRIMARY KEY,
  budget_id BIGINT NOT NULL,
  project TEXT NOT NULL,
  period TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  period_start TEXT NOT NULL,
  spend_usd DOUBLE PRECISION NOT NULL,
  limit_usd DOUBLE PRECISION NOT NULL,
  projected_usd DOUBLE PRECISION NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (budget_id, severity, period_start)
);
`;

abstract class BaseDriver implements SqlDriver {
  abstract readonly dialect: Dialect;
  abstract all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  abstract run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  abstract insertReturningId(sql: string, params?: unknown[]): Promise<number>;
  abstract exec(sql: string): Promise<void>;
  abstract close(): Promise<void>;

  async get<T = Row>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.all<T>(sql, params);
    return rows[0];
  }

  private txLock: Promise<unknown> = Promise.resolve();

  withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.txLock.then(async () => {
      await this.exec("BEGIN");
      try {
        const result = await fn();
        await this.exec("COMMIT");
        return result;
      } catch (err) {
        await this.exec("ROLLBACK");
        throw err;
      }
    });
    this.txLock = job.catch(() => {});
    return job;
  }
}

class SqliteDriver extends BaseDriver {
  readonly dialect = "sqlite" as const;
  private db: DatabaseSync;

  constructor(path: string) {
    super();
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SQLITE_SCHEMA);
  }

  async all<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as never[])) as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const result = this.db.prepare(sql).run(...(params as never[]));
    return { changes: Number(result.changes) };
  }

  async insertReturningId(sql: string, params: unknown[] = []): Promise<number> {
    const result = this.db.prepare(sql).run(...(params as never[]));
    return Number(result.lastInsertRowid);
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

/** Rewrite `?` placeholders to Postgres-style $1..$n. */
export function toPgPlaceholders(sql: string): string {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}

interface PgClientLike {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
  end(): Promise<void>;
}

class PostgresDriver extends BaseDriver {
  readonly dialect = "postgres" as const;

  private constructor(private client: PgClientLike) {
    super();
  }

  // A single connection can't multiplex queries — serialize them so callers
  // may fan out freely (pg would otherwise queue with a deprecation warning).
  private queue: Promise<unknown> = Promise.resolve();

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.queue.then(fn, fn);
    this.queue = job.catch(() => {});
    return job;
  }

  static async connect(url: string): Promise<PostgresDriver> {
    // Dynamic import keeps `pg` out of the require path for SQLite users.
    const pg = await import("pg");
    // COUNT()/SUM() return int8/numeric, which pg hands back as strings.
    pg.default.types.setTypeParser(20, (v: string) => Number(v));
    pg.default.types.setTypeParser(1700, (v: string) => Number(v));
    const client = new pg.default.Client({ connectionString: url }) as unknown as PgClientLike;
    await client.connect();
    const driver = new PostgresDriver(client);
    await driver.exec(POSTGRES_SCHEMA);
    return driver;
  }

  async all<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.enqueue(() => this.client.query(toPgPlaceholders(sql), params));
    return res.rows as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const res = await this.enqueue(() => this.client.query(toPgPlaceholders(sql), params));
    return { changes: res.rowCount ?? 0 };
  }

  async insertReturningId(sql: string, params: unknown[] = []): Promise<number> {
    const res = await this.enqueue(() =>
      this.client.query(`${toPgPlaceholders(sql)} RETURNING id`, params),
    );
    return Number((res.rows[0] as { id: number | string }).id);
  }

  async exec(sql: string): Promise<void> {
    await this.enqueue(() => this.client.query(sql));
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

/**
 * Open a storage backend. A postgres:// / postgresql:// URL selects the
 * Postgres driver; anything else is treated as a SQLite file path
 * (":memory:" included).
 */
export async function openStorage(target?: string): Promise<SqlDriver> {
  const resolved =
    target ?? process.env.TOKENLENS_DATABASE_URL ?? process.env.TOKENLENS_DB ?? "tokenlens.db";
  if (/^postgres(ql)?:\/\//.test(resolved)) {
    return PostgresDriver.connect(resolved);
  }
  return new SqliteDriver(resolved);
}
