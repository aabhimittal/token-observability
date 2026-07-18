import { insertEvent, type UsageEventInput } from "../src/db.js";
import { openStorage, type SqlDriver } from "../src/storage.js";
import { PricingCatalog } from "../src/pricing.js";

export function memDb(): Promise<SqlDriver> {
  return openStorage(":memory:");
}

export async function seedEvent(
  db: SqlDriver,
  pricing: PricingCatalog,
  e: Partial<UsageEventInput> & { model: string },
): Promise<number> {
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
