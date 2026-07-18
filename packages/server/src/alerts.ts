/**
 * Budget-breach alerting.
 *
 * `checkBudgetAlerts` evaluates every configured budget and fires an alert
 * when spend crosses a threshold:
 *   - warning:  projected spend >= 85% of the limit (configurable)
 *   - critical: actual spend  >= 100% of the limit
 *
 * Each (budget, severity, period) fires at most once — dedup is enforced by
 * a UNIQUE constraint on alert_history, so the check is safe to run on an
 * interval and concurrently. Fired alerts are delivered to every registered
 * webhook channel as a JSON POST; when the channel has a secret, the body is
 * signed with HMAC-SHA256 in the `x-tokenlens-signature` header
 * (`sha256=<hex>`), so receivers can authenticate the sender.
 */
import { createHmac } from "node:crypto";
import type { SqlDriver } from "./storage.js";
import { budgetStatus, type BudgetStatusRow, type Severity } from "./recommendations.js";
import { round6 } from "./pricing.js";

export interface AlertChannel {
  id: number;
  kind: "webhook";
  url: string;
  /** never exposed in API responses */
  secret: string | null;
  createdAt: string;
}

export interface BudgetAlertPayload {
  type: "budget.threshold";
  severity: Exclude<Severity, "info">;
  project: string;
  period: "daily" | "monthly";
  periodStart: string;
  spendUsd: number;
  limitUsd: number;
  projectedUsd: number;
  utilization: number;
  projectedUtilization: number;
  firedAt: string;
}

export interface FiredAlert {
  historyId: number;
  payload: BudgetAlertPayload;
  deliveredTo: number;
  channelCount: number;
}

export interface AlertOptions {
  /** projected-utilization threshold for warnings (default 0.85) */
  warnAt?: number;
  /** delivery timeout per channel in ms (default 5000) */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: Date;
  log?: (msg: string) => void;
}

export function signPayload(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export async function listChannels(db: SqlDriver): Promise<AlertChannel[]> {
  const rows = await db.all<{
    id: number;
    kind: "webhook";
    url: string;
    secret: string | null;
    created_at: string;
  }>("SELECT id, kind, url, secret, created_at FROM alert_channels ORDER BY id");
  return rows.map((r) => ({ id: r.id, kind: r.kind, url: r.url, secret: r.secret, createdAt: r.created_at }));
}

export async function addChannel(
  db: SqlDriver,
  url: string,
  secret?: string,
): Promise<number> {
  return db.insertReturningId(
    "INSERT INTO alert_channels (kind, url, secret, created_at) VALUES ('webhook', ?, ?, ?)",
    [url, secret ?? null, new Date().toISOString()],
  );
}

export async function removeChannel(db: SqlDriver, id: number): Promise<boolean> {
  const res = await db.run("DELETE FROM alert_channels WHERE id = ?", [id]);
  return res.changes > 0;
}

export interface AlertHistoryRow {
  id: number;
  budgetId: number;
  project: string;
  period: string;
  severity: string;
  periodStart: string;
  spendUsd: number;
  limitUsd: number;
  projectedUsd: number;
  delivered: boolean;
  createdAt: string;
}

export async function alertHistory(db: SqlDriver, limit = 50): Promise<AlertHistoryRow[]> {
  const rows = await db.all<{
    id: number;
    budget_id: number;
    project: string;
    period: string;
    severity: string;
    period_start: string;
    spend_usd: number;
    limit_usd: number;
    projected_usd: number;
    delivered: number;
    created_at: string;
  }>("SELECT * FROM alert_history ORDER BY created_at DESC, id DESC LIMIT ?", [limit]);
  return rows.map((r) => ({
    id: r.id,
    budgetId: r.budget_id,
    project: r.project,
    period: r.period,
    severity: r.severity,
    periodStart: r.period_start,
    spendUsd: r.spend_usd,
    limitUsd: r.limit_usd,
    projectedUsd: r.projected_usd,
    delivered: !!r.delivered,
    createdAt: r.created_at,
  }));
}

function severityFor(s: BudgetStatusRow, warnAt: number): Exclude<Severity, "info"> | null {
  if (s.utilization >= 1) return "critical";
  if (s.projectedUtilization >= warnAt) return "warning";
  return null;
}

async function deliver(
  channels: AlertChannel[],
  payload: BudgetAlertPayload,
  opts: Required<Pick<AlertOptions, "timeoutMs" | "fetchImpl" | "log">>,
): Promise<number> {
  const body = JSON.stringify(payload);
  let delivered = 0;
  await Promise.all(
    channels.map(async (ch) => {
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (ch.secret) headers["x-tokenlens-signature"] = signPayload(body, ch.secret);
        const res = await opts.fetchImpl(ch.url, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        if (res.ok) delivered++;
        else opts.log(`webhook ${ch.url} responded ${res.status}`);
      } catch (err) {
        opts.log(`webhook ${ch.url} failed: ${String(err)}`);
      }
    }),
  );
  return delivered;
}

/**
 * Evaluate budgets and fire any newly crossed thresholds. Returns the alerts
 * fired by this invocation (already-fired thresholds are skipped).
 */
export async function checkBudgetAlerts(db: SqlDriver, opts: AlertOptions = {}): Promise<FiredAlert[]> {
  const warnAt = opts.warnAt ?? 0.85;
  const now = opts.now ?? new Date();
  const timeoutMs = opts.timeoutMs ?? 5000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((msg) => console.error(`[tokenlens alerts] ${msg}`));

  const statuses = await budgetStatus(db, now);
  const fired: FiredAlert[] = [];
  let channels: AlertChannel[] | null = null;

  for (const s of statuses) {
    const severity = severityFor(s, warnAt);
    if (!severity) continue;

    // UNIQUE(budget_id, severity, period_start) makes this a once-per-period gate.
    const res = await db.run(
      `INSERT INTO alert_history
         (budget_id, project, period, severity, period_start, spend_usd, limit_usd, projected_usd, delivered, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (budget_id, severity, period_start) DO NOTHING`,
      [
        s.id,
        s.project,
        s.period,
        severity,
        s.periodStart,
        s.spendUsd,
        s.limitUsd,
        s.projectedUsd,
        now.toISOString(),
      ],
    );
    if (res.changes === 0) continue; // already fired this period

    const payload: BudgetAlertPayload = {
      type: "budget.threshold",
      severity,
      project: s.project,
      period: s.period,
      periodStart: s.periodStart,
      spendUsd: s.spendUsd,
      limitUsd: s.limitUsd,
      projectedUsd: s.projectedUsd,
      utilization: round6(s.utilization),
      projectedUtilization: round6(s.projectedUtilization),
      firedAt: now.toISOString(),
    };

    channels ??= await listChannels(db);
    const deliveredTo = channels.length
      ? await deliver(channels, payload, { timeoutMs, fetchImpl, log })
      : 0;
    if (deliveredTo > 0) {
      await db.run(
        "UPDATE alert_history SET delivered = 1 WHERE budget_id = ? AND severity = ? AND period_start = ?",
        [s.id, severity, s.periodStart],
      );
    }

    const historyRow = await db.get<{ id: number }>(
      "SELECT id FROM alert_history WHERE budget_id = ? AND severity = ? AND period_start = ?",
      [s.id, severity, s.periodStart],
    );
    fired.push({
      historyId: historyRow?.id ?? -1,
      payload,
      deliveredTo,
      channelCount: channels.length,
    });
  }
  return fired;
}

/** Start the periodic evaluator. Returns a stop function. */
export function startAlertLoop(db: SqlDriver, intervalMs: number, opts: AlertOptions = {}): () => void {
  const timer = setInterval(() => {
    checkBudgetAlerts(db, opts).catch((err) =>
      console.error("[tokenlens alerts] check failed:", err),
    );
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
