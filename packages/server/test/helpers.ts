import { insertEvent, type UsageEventInput } from "../src/db.js";
import { openStorage, type SqlDriver } from "../src/storage.js";
import { PricingCatalog } from "../src/pricing.js";

export function memDb(): Promise<SqlDriver> {
  return openStorage(":memory:");
}

/**
 * A Postgres URL when the environment provides one. Suites that need a real
 * PostgreSQL server skip themselves when this is unset.
 */
export const PG_URL = process.env.TEST_PG_URL;

/** Truncate every table so a suite can reuse one Postgres database. */
export async function resetPg(db: SqlDriver): Promise<void> {
  await db.exec(
    "TRUNCATE events, events_daily, budgets, pricing_overrides, alert_channels, alert_history RESTART IDENTITY",
  );
  await db.run("UPDATE rollup_state SET rolled_through = '', raw_pruned_before = '', updated_at = ''");
}

export async function seedEvent(
  db: SqlDriver,
  pricing: PricingCatalog,
  e: Partial<UsageEventInput> & { model: string },
): Promise<number | null> {
  const full: UsageEventInput = {
    project: "test-project",
    provider: "anthropic",
    operation: "chat",
    promptTokens: 1000,
    completionTokens: 200,
    ...e,
  };
  const costUsd =
    full.costUsd ??
    pricing.cost(full.model, {
      promptTokens: full.promptTokens,
      completionTokens: full.completionTokens,
      cacheReadTokens: full.cacheReadTokens,
      cacheWriteTokens: full.cacheWriteTokens,
    });
  return insertEvent(db, { ...full, costUsd });
}

export function isoDaysAgo(days: number, base: Date = new Date()): string {
  return new Date(base.getTime() - days * 86_400_000).toISOString();
}

/** Seed `count` events spread one per day ending `endDaysAgo` days back. */
export async function seedDailySeries(
  db: SqlDriver,
  pricing: PricingCatalog,
  costs: number[],
  opts: { base: Date; project?: string; model?: string; startDaysAgo?: number },
): Promise<void> {
  const start = opts.startDaysAgo ?? costs.length;
  for (let i = 0; i < costs.length; i++) {
    await seedEvent(db, pricing, {
      model: opts.model ?? "claude-sonnet-5",
      project: opts.project ?? "test-project",
      ts: isoDaysAgo(start - i, opts.base),
      costUsd: costs[i],
      promptTokens: 100,
      completionTokens: 10,
    });
  }
}
