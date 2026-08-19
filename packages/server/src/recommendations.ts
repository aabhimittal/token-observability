import { greatest2, type SqlDriver } from "./storage.js";
import { dailyCostByKey, type Filters } from "./analytics.js";
import { detectAnomalies, type AnomalyOptions } from "./anomalies.js";
import { ewmaBurnRate, forecastBudget, type Forecast } from "./forecast.js";
import { PricingCatalog, round6 } from "./pricing.js";

export type Severity = "info" | "warning" | "critical";

export interface Recommendation {
  id: string;
  type:
    | "cache-opportunity"
    | "model-rightsizing"
    | "prompt-bloat"
    | "budget-risk"
    | "latency-outlier"
    | "cost-anomaly";
  severity: Severity;
  title: string;
  description: string;
  estimatedMonthlySavingsUsd?: number;
  data: Record<string, unknown>;
}

/** Cheaper same-provider substitute considered for right-sizing suggestions. */
const CHEAPER_TIER: Record<string, string> = {
  "claude-fable-5": "claude-opus-4-8",
  "claude-opus-4-8": "claude-sonnet-5",
  "claude-opus-4-7": "claude-sonnet-5",
  "claude-opus-4-6": "claude-sonnet-5",
  "claude-sonnet-5": "claude-haiku-4-5",
  "claude-sonnet-4-6": "claude-haiku-4-5",
};

interface WindowOpts {
  from: string;
  to: string;
  project?: string;
}

function windowDays(w: WindowOpts): number {
  return Math.max((new Date(w.to).getTime() - new Date(w.from).getTime()) / 86_400_000, 1 / 24);
}

function scopeSql(w: WindowOpts): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = [w.from, w.to];
  let sql = "ts >= ? AND ts < ?";
  if (w.project) {
    sql += " AND project = ?";
    params.push(w.project);
  }
  return { sql, params };
}

/** Repeated identical prompts that are not being served from cache. */
async function cacheOpportunities(
  db: SqlDriver,
  pricing: PricingCatalog,
  w: WindowOpts,
): Promise<Recommendation[]> {
  const { sql, params } = scopeSql(w);
  const rows = await db.all<{
    prompt_hash: string;
    model: string;
    project: string;
    hits: number;
    avg_prompt_tokens: number;
  }>(
    `SELECT prompt_hash, model, project, COUNT(*) AS hits,
            AVG(prompt_tokens) AS avg_prompt_tokens
     FROM events
     WHERE ${sql} AND prompt_hash != ''
     GROUP BY prompt_hash, model, project
     HAVING COUNT(*) >= 3 AND SUM(cache_read_tokens) = 0 AND AVG(prompt_tokens) >= 1024
     ORDER BY COUNT(*) * AVG(prompt_tokens) DESC
     LIMIT 25`,
    params,
  );

  if (rows.length === 0) return [];

  const days = windowDays(w);
  let windowSavings = 0;
  for (const r of rows) {
    const p = pricing.get(r.model);
    const perCallInput = (r.avg_prompt_tokens / 1e6) * p.inputPerMTok;
    // Repeat calls could pay ~0.1x for the cached prefix instead of full price.
    windowSavings += (r.hits - 1) * perCallInput * 0.9;
  }
  const monthly = round6((windowSavings / days) * 30);
  const totalHits = rows.reduce((a, r) => a + r.hits, 0);

  return [
    {
      id: "cache-opportunity",
      type: "cache-opportunity",
      severity: monthly > 50 ? "warning" : "info",
      title: `${rows.length} repeated prompt${rows.length > 1 ? "s" : ""} never served from cache`,
      description:
        `${totalHits} calls in this window reused an identical prompt (>=1K tokens) with zero cache reads. ` +
        `Enabling prompt caching on these call sites would serve repeat prefixes at ~10% of the input price.`,
      estimatedMonthlySavingsUsd: monthly,
      data: {
        prompts: rows.map((r) => ({
          promptHash: r.prompt_hash,
          model: r.model,
          project: r.project,
          hits: r.hits,
          avgPromptTokens: Math.round(r.avg_prompt_tokens),
        })),
      },
    },
  ];
}

/** Premium models doing short-completion work a cheaper tier could handle. */
async function modelRightsizing(
  db: SqlDriver,
  pricing: PricingCatalog,
  w: WindowOpts,
): Promise<Recommendation[]> {
  const { sql, params } = scopeSql(w);
  const rows = await db.all<{
    model: string;
    events: number;
    cost: number;
    avg_completion: number;
    avg_prompt: number;
    prompt_tokens: number;
    completion_tokens: number;
  }>(
    `SELECT model, COUNT(*) AS events, SUM(cost_usd) AS cost,
            AVG(completion_tokens) AS avg_completion, AVG(prompt_tokens) AS avg_prompt,
            SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens
     FROM events WHERE ${sql}
     GROUP BY model`,
    params,
  );

  const recs: Recommendation[] = [];
  const days = windowDays(w);
  for (const r of rows) {
    const cheaper = CHEAPER_TIER[r.model];
    // Heuristic: lots of calls with short completions on a premium model.
    if (!cheaper || r.events < 50 || r.avg_completion > 200) continue;
    const cheaperCost =
      (r.prompt_tokens / 1e6) * pricing.get(cheaper).inputPerMTok +
      (r.completion_tokens / 1e6) * pricing.get(cheaper).outputPerMTok;
    const savings = r.cost - cheaperCost;
    if (savings <= 0) continue;
    const monthly = round6((savings / days) * 30);
    recs.push({
      id: `rightsizing-${r.model}`,
      type: "model-rightsizing",
      severity: monthly > 100 ? "warning" : "info",
      title: `${r.model} is doing short-completion work (avg ${Math.round(r.avg_completion)} output tokens)`,
      description:
        `${r.events} calls to ${r.model} in this window averaged ${Math.round(r.avg_completion)} completion tokens — ` +
        `a pattern (classification, extraction, short answers) that ${cheaper} typically handles well. ` +
        `Evaluate quality on a sample before switching.`,
      estimatedMonthlySavingsUsd: monthly,
      data: {
        model: r.model,
        suggestedModel: cheaper,
        events: r.events,
        avgCompletionTokens: Math.round(r.avg_completion),
        windowCostUsd: round6(r.cost),
        cheaperWindowCostUsd: round6(cheaperCost),
      },
    });
  }
  return recs.sort((a, b) => (b.estimatedMonthlySavingsUsd ?? 0) - (a.estimatedMonthlySavingsUsd ?? 0));
}

/** Operations whose prompts dwarf their completions. */
async function promptBloat(
  db: SqlDriver,
  pricing: PricingCatalog,
  w: WindowOpts,
): Promise<Recommendation[]> {
  const { sql, params } = scopeSql(w);
  const rows = await db.all<{
    project: string;
    operation: string;
    model: string;
    events: number;
    avg_prompt: number;
    avg_completion: number;
    prompt_tokens: number;
  }>(
    `SELECT project, operation, model, COUNT(*) AS events,
            AVG(prompt_tokens) AS avg_prompt, AVG(completion_tokens) AS avg_completion,
            SUM(prompt_tokens) AS prompt_tokens
     FROM events WHERE ${sql}
     GROUP BY project, operation, model
     HAVING COUNT(*) >= 20 AND AVG(prompt_tokens) >= 4000
        AND AVG(prompt_tokens) >= 10 * ${greatest2(db.dialect, "AVG(completion_tokens)", "1")}
     ORDER BY SUM(prompt_tokens) DESC
     LIMIT 10`,
    params,
  );

  const days = windowDays(w);
  return rows.map((r) => {
    // Assume context trimming / retrieval tuning can drop ~30% of prompt tokens.
    const monthly = round6(
      (((r.prompt_tokens * 0.3) / 1e6) * pricing.get(r.model).inputPerMTok * 30) / days,
    );
    const op = r.operation || "(none)";
    return {
      id: `prompt-bloat-${r.project}-${op}-${r.model}`,
      type: "prompt-bloat" as const,
      severity: (monthly > 100 ? "warning" : "info") as Severity,
      title: `Oversized prompts in ${r.project}/${op}`,
      description:
        `Prompts average ${Math.round(r.avg_prompt).toLocaleString()} tokens against ` +
        `${Math.round(r.avg_completion)} completion tokens (${r.events} calls on ${r.model}). ` +
        `Consider trimming retrieved context, deduplicating history, or summarizing older turns. ` +
        `Estimate assumes a 30% prompt-token reduction.`,
      estimatedMonthlySavingsUsd: monthly,
      data: {
        project: r.project,
        operation: r.operation,
        model: r.model,
        events: r.events,
        avgPromptTokens: Math.round(r.avg_prompt),
        avgCompletionTokens: Math.round(r.avg_completion),
      },
    };
  });
}

export interface BudgetStatusRow {
  id: number;
  project: string;
  period: "daily" | "monthly";
  limitUsd: number;
  spendUsd: number;
  projectedUsd: number;
  utilization: number;
  projectedUtilization: number;
  /** ISO start of the current budget period */
  periodStart: string;
  /** burn-rate projection: when this budget runs out at the current pace */
  forecast: Forecast;
}

/**
 * Below this much elapsed time, scaling spend to the full period produces
 * nonsense — $2 spent one minute past midnight is not a $86,000 month.
 */
const MIN_ELAPSED_MS = 3_600_000;

/** Projected spend vs configured budgets. */
export async function budgetStatus(db: SqlDriver, now: Date = new Date()): Promise<BudgetStatusRow[]> {
  const budgets = await db.all<{
    id: number;
    project: string;
    period: "daily" | "monthly";
    limit_usd: number;
    created_at: string;
  }>("SELECT id, project, period, limit_usd, created_at FROM budgets ORDER BY project");

  const out: BudgetStatusRow[] = [];
  const today = now.toISOString().slice(0, 10);
  for (const b of budgets) {
    let periodStart: Date;
    let periodEnd: Date;
    if (b.period === "daily") {
      periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      periodEnd = new Date(periodStart.getTime() + 86_400_000);
    } else {
      periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      // Day 1 of the next month handles 28/29/30/31-day months and the
      // December rollover without any month-length arithmetic.
      periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    }
    const periodLengthMs = periodEnd.getTime() - periodStart.getTime();

    // Rollup-aware, and gives the daily series the burn rate needs.
    const daily = await dailyCostByKey(
      db,
      { project: b.project, from: periodStart.toISOString(), to: now.toISOString() },
      "project",
    );
    const spend = daily.reduce((sum, r) => sum + r.costUsd, 0);

    const elapsed = Math.max(now.getTime() - periodStart.getTime(), MIN_ELAPSED_MS);
    const projected = round6((spend / elapsed) * periodLengthMs);

    // Burn rate over complete days only; today is still filling up.
    const completeDays = daily.filter((r) => r.day < today).map((r) => r.costUsd);
    const burnRate =
      completeDays.length > 0
        ? ewmaBurnRate({ dailySpend: completeDays })
        : // Too early in the period for a daily series — fall back to the
          // rate implied by what has been spent so far.
          round6((spend / elapsed) * 86_400_000);

    out.push({
      id: b.id,
      project: b.project,
      period: b.period,
      limitUsd: b.limit_usd,
      spendUsd: round6(spend),
      projectedUsd: projected,
      utilization: round6(spend / b.limit_usd),
      projectedUtilization: round6(projected / b.limit_usd),
      periodStart: periodStart.toISOString(),
      forecast: forecastBudget({
        spendUsd: spend,
        limitUsd: b.limit_usd,
        burnRateUsdPerDay: burnRate,
        periodStart,
        periodEnd,
        now,
      }),
    });
  }
  return out;
}

async function budgetRisks(db: SqlDriver, w: WindowOpts, now: Date): Promise<Recommendation[]> {
  const status = await budgetStatus(db, now);
  return status
    .filter((s) => (w.project ? s.project === w.project : true))
    .filter((s) => s.utilization >= 1 || s.projectedUtilization >= 0.85)
    .map((s) => {
      const over = s.utilization >= 1;
      const f = s.forecast;
      const runway =
        !over && f.exhaustsThisPeriod && f.daysToExhaustion != null
          ? ` At the current burn rate of $${f.burnRateUsdPerDay.toFixed(2)}/day it runs out in ` +
            `${f.daysToExhaustion.toFixed(1)} day(s), on ${f.exhaustionDate!.slice(0, 10)}.`
          : "";
      return {
        id: `budget-${s.id}`,
        type: "budget-risk" as const,
        severity: (over ? "critical" : "warning") as Severity,
        title: over
          ? `${s.project} has exceeded its ${s.period} budget`
          : `${s.project} is projected to reach ${Math.round(s.projectedUtilization * 100)}% of its ${s.period} budget`,
        description:
          `Spend so far: $${s.spendUsd.toFixed(2)} of $${s.limitUsd.toFixed(2)} ` +
          `(projected $${s.projectedUsd.toFixed(2)} by period end).${runway}`,
        data: { ...s },
      };
    });
}

/** Spend days that deviate sharply from the project's own recent baseline. */
async function costAnomalies(
  db: SqlDriver,
  f: Filters,
  opts: AnomalyOptions,
): Promise<Recommendation[]> {
  const anomalies = await detectAnomalies(db, f, opts);
  return anomalies.slice(0, 5).map((a) => {
    const top = a.contributors[0];
    const driver = top
      ? ` Largest contributor: ${top.key || "(none)"} at $${top.costUsd.toFixed(2)} ` +
        `(${Math.round(top.share * 100)}% of the swing).`
      : "";
    const magnitude = a.ratio != null ? `${a.ratio.toFixed(1)}x the` : "far above the";
    return {
      id: `anomaly-${a.day}`,
      type: "cost-anomaly" as const,
      severity: a.severity as Severity,
      title:
        a.direction === "spike"
          ? `Cost spike on ${a.day} — $${a.costUsd.toFixed(2)}, ${magnitude} median day`
          : `Spend dropped sharply on ${a.day} — $${a.costUsd.toFixed(2)} vs a $${a.baselineUsd.toFixed(2)} median`,
      description:
        (a.direction === "spike"
          ? `Spend was $${a.deltaUsd.toFixed(2)} above the $${a.baselineUsd.toFixed(2)} median day.`
          : `Spend was $${Math.abs(a.deltaUsd).toFixed(2)} below the $${a.baselineUsd.toFixed(2)} median day, ` +
            `which usually means an outage or a paused workload rather than a saving.`) + driver,
      data: { ...a },
    };
  });
}

/** Models whose p95 latency is far above their own median. */
async function latencyOutliers(db: SqlDriver, w: WindowOpts): Promise<Recommendation[]> {
  const { sql, params } = scopeSql(w);
  const rows = await db.all<{ model: string; latency_ms: number }>(
    `SELECT model, latency_ms FROM events
     WHERE ${sql} AND latency_ms IS NOT NULL
     ORDER BY model, latency_ms`,
    params,
  );

  const byModel = new Map<string, number[]>();
  for (const r of rows) {
    const arr = byModel.get(r.model) ?? [];
    arr.push(r.latency_ms);
    byModel.set(r.model, arr);
  }

  const recs: Recommendation[] = [];
  for (const [model, latencies] of byModel) {
    if (latencies.length < 50) continue;
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    if (p95 >= 4 * p50 && p95 > 10_000) {
      recs.push({
        id: `latency-${model}`,
        type: "latency-outlier",
        severity: "info",
        title: `High tail latency on ${model} (p95 ${Math.round(p95 / 1000)}s vs p50 ${Math.round(p50 / 1000)}s)`,
        description:
          `A small share of ${model} calls take ${Math.round(p95 / p50)}x the median. ` +
          `Consider streaming responses, tightening max_tokens, or moving batch-shaped work to a batch API.`,
        data: { model, p50Ms: p50, p95Ms: p95, samples: latencies.length },
      });
    }
  }
  return recs;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

export async function recommendations(
  db: SqlDriver,
  pricing: PricingCatalog,
  f: Filters = {},
  now: Date = new Date(),
): Promise<Recommendation[]> {
  const w: WindowOpts = {
    from: f.from ?? new Date(now.getTime() - 30 * 86_400_000).toISOString(),
    to: f.to ?? now.toISOString(),
    project: f.project,
  };
  const recs = (
    await Promise.all([
      budgetRisks(db, w, now),
      cacheOpportunities(db, pricing, w),
      modelRightsizing(db, pricing, w),
      promptBloat(db, pricing, w),
      latencyOutliers(db, w),
      costAnomalies(db, { ...f, from: w.from, to: w.to }, { now }),
    ])
  ).flat();
  return recs.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (b.estimatedMonthlySavingsUsd ?? 0) - (a.estimatedMonthlySavingsUsd ?? 0),
  );
}
