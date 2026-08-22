import { describe, expect, it } from "vitest";
import { columnExists, migrate, openStorage, toPgPlaceholders } from "../src/storage.js";
import { insertEvent } from "../src/db.js";
import { summary } from "../src/analytics.js";
import { memDb, PG_URL } from "./helpers.js";

describe("placeholder translation", () => {
  it("rewrites ? to $n in order", () => {
    expect(toPgPlaceholders("SELECT * FROM t WHERE a = ? AND b = ? OR c = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND b = $2 OR c = $3",
    );
    expect(toPgPlaceholders("SELECT 1")).toBe("SELECT 1");
  });
});

describe("migrations", () => {
  it("applies every migration on a fresh database", async () => {
    const db = await memDb();
    const applied = await db.all<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id");
    expect(applied.map((r) => r.id)).toEqual([
      "001-core",
      "002-idempotent-ingest",
      "003-alert-routing",
      "004-rollups",
    ]);
  });

  it("is a no-op on an already-migrated database", async () => {
    const db = await memDb();
    // openStorage already migrated; running again must change nothing.
    expect(await migrate(db)).toEqual([]);
    expect(await migrate(db)).toEqual([]);
  });

  it("creates the columns later migrations add", async () => {
    const db = await memDb();
    expect(await columnExists(db, "events", "dedupe_key")).toBe(true);
    expect(await columnExists(db, "alert_channels", "min_severity")).toBe(true);
    expect(await columnExists(db, "alert_channels", "project_filter")).toBe(true);
    expect(await columnExists(db, "alert_channels", "format")).toBe(true);
    expect(await columnExists(db, "alert_history", "attempts")).toBe(true);
    expect(await columnExists(db, "alert_history", "last_error")).toBe(true);
  });

  it("reports missing columns and tables as absent", async () => {
    const db = await memDb();
    expect(await columnExists(db, "events", "no_such_column")).toBe(false);
    expect(await columnExists(db, "no_such_table", "id")).toBe(false);
  });

  it("seeds exactly one rollup_state row", async () => {
    const db = await memDb();
    const rows = await db.all("SELECT * FROM rollup_state");
    expect(rows).toHaveLength(1);
    // Re-running migrations must not insert a second singleton row.
    await migrate(db);
    expect(await db.all("SELECT * FROM rollup_state")).toHaveLength(1);
  });

  it("upgrades a pre-existing v1 database in place", async () => {
    // Simulate a deployment created before the newer migrations existed:
    // core tables present, migration ledger only aware of 001.
    const db = await memDb();
    await db.exec("DROP TABLE events");
    await db.exec(`CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL, project TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL, operation TEXT NOT NULL DEFAULT '', user_id TEXT NOT NULL DEFAULT '',
      prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms REAL, cost_usd REAL NOT NULL, prompt_hash TEXT NOT NULL DEFAULT '',
      metadata TEXT NOT NULL DEFAULT '{}')`);
    await db.run("DELETE FROM schema_migrations WHERE id <> '001-core'");
    // A row written by the old schema, with no dedupe_key column.
    await db.run(
      `INSERT INTO events (ts, project, model, prompt_tokens, completion_tokens, total_tokens, cost_usd)
       VALUES ('2026-07-01T00:00:00.000Z', 'legacy', 'm', 10, 5, 15, 2.5)`,
    );

    const ran = await migrate(db);
    expect(ran).toEqual(["002-idempotent-ingest", "003-alert-routing", "004-rollups"]);

    // The legacy row survives and its backfilled dedupe_key defaults to ''.
    const s = await summary(db, {});
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(2.5);
    const legacy = await db.get<{ dedupe_key: string }>("SELECT dedupe_key FROM events");
    expect(legacy!.dedupe_key).toBe("");

    // And idempotent ingest works from here on.
    expect(await insertEvent(db, { project: "p", model: "m", promptTokens: 1, completionTokens: 1, costUsd: 1, dedupeKey: "k" })).toBeTypeOf("number");
    expect(await insertEvent(db, { project: "p", model: "m", promptTokens: 1, completionTokens: 1, costUsd: 1, dedupeKey: "k" })).toBeNull();
  });

  it.skipIf(!PG_URL)("applies cleanly against a real Postgres database", async () => {
    const db = await openStorage(PG_URL);
    try {
      expect(await migrate(db)).toEqual([]); // openStorage already ran them
      expect(await columnExists(db, "events", "dedupe_key")).toBe(true);
      expect(await columnExists(db, "events_daily", "latency_sum")).toBe(true);
    } finally {
      await db.close();
    }
  });
});
