/**
 * Retention rollups.
 *
 * Raw events are the source of truth, but a busy deployment accumulates them
 * faster than anyone queries them at per-event resolution. `runRollup`
 * aggregates *complete* UTC days into `events_daily`, then optionally prunes
 * raw events older than the retention window.
 *
 * Two invariants keep this safe:
 *   1. Only days strictly before "today" are rolled up — a day still
 *      receiving events would produce a rollup row that is immediately stale.
 *   2. Raw events are never pruned past what has been rolled up, no matter
 *      how short the retention window is. Losing the rollup and the raw rows
 *      for the same day would silently delete history.
 *
 * Re-running is idempotent: each day is rewritten wholesale.
 */
import type { SqlDriver } from "./storage.js";

/** Start of the UTC day containing `d`, as YYYY-MM-DD. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Midnight UTC at the start of `day`, as an ISO timestamp. */
export function dayStartIso(day: string): string {
  return `${day}T00:00:00.000Z`;
}

/** `day` shifted by n days, as YYYY-MM-DD. */
export function shiftDay(day: string, n: number): string {
  return utcDay(new Date(Date.parse(dayStartIso(day)) + n * 86_400_000));
}

export interface RollupState {
  /** last complete day aggregated into events_daily ('' = none) */
  rolledThrough: string;
  /** raw events before this instant have been pruned ('' = none) */
  rawPrunedBefore: string;
  updatedAt: string;
}

export async function rollupState(db: SqlDriver): Promise<RollupState> {
  const row = await db.get<{
    rolled_through: string;
    raw_pruned_before: string;
    updated_at: string;
  }>("SELECT rolled_through, raw_pruned_before, updated_at FROM rollup_state WHERE id = 1");
  return {
    rolledThrough: row?.rolled_through ?? "",
    rawPrunedBefore: row?.raw_pruned_before ?? "",
    updatedAt: row?.updated_at ?? "",
  };
}

export interface RollupOptions {
  now?: Date;
  /**
   * Delete raw events older than this many days once they are rolled up.
   * Omitted / undefined = never prune (the default: rollups accumulate
   * alongside raw events and queries stay on the raw path).
   */
  retentionDays?: number;
  /** cap on days aggregated per invocation, so a first run can't stall (default 400) */
  maxDays?: number;
  /**
   * Also re-aggregate this many already-rolled days each run (default 3), so
   * events that arrive late — a backfill, or an SDK buffer that drained after
   * an outage — still make it into the rollup. Re-rolling is idempotent.
   */
  lookbackDays?: number;
}

export interface RollupResult {
  daysRolled: string[];
  rowsWritten: number;
  rawEventsPruned: number;
  rolledThrough: string;
  rawPrunedBefore: string;
  /** set when retention was requested but clamped to protect unrolled days */
  retentionClampedTo?: string;
}

const AGGREGATE_COLUMNS = `
  substr(ts, 1, 10) AS day, project, provider, model, operation, user_id,
  COUNT(*) AS events,
  SUM(prompt_tokens) AS prompt_tokens,
  SUM(completion_tokens) AS completion_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(total_tokens) AS total_tokens,
  SUM(cost_usd) AS cost_usd,
  COALESCE(SUM(latency_ms), 0) AS latency_sum,
  COUNT(latency_ms) AS latency_count`;

/**
 * Aggregate complete days into `events_daily` and optionally prune raw
 * events. Safe to run repeatedly (e.g. from a cron or the interval loop).
 */
export async function runRollup(db: SqlDriver, opts: RollupOptions = {}): Promise<RollupResult> {
  const now = opts.now ?? new Date();
  const maxDays = opts.maxDays ?? 400;
  const today = utcDay(now);
  const state = await rollupState(db);

  // Candidate days: complete (< today), past the prune boundary, and either
  // new or inside the late-arrival lookback window.
  const lookback = opts.lookbackDays ?? 3;
  const after =
    state.rolledThrough === "" ? "" : shiftDay(state.rolledThrough, -Math.max(lookback, 0));
  // A pruned day has no raw rows left, so re-rolling it would wipe its
  // rollup. Days are pruned whole, so a single day-level floor is exact.
  const floor = state.rawPrunedBefore === "" ? "" : state.rawPrunedBefore.slice(0, 10);
  const candidates = await db.all<{ day: string }>(
    `SELECT DISTINCT substr(ts, 1, 10) AS day
     FROM events
     WHERE substr(ts, 1, 10) < ? AND substr(ts, 1, 10) > ? AND substr(ts, 1, 10) >= ?
     ORDER BY day
     LIMIT ?`,
    [today, after, floor, maxDays],
  );

  let rowsWritten = 0;
  const daysRolled: string[] = [];

  for (const { day } of candidates) {
    await db.withTransaction(async () => {
      // Rewrite the day wholesale so a re-run cannot double-count.
      await db.run("DELETE FROM events_daily WHERE day = ?", [day]);
      const res = await db.run(
        `INSERT INTO events_daily (
           day, project, provider, model, operation, user_id,
           events, prompt_tokens, completion_tokens, cache_read_tokens,
           cache_write_tokens, total_tokens, cost_usd, latency_sum, latency_count
         )
         SELECT ${AGGREGATE_COLUMNS}
         FROM events
         WHERE ts >= ? AND ts < ?
         GROUP BY substr(ts, 1, 10), project, provider, model, operation, user_id`,
        [dayStartIso(day), dayStartIso(shiftDay(day, 1))],
      );
      rowsWritten += res.changes;
    });
    daysRolled.push(day);
  }

  // Never regress: a run that only re-rolled lookback days still leaves the
  // frontier where it was.
  const latest = daysRolled.length ? daysRolled[daysRolled.length - 1] : "";
  const rolledThrough = latest > state.rolledThrough ? latest : state.rolledThrough;

  // ---- retention pruning ----
  let rawEventsPruned = 0;
  let rawPrunedBefore = state.rawPrunedBefore;
  let retentionClampedTo: string | undefined;

  if (opts.retentionDays != null && opts.retentionDays >= 0 && rolledThrough !== "") {
    const requested = shiftDay(today, -opts.retentionDays);
    // Never prune past the rolled-up frontier: everything from the day after
    // `rolledThrough` onwards exists only as raw events.
    const safeLimit = shiftDay(rolledThrough, 1);
    const cutoffDay = requested < safeLimit ? requested : safeLimit;
    if (cutoffDay !== requested) retentionClampedTo = cutoffDay;

    const cutoffIso = dayStartIso(cutoffDay);
    if (cutoffIso > rawPrunedBefore) {
      const res = await db.run("DELETE FROM events WHERE ts < ?", [cutoffIso]);
      rawEventsPruned = res.changes;
      rawPrunedBefore = cutoffIso;
    }
  }

  await db.run(
    "UPDATE rollup_state SET rolled_through = ?, raw_pruned_before = ?, updated_at = ? WHERE id = 1",
    [rolledThrough, rawPrunedBefore, now.toISOString()],
  );

  return {
    daysRolled,
    rowsWritten,
    rawEventsPruned,
    rolledThrough,
    rawPrunedBefore,
    ...(retentionClampedTo ? { retentionClampedTo } : {}),
  };
}

/** Start the periodic rollup job. Returns a stop function. */
export function startRollupLoop(
  db: SqlDriver,
  intervalMs: number,
  opts: RollupOptions = {},
): () => void {
  const timer = setInterval(() => {
    runRollup(db, opts).catch((err) => console.error("[tokenlens rollup] failed:", err));
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
