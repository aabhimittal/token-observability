/**
 * Prometheus exposition for TokenLens itself — so the thing watching your
 * LLM spend is not the one blind spot in your monitoring.
 *
 * Process counters live in memory and reset on restart (Prometheus handles
 * counter resets natively). Gauges sourced from the database are cached for
 * a few seconds so a tight scrape interval, or several replicas scraped at
 * once, cannot turn monitoring into load.
 */
import { breakdown, summary } from "./analytics.js";
import { budgetStatus } from "./recommendations.js";
import type { SqlDriver } from "./storage.js";

type Labels = Record<string, string>;

/** Escape a label value per the Prometheus text exposition format. */
export function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function renderLabels(labels: Labels): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}`;
}

/** A counter, optionally broken out by label set. */
export class Counter {
  private values = new Map<string, { labels: Labels; value: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(by = 1, labels: Labels = {}): void {
    const key = renderLabels(labels);
    const entry = this.values.get(key);
    if (entry) entry.value += by;
    else this.values.set(key, { labels, value: by });
  }

  get(labels: Labels = {}): number {
    return this.values.get(renderLabels(labels))?.value ?? 0;
  }

  reset(): void {
    this.values.clear();
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${renderLabels(labels)} ${value}`);
    }
    return lines;
  }
}

/** Process-lifetime counters, incremented from the request and alert paths. */
export const metrics = {
  eventsIngested: new Counter("tokenlens_events_ingested_total", "Usage events accepted"),
  eventsDuplicate: new Counter(
    "tokenlens_events_duplicate_total",
    "Usage events rejected as duplicates by idempotency key",
  ),
  eventsRejected: new Counter(
    "tokenlens_events_rejected_total",
    "Usage event payloads rejected as invalid",
  ),
  alertsFired: new Counter("tokenlens_alerts_fired_total", "Budget alerts fired, by severity"),
  webhookDeliveries: new Counter(
    "tokenlens_webhook_deliveries_total",
    "Successful alert webhook deliveries",
  ),
  webhookFailures: new Counter(
    "tokenlens_webhook_failures_total",
    "Alert webhook deliveries that failed after all retries",
  ),
  reset(): void {
    for (const value of Object.values(metrics)) {
      if (value instanceof Counter) value.reset();
    }
  },
};

function gauge(name: string, help: string, samples: Array<{ labels?: Labels; value: number }>): string[] {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
  for (const s of samples) lines.push(`${name}${renderLabels(s.labels ?? {})} ${s.value}`);
  return lines;
}

interface CacheEntry {
  at: number;
  body: string;
}
let cache: CacheEntry | null = null;

export function resetMetricsCache(): void {
  cache = null;
}

export interface MetricsOptions {
  /** how long a rendered scrape stays fresh, in ms (default 5000) */
  cacheMs?: number;
  now?: Date;
  /** cap on per-model series, so a runaway model name can't blow up a scrape */
  maxModelSeries?: number;
}

/** Render the full exposition body. */
export async function renderMetrics(db: SqlDriver, opts: MetricsOptions = {}): Promise<string> {
  const cacheMs = opts.cacheMs ?? 5000;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  if (cache && nowMs - cache.at < cacheMs) return cache.body;

  const lines: string[] = [];
  for (const value of Object.values(metrics)) {
    if (value instanceof Counter) lines.push(...value.render());
  }

  const windowStart = new Date(nowMs - 30 * 86_400_000).toISOString();
  const filters = { from: windowStart, to: now.toISOString() };
  const [totals, byModel, budgets] = await Promise.all([
    summary(db, filters),
    breakdown(db, filters, "model"),
    budgetStatus(db, now),
  ]);

  lines.push(
    ...gauge("tokenlens_spend_usd_30d", "Total spend over the last 30 days", [
      { value: totals.current.costUsd },
    ]),
    ...gauge("tokenlens_tokens_30d", "Total tokens over the last 30 days", [
      { value: totals.current.totalTokens },
    ]),
    ...gauge("tokenlens_events_30d", "Usage events recorded over the last 30 days", [
      { value: totals.current.events },
    ]),
    ...gauge("tokenlens_cache_hit_ratio_30d", "Share of input tokens served from cache", [
      { value: totals.current.cacheHitRate },
    ]),
  );

  const models = byModel.slice(0, opts.maxModelSeries ?? 50);
  if (models.length) {
    lines.push(
      ...gauge(
        "tokenlens_model_spend_usd_30d",
        "Spend over the last 30 days, by model",
        models.map((m) => ({ labels: { model: m.key }, value: m.costUsd })),
      ),
      ...gauge(
        "tokenlens_model_tokens_30d",
        "Tokens over the last 30 days, by model",
        models.map((m) => ({ labels: { model: m.key }, value: m.totalTokens })),
      ),
    );
  }

  if (budgets.length) {
    const labelsFor = (b: (typeof budgets)[number]) => ({ project: b.project, period: b.period });
    lines.push(
      ...gauge(
        "tokenlens_budget_utilization",
        "Budget spend divided by limit (1 = fully spent)",
        budgets.map((b) => ({ labels: labelsFor(b), value: b.utilization })),
      ),
      ...gauge(
        "tokenlens_budget_projected_utilization",
        "Projected end-of-period budget utilization",
        budgets.map((b) => ({ labels: labelsFor(b), value: b.projectedUtilization })),
      ),
      ...gauge(
        "tokenlens_budget_burn_rate_usd_per_day",
        "Exponentially weighted daily burn rate",
        budgets.map((b) => ({ labels: labelsFor(b), value: b.forecast.burnRateUsdPerDay })),
      ),
      ...gauge(
        "tokenlens_budget_days_to_exhaustion",
        "Days until the budget is exhausted at the current burn rate (-1 = not projected to exhaust)",
        budgets.map((b) => ({
          labels: labelsFor(b),
          // Prometheus samples must be numeric, so "never" becomes a sentinel.
          value: b.forecast.daysToExhaustion ?? -1,
        })),
      ),
    );
  }

  const body = `${lines.join("\n")}\n`;
  cache = { at: nowMs, body };
  return body;
}
