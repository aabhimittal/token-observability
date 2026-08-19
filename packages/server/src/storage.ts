/**
 * Storage layer: one small SQL-driver interface with two backends —
 * SQLite (Node's built-in node:sqlite, the zero-dependency default) and
 * PostgreSQL (via `pg`). SQL throughout the codebase is written with `?`
 * placeholders and a dialect-neutral subset (ISO-8601 TEXT timestamps,
 * substr() bucketing, explicit aggregates in HAVING); the Postgres driver
 * rewrites placeholders to $1..$n.
 *
 * Schema changes go through the versioned migration list at the bottom of
 * this file, never by editing an earlier migration — deployments that
 * already ran it would silently skip the change.
 */
import { AsyncLocalStorage } from "node:async_hooks";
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
  /** As {@link insertReturningId}, but yields null when the row was skipped (DO NOTHING). */
  insertReturningIdOrNull(sql: string, params?: unknown[]): Promise<number | null>;
  exec(sql: string): Promise<void>;
  /**
   * Run `fn` inside BEGIN/COMMIT with exclusive use of the connection:
   * statements issued by `fn` run immediately, while statements from other
   * callers queue until the transaction commits or rolls back.
   */
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** GREATEST(a, b) — SQLite spells the scalar form MAX(a, b). */
export function greatest2(dialect: Dialect, a: string, b: string): string {
  return dialect === "postgres" ? `GREATEST(${a}, ${b})` : `MAX(${a}, ${b})`;
}

/**
 * Marks the async context of a running transaction. Statements inherit it
 * through awaits, which is what lets the driver tell "issued inside the
 * transaction" apart from "issued by an unrelated concurrent caller".
 */
const txContext = new AsyncLocalStorage<true>();

abstract class BaseDriver implements SqlDriver {
  abstract readonly dialect: Dialect;
  protected abstract rawAll<T>(sql: string, params: unknown[]): Promise<T[]>;
  protected abstract rawRun(sql: string, params: unknown[]): Promise<{ changes: number }>;
  /** INSERT that reports the generated id; null when nothing was written. */
  protected abstract rawInsert(sql: string, params: unknown[]): Promise<{ changes: number; id: number | null }>;
  protected abstract rawExec(sql: string): Promise<void>;
  abstract close(): Promise<void>;

  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Serialize against the single connection. Calls made from inside a
   * transaction bypass the queue — the transaction already owns the slot,
   * so queueing them behind it would deadlock.
   */
  protected serialize<T>(fn: () => Promise<T>): Promise<T> {
    if (txContext.getStore()) return fn();
    const job = this.queue.then(fn, fn);
    this.queue = job.catch(() => {});
    return job;
  }

  all<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.serialize(() => this.rawAll<T>(sql, params));
  }

  async get<T = Row>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.all<T>(sql, params);
    return rows[0];
  }

  run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    return this.serialize(() => this.rawRun(sql, params));
  }

  async insertReturningId(sql: string, params: unknown[] = []): Promise<number> {
    const id = await this.insertReturningIdOrNull(sql, params);
    if (id == null) throw new Error("insert did not produce a row id");
    return id;
  }

  async insertReturningIdOrNull(sql: string, params: unknown[] = []): Promise<number | null> {
    const res = await this.serialize(() => this.rawInsert(sql, params));
    return res.changes === 0 ? null : res.id;
  }

  exec(sql: string): Promise<void> {
    return this.serialize(() => this.rawExec(sql));
  }

  withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.serialize(() =>
      txContext.run(true, async () => {
        await this.rawExec("BEGIN");
        try {
          const result = await fn();
          await this.rawExec("COMMIT");
          return result;
        } catch (err) {
          try {
            await this.rawExec("ROLLBACK");
          } catch {
            // A connection-level failure already aborted the transaction.
          }
          throw err;
        }
      }),
    );
  }
}

class SqliteDriver extends BaseDriver {
  readonly dialect = "sqlite" as const;
  private db: DatabaseSync;

  constructor(path: string) {
    super();
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    // Wait rather than fail when another process holds a write lock.
    this.db.exec("PRAGMA busy_timeout = 5000;");
  }

  protected async rawAll<T>(sql: string, params: unknown[]): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as never[])) as T[];
  }

  protected async rawRun(sql: string, params: unknown[]): Promise<{ changes: number }> {
    const result = this.db.prepare(sql).run(...(params as never[]));
    return { changes: Number(result.changes) };
  }

  protected async rawInsert(sql: string, params: unknown[]): Promise<{ changes: number; id: number | null }> {
    const result = this.db.prepare(sql).run(...(params as never[]));
    const changes = Number(result.changes);
    // lastInsertRowid still holds the *previous* insert's id when nothing
    // was written, so it is only meaningful when changes > 0.
    return { changes, id: changes === 0 ? null : Number(result.lastInsertRowid) };
  }

  protected async rawExec(sql: string): Promise<void> {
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

  static async connect(url: string): Promise<PostgresDriver> {
    // Dynamic import keeps `pg` out of the require path for SQLite users.
    const pg = await import("pg");
    // COUNT()/SUM() return int8/numeric, which pg hands back as strings.
    pg.default.types.setTypeParser(20, (v: string) => Number(v));
    pg.default.types.setTypeParser(1700, (v: string) => Number(v));
    const client = new pg.default.Client({ connectionString: url }) as unknown as PgClientLike;
    await client.connect();
    return new PostgresDriver(client);
  }

  protected async rawAll<T>(sql: string, params: unknown[]): Promise<T[]> {
    const res = await this.client.query(toPgPlaceholders(sql), params);
    return res.rows as T[];
  }

  protected async rawRun(sql: string, params: unknown[]): Promise<{ changes: number }> {
    const res = await this.client.query(toPgPlaceholders(sql), params);
    return { changes: res.rowCount ?? 0 };
  }

  protected async rawInsert(sql: string, params: unknown[]): Promise<{ changes: number; id: number | null }> {
    const text = /RETURNING/i.test(sql) ? toPgPlaceholders(sql) : `${toPgPlaceholders(sql)} RETURNING id`;
    const res = await this.client.query(text, params);
    const idRow = res.rows[0] as { id?: number | string } | undefined;
    return { changes: res.rowCount ?? 0, id: idRow?.id == null ? null : Number(idRow.id) };
  }

  protected async rawExec(sql: string): Promise<void> {
    await this.client.query(sql);
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

/** True when `table.column` exists — the portable guard for ADD COLUMN. */
export async function columnExists(db: SqlDriver, table: string, column: string): Promise<boolean> {
  if (db.dialect === "postgres") {
    const row = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name = ? AND column_name = ?",
      [table, column],
    );
    return (row?.n ?? 0) > 0;
  }
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name = ?`,
    [table, column],
  );
  return (row?.n ?? 0) > 0;
}

async function addColumn(db: SqlDriver, table: string, column: string, ddl: string): Promise<void> {
  if (await columnExists(db, table, column)) return;
  await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

interface Migration {
  id: string;
  up: (db: SqlDriver) => Promise<void>;
}

/** BIGINT on Postgres; SQLite's INTEGER is already 64-bit. */
function bigint(d: Dialect): string {
  return d === "postgres" ? "BIGINT" : "INTEGER";
}
/** DOUBLE PRECISION on Postgres; REAL on SQLite is an IEEE-754 double. */
function real(d: Dialect): string {
  return d === "postgres" ? "DOUBLE PRECISION" : "REAL";
}
/** Auto-incrementing primary key. */
function pk(d: Dialect): string {
  return d === "postgres" ? "BIGSERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
}

const MIGRATIONS: Migration[] = [
  {
    id: "001-core",
    up: async (db) => {
      const d = db.dialect;
      await db.exec(`
        CREATE TABLE IF NOT EXISTS events (
          id ${pk(d)},
          ts TEXT NOT NULL,
          project TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL,
          operation TEXT NOT NULL DEFAULT '',
          user_id TEXT NOT NULL DEFAULT '',
          prompt_tokens ${bigint(d)} NOT NULL,
          completion_tokens ${bigint(d)} NOT NULL,
          total_tokens ${bigint(d)} NOT NULL,
          cache_read_tokens ${bigint(d)} NOT NULL DEFAULT 0,
          cache_write_tokens ${bigint(d)} NOT NULL DEFAULT 0,
          latency_ms ${real(d)},
          cost_usd ${real(d)} NOT NULL,
          prompt_hash TEXT NOT NULL DEFAULT '',
          metadata TEXT NOT NULL DEFAULT '{}'
        )`);
      await db.exec("CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts)");
      await db.exec("CREATE INDEX IF NOT EXISTS idx_events_project_ts ON events (project, ts)");
      await db.exec("CREATE INDEX IF NOT EXISTS idx_events_model_ts ON events (model, ts)");
      await db.exec("CREATE INDEX IF NOT EXISTS idx_events_prompt_hash ON events (prompt_hash)");

      await db.exec(`
        CREATE TABLE IF NOT EXISTS budgets (
          id ${pk(d)},
          project TEXT NOT NULL,
          period TEXT NOT NULL CHECK (period IN ('daily', 'monthly')),
          limit_usd ${real(d)} NOT NULL CHECK (limit_usd > 0),
          created_at TEXT NOT NULL,
          UNIQUE (project, period)
        )`);

      await db.exec(`
        CREATE TABLE IF NOT EXISTS pricing_overrides (
          model TEXT PRIMARY KEY,
          input_per_mtok ${real(d)} NOT NULL,
          output_per_mtok ${real(d)} NOT NULL,
          cache_read_per_mtok ${real(d)},
          cache_write_per_mtok ${real(d)}
        )`);

      await db.exec(`
        CREATE TABLE IF NOT EXISTS alert_channels (
          id ${pk(d)},
          kind TEXT NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
          url TEXT NOT NULL,
          secret TEXT,
          created_at TEXT NOT NULL
        )`);

      await db.exec(`
        CREATE TABLE IF NOT EXISTS alert_history (
          id ${pk(d)},
          budget_id ${bigint(d)} NOT NULL,
          project TEXT NOT NULL,
          period TEXT NOT NULL,
          severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
          period_start TEXT NOT NULL,
          spend_usd ${real(d)} NOT NULL,
          limit_usd ${real(d)} NOT NULL,
          projected_usd ${real(d)} NOT NULL,
          delivered ${bigint(d)} NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE (budget_id, severity, period_start)
        )`);
    },
  },
  {
    id: "002-idempotent-ingest",
    up: async (db) => {
      await addColumn(db, "events", "dedupe_key", "TEXT NOT NULL DEFAULT ''");
      // Partial index: '' means "caller supplied no key", and those must not
      // collide with each other.
      await db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_events_dedupe ON events (dedupe_key) WHERE dedupe_key <> ''",
      );
    },
  },
  {
    id: "003-alert-routing",
    up: async (db) => {
      await addColumn(db, "alert_channels", "min_severity", "TEXT NOT NULL DEFAULT 'warning'");
      await addColumn(db, "alert_channels", "project_filter", "TEXT NOT NULL DEFAULT ''");
      await addColumn(db, "alert_channels", "format", "TEXT NOT NULL DEFAULT 'json'");
      await addColumn(db, "alert_history", "attempts", `${bigint(db.dialect)} NOT NULL DEFAULT 0`);
      await addColumn(db, "alert_history", "last_error", "TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    id: "004-rollups",
    up: async (db) => {
      const d = db.dialect;
      await db.exec(`
        CREATE TABLE IF NOT EXISTS events_daily (
          day TEXT NOT NULL,
          project TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          operation TEXT NOT NULL,
          user_id TEXT NOT NULL,
          events ${bigint(d)} NOT NULL,
          prompt_tokens ${bigint(d)} NOT NULL,
          completion_tokens ${bigint(d)} NOT NULL,
          cache_read_tokens ${bigint(d)} NOT NULL,
          cache_write_tokens ${bigint(d)} NOT NULL,
          total_tokens ${bigint(d)} NOT NULL,
          cost_usd ${real(d)} NOT NULL,
          latency_sum ${real(d)} NOT NULL DEFAULT 0,
          latency_count ${bigint(d)} NOT NULL DEFAULT 0,
          PRIMARY KEY (day, project, provider, model, operation, user_id)
        )`);
      await db.exec("CREATE INDEX IF NOT EXISTS idx_events_daily_day ON events_daily (day)");
      await db.exec(`
        CREATE TABLE IF NOT EXISTS rollup_state (
          id ${bigint(d)} PRIMARY KEY,
          rolled_through TEXT NOT NULL DEFAULT '',
          raw_pruned_before TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL DEFAULT ''
        )`);
      await db.run("INSERT INTO rollup_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    },
  },
];

/** Apply pending migrations in order. Safe to run on every startup. */
export async function migrate(db: SqlDriver): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const applied = new Set(
    (await db.all<{ id: string }>("SELECT id FROM schema_migrations")).map((r) => r.id),
  );
  const ran: string[] = [];
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    await m.up(db);
    await db.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
      m.id,
      new Date().toISOString(),
    ]);
    ran.push(m.id);
  }
  return ran;
}

/**
 * Open a storage backend and bring its schema up to date. A postgres:// /
 * postgresql:// URL selects the Postgres driver; anything else is treated as
 * a SQLite file path (":memory:" included).
 */
export async function openStorage(target?: string): Promise<SqlDriver> {
  const resolved =
    target ?? process.env.TOKENLENS_DATABASE_URL ?? process.env.TOKENLENS_DB ?? "tokenlens.db";
  const db = /^postgres(ql)?:\/\//.test(resolved)
    ? await PostgresDriver.connect(resolved)
    : new SqliteDriver(resolved);
  await migrate(db);
  return db;
}
