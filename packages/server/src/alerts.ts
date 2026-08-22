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
 * interval and concurrently. Fired alerts are routed to matching webhook
 * channels as a JSON POST; when the channel has a secret, the body is signed
 * with HMAC-SHA256 in the `x-tokenlens-signature` header (`sha256=<hex>`),
 * so receivers can authenticate the sender.
 *
 * Delivery retries on transport faults and 5xx/429 responses with
 * exponential backoff. A 4xx is a permanent rejection (bad URL, revoked
 * token) and is not retried — hammering it would just burn the window.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SqlDriver } from "./storage.js";
import { budgetStatus, type BudgetStatusRow, type Severity } from "./recommendations.js";
import { round6 } from "./pricing.js";
import { metrics } from "./metrics.js";

export type AlertSeverity = Exclude<Severity, "info">;
export type ChannelFormat = "json" | "slack";

export interface AlertChannel {
  id: number;
  kind: "webhook";
  url: string;
  /** never exposed in API responses */
  secret: string | null;
  /** deliver only alerts at this severity or above */
  minSeverity: AlertSeverity;
  /** deliver only alerts for this project ('' = all projects) */
  projectFilter: string;
  format: ChannelFormat;
  createdAt: string;
}

export interface BudgetAlertPayload {
  type: "budget.threshold";
  severity: AlertSeverity;
  project: string;
  period: "daily" | "monthly";
  periodStart: string;
  spendUsd: number;
  limitUsd: number;
  projectedUsd: number;
  utilization: number;
  projectedUtilization: number;
  /** burn-rate runway, when the budget is forecast to run out this period */
  burnRateUsdPerDay: number;
  exhaustionDate: string | null;
  firedAt: string;
}

export interface FiredAlert {
  historyId: number;
  payload: BudgetAlertPayload;
  deliveredTo: number;
  channelCount: number;
  attempts: number;
  lastError: string;
}

export interface AlertOptions {
  /** projected-utilization threshold for warnings (default 0.85) */
  warnAt?: number;
  /** delivery timeout per attempt in ms (default 5000) */
  timeoutMs?: number;
  /** delivery attempts per channel, including the first (default 3) */
  maxAttempts?: number;
  /** base backoff in ms, doubled per attempt (default 250) */
  backoffMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: Date;
  log?: (msg: string) => void;
}

export function signPayload(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * Constant-time signature check, for receivers implemented against this
 * server. Comparing with `===` leaks the position of the first wrong byte.
 */
export function verifySignature(body: string, secret: string, signature: string): boolean {
  const expected = Buffer.from(signPayload(body, secret));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { warning: 1, critical: 2 };

interface ChannelRow {
  id: number;
  kind: "webhook";
  url: string;
  secret: string | null;
  min_severity: string;
  project_filter: string;
  format: string;
  created_at: string;
}

function toChannel(r: ChannelRow): AlertChannel {
  return {
    id: r.id,
    kind: r.kind,
    url: r.url,
    secret: r.secret,
    minSeverity: r.min_severity === "critical" ? "critical" : "warning",
    projectFilter: r.project_filter ?? "",
    format: r.format === "slack" ? "slack" : "json",
    createdAt: r.created_at,
  };
}

export async function listChannels(db: SqlDriver): Promise<AlertChannel[]> {
  const rows = await db.all<ChannelRow>(
    `SELECT id, kind, url, secret, min_severity, project_filter, format, created_at
     FROM alert_channels ORDER BY id`,
  );
  return rows.map(toChannel);
}

export interface NewChannel {
  url: string;
  secret?: string;
  minSeverity?: AlertSeverity;
  projectFilter?: string;
  format?: ChannelFormat;
}

export async function addChannel(db: SqlDriver, channel: NewChannel): Promise<number> {
  return db.insertReturningId(
    `INSERT INTO alert_channels (kind, url, secret, min_severity, project_filter, format, created_at)
     VALUES ('webhook', ?, ?, ?, ?, ?, ?)`,
    [
      channel.url,
      channel.secret ?? null,
      channel.minSeverity ?? "warning",
      channel.projectFilter ?? "",
      channel.format ?? "json",
      new Date().toISOString(),
    ],
  );
}

export async function removeChannel(db: SqlDriver, id: number): Promise<boolean> {
  const res = await db.run("DELETE FROM alert_channels WHERE id = ?", [id]);
  return res.changes > 0;
}

/** Channels that should receive this alert, per their routing rules. */
export function routeChannels(channels: AlertChannel[], payload: BudgetAlertPayload): AlertChannel[] {
  return channels.filter(
    (c) =>
      SEVERITY_RANK[payload.severity] >= SEVERITY_RANK[c.minSeverity] &&
      (c.projectFilter === "" || c.projectFilter === payload.project),
  );
}

/** Render the payload for a channel's wire format. */
export function renderBody(payload: BudgetAlertPayload, format: ChannelFormat): string {
  if (format !== "slack") return JSON.stringify(payload);
  const icon = payload.severity === "critical" ? ":rotating_light:" : ":warning:";
  const pct = Math.round(payload.utilization * 100);
  const runway = payload.exhaustionDate
    ? ` Budget runs out ${payload.exhaustionDate.slice(0, 10)} at $${payload.burnRateUsdPerDay.toFixed(2)}/day.`
    : "";
  return JSON.stringify({
    text:
      `${icon} *${payload.project}* is at ${pct}% of its ${payload.period} budget ` +
      `($${payload.spendUsd.toFixed(2)} of $${payload.limitUsd.toFixed(2)}), ` +
      `projected $${payload.projectedUsd.toFixed(2)} by period end.${runway}`,
  });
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
  attempts: number;
  lastError: string;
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
    attempts: number;
    last_error: string;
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
    attempts: r.attempts ?? 0,
    lastError: r.last_error ?? "",
    createdAt: r.created_at,
  }));
}

function severityFor(s: BudgetStatusRow, warnAt: number): AlertSeverity | null {
  if (s.utilization >= 1) return "critical";
  if (s.projectedUtilization >= warnAt) return "warning";
  return null;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface DeliveryOpts {
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
}

interface DeliveryResult {
  delivered: number;
  attempts: number;
  lastError: string;
}

/** True for faults where retrying can plausibly succeed. */
function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

async function deliverOne(
  channel: AlertChannel,
  payload: BudgetAlertPayload,
  opts: DeliveryOpts,
): Promise<{ ok: boolean; attempts: number; error: string }> {
  const body = renderBody(payload, channel.format);
  let error = "";
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (channel.secret) headers["x-tokenlens-signature"] = signPayload(body, channel.secret);
      const res = await opts.fetchImpl(channel.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      if (res.ok) {
        metrics.webhookDeliveries.inc();
        return { ok: true, attempts: attempt, error: "" };
      }
      error = `HTTP ${res.status}`;
      if (!isRetryable(res.status)) {
        opts.log(`webhook ${channel.url} rejected permanently (${error}); not retrying`);
        break;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (attempt < opts.maxAttempts) {
      await opts.sleep(opts.backoffMs * 2 ** (attempt - 1));
    }
  }
  metrics.webhookFailures.inc();
  opts.log(`webhook ${channel.url} failed after retries: ${error}`);
  return { ok: false, attempts: opts.maxAttempts, error };
}

async function deliver(
  channels: AlertChannel[],
  payload: BudgetAlertPayload,
  opts: DeliveryOpts,
): Promise<DeliveryResult> {
  const results = await Promise.all(channels.map((c) => deliverOne(c, payload, opts)));
  return {
    delivered: results.filter((r) => r.ok).length,
    attempts: results.reduce((sum, r) => sum + r.attempts, 0),
    lastError: results.find((r) => !r.ok)?.error ?? "",
  };
}

/**
 * Evaluate budgets and fire any newly crossed thresholds. Returns the alerts
 * fired by this invocation (already-fired thresholds are skipped).
 */
export async function checkBudgetAlerts(db: SqlDriver, opts: AlertOptions = {}): Promise<FiredAlert[]> {
  const warnAt = opts.warnAt ?? 0.85;
  const now = opts.now ?? new Date();
  const delivery: DeliveryOpts = {
    timeoutMs: opts.timeoutMs ?? 5000,
    maxAttempts: Math.max(opts.maxAttempts ?? 3, 1),
    backoffMs: opts.backoffMs ?? 250,
    fetchImpl: opts.fetchImpl ?? fetch,
    sleep: opts.sleep ?? defaultSleep,
    log: opts.log ?? ((msg) => console.error(`[tokenlens alerts] ${msg}`)),
  };

  const statuses = await budgetStatus(db, now);
  const fired: FiredAlert[] = [];
  let channels: AlertChannel[] | null = null;

  for (const s of statuses) {
    const severity = severityFor(s, warnAt);
    if (!severity) continue;

    // UNIQUE(budget_id, severity, period_start) makes this a once-per-period
    // gate that survives restarts and concurrent evaluators.
    const inserted = await db.insertReturningIdOrNull(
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
    if (inserted == null) continue; // already fired this period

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
      burnRateUsdPerDay: s.forecast.burnRateUsdPerDay,
      exhaustionDate: s.forecast.exhaustsThisPeriod ? s.forecast.exhaustionDate : null,
      firedAt: now.toISOString(),
    };
    metrics.alertsFired.inc(1, { severity });

    channels ??= await listChannels(db);
    const targets = routeChannels(channels, payload);
    const result = targets.length
      ? await deliver(targets, payload, delivery)
      : { delivered: 0, attempts: 0, lastError: "" };

    await db.run(
      "UPDATE alert_history SET delivered = ?, attempts = ?, last_error = ? WHERE id = ?",
      [result.delivered > 0 ? 1 : 0, result.attempts, result.lastError, inserted],
    );

    fired.push({
      historyId: inserted,
      payload,
      deliveredTo: result.delivered,
      channelCount: targets.length,
      attempts: result.attempts,
      lastError: result.lastError,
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
