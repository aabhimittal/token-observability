import type { Db } from "./db.js";
import type { Filters } from "./analytics.js";
import { PricingCatalog, round6 } from "./pricing.js";

export type Severity = "info" | "warning" | "critical";

export interface Recommendation {
  id: string;
  type:
    | "cache-opportunity"
    | "model-rightsizing"
    | "prompt-bloat"
    | "budget-risk"
    | "latency-outlier";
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
function cacheOpportunities(db: Db, pricing: PricingCatalog, w: WindowOpts): Recommendation[] {
  const { sql, params } = scopeSql(w);
  const rows = db
    .prepare(
      `SELECT prompt_hash, model, project, COUNT(*) AS hits,
              AVG(prompt_tokens) AS avg_prompt_tokens,
              SUM(cache_read_tokens) AS cache_read_tokens
       FROM events
       WHERE ${sql} AND prompt_hash != ''
       GROUP BY prompt_hash, model, project
       HAVING hits >= 3 AND cache_read_tokens = 0 AND avg_prompt_tokens >= 1024
       ORDER BY hits * avg_prompt_tokens DESC
       LIMIT 25`,
    )
    .all(...params) as unknown as Array<{
    prompt_hash: string;
    model: string;
    project: string;
    hits: number;
    avg_prompt_tokens: number;
  }>;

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
function modelRightsizing(db: Db, pricing: PricingCatalog, w: WindowOpts): Recommendation[] {
  const { sql, params } = scopeSql(w);
  const rows = db
    .prepare(
      `SELECT model, COUNT(*) AS events, SUM(cost_usd) AS cost,
              AVG(completion_tokens) AS avg_completion, AVG(prompt_tokens) AS avg_prompt,
              SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens
       FROM events WHERE ${sql}
       GROUP BY model`,
    )
    .all(...params) as unknown as Array<{
    model: string;
    events: number;
    cost: number;
    avg_completion: number;
    avg_prompt: number;
    prompt_tokens: number;
    completion_tokens: number;
  }>;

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
function promptBloat(db: Db, pricing: PricingCatalog, w: WindowOpts): Recommendation[] {
  const { sql, params } = scopeSql(w);
  const rows = db
    .prepare(
      `SELECT project, operation, model, COUNT(*) AS events,
              AVG(prompt_tokens) AS avg_prompt, AVG(completion_tokens) AS avg_completion,
              SUM(prompt_tokens) AS prompt_tokens
       FROM events WHERE ${sql}
       GROUP BY project, operation, model
       HAVING events >= 20 AND avg_prompt >= 4000 AND avg_prompt >= 10 * MAX(avg_completion, 1)
       ORDER BY prompt_tokens DESC
       LIMIT 10`,
    )
    .all(...params) as unknown as Array<{
    project: string;
    operation: string;
    model: string;
    events: number;
    avg_prompt: number;
    avg_completion: number;
    prompt_tokens: number;
  }>;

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

/** Projected spend vs configured budgets. */
export function budgetStatus(db: Db, now: Date = new Date()) {
  const budgets = db
    .prepare("SELECT id, project, period, limit_usd, created_at FROM budgets ORDER BY project")
    .all() as unknown as Array<{
    id: number;
    project: string;
    period: "daily" | "monthly";
    limit_usd: number;
    created_at: string;
  }>;

  return budgets.map((b) => {
    let periodStart: Date;
    let periodLengthMs: number;
    if (b.period === "daily") {
      periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      periodLengthMs = 86_400_000;
    } else {
      periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      periodLengthMs = periodEnd.getTime() - periodStart.getTime();
    }
    const row = db
      .prepare("SELECT SUM(cost_usd) AS cost FROM events WHERE project = ? AND ts >= ? AND ts < ?")
      .get(b.project, periodStart.toISOString(), now.toISOString()) as unknown as { cost: number | null };
    const spend = row.cost ?? 0;
    const elapsed = Math.max(now.getTime() - periodStart.getTime(), 1);
    const projected = round6((spend / elapsed) * periodLengthMs);
    return {
      id: b.id,
      project: b.project,
      period: b.period,
      limitUsd: b.limit_usd,
      spendUsd: round6(spend),
      projectedUsd: projected,
      utilization: round6(spend / b.limit_usd),
      projectedUtilization: round6(projected / b.limit_usd),
    };
  });
}

function budgetRisks(db: Db, w: WindowOpts, now: Date): Recommendation[] {
  return budgetStatus(db, now)
    .filter((s) => (w.project ? s.project === w.project : true))
    .filter((s) => s.utilization >= 1 || s.projectedUtilization >= 0.85)
    .map((s) => {
      const over = s.utilization >= 1;
      return {
        id: `budget-${s.id}`,
        type: "budget-risk" as const,
        severity: (over ? "critical" : "warning") as Severity,
        title: over
          ? `${s.project} has exceeded its ${s.period} budget`
          : `${s.project} is projected to reach ${Math.round(s.projectedUtilization * 100)}% of its ${s.period} budget`,
        description:
          `Spend so far: $${s.spendUsd.toFixed(2)} of $${s.limitUsd.toFixed(2)} ` +
          `(projected $${s.projectedUsd.toFixed(2)} by period end).`,
        data: { ...s },
      };
    });
}

/** Models whose p95 latency is far above their own median. */
function latencyOutliers(db: Db, w: WindowOpts): Recommendation[] {
  const { sql, params } = scopeSql(w);
  const rows = db
    .prepare(
      `SELECT model, latency_ms FROM events
       WHERE ${sql} AND latency_ms IS NOT NULL
       ORDER BY model, latency_ms`,
    )
    .all(...params) as unknown as Array<{ model: string; latency_ms: number }>;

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

export function recommendations(
  db: Db,
  pricing: PricingCatalog,
  f: Filters = {},
  now: Date = new Date(),
): Recommendation[] {
  const w: WindowOpts = {
    from: f.from ?? new Date(now.getTime() - 30 * 86_400_000).toISOString(),
    to: f.to ?? now.toISOString(),
    project: f.project,
  };
  const recs = [
    ...budgetRisks(db, w, now),
    ...cacheOpportunities(db, pricing, w),
    ...modelRightsizing(db, pricing, w),
    ...promptBloat(db, pricing, w),
    ...latencyOutliers(db, w),
  ];
  return recs.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (b.estimatedMonthlySavingsUsd ?? 0) - (a.estimatedMonthlySavingsUsd ?? 0),
  );
}
