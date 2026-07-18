import type { SqlDriver } from "./storage.js";

export interface ModelPricing {
  /** USD per 1M input (prompt) tokens */
  inputPerMTok: number;
  /** USD per 1M output (completion) tokens */
  outputPerMTok: number;
  /** USD per 1M cached-read input tokens (defaults to 0.1x input) */
  cacheReadPerMTok?: number;
  /** USD per 1M cache-write input tokens (defaults to 1.25x input) */
  cacheWritePerMTok?: number;
}

/**
 * Built-in pricing catalog (USD per 1M tokens). Anthropic prices as of
 * mid-2026. Other providers/models can be registered at runtime via
 * PUT /api/v1/pricing/:model, which persists to the pricing_overrides table.
 */
export const BUILTIN_PRICING: Record<string, ModelPricing> = {
  "claude-fable-5": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-opus-4-8": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-7": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-6": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-sonnet-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-sonnet-4-6": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5 },
};

/** Applied when a model has no builtin entry and no override. */
export const DEFAULT_PRICING: ModelPricing = { inputPerMTok: 3, outputPerMTok: 15 };

const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR = 1.25;

export class PricingCatalog {
  private overrides = new Map<string, ModelPricing>();

  constructor(private db?: SqlDriver) {}

  /** Load persisted overrides from the database. Call once at startup. */
  async load(): Promise<this> {
    if (!this.db) return this;
    const rows = await this.db.all<{
      model: string;
      input_per_mtok: number;
      output_per_mtok: number;
      cache_read_per_mtok: number | null;
      cache_write_per_mtok: number | null;
    }>(
      "SELECT model, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok FROM pricing_overrides",
    );
    for (const r of rows) {
      this.overrides.set(r.model, {
        inputPerMTok: r.input_per_mtok,
        outputPerMTok: r.output_per_mtok,
        cacheReadPerMTok: r.cache_read_per_mtok ?? undefined,
        cacheWritePerMTok: r.cache_write_per_mtok ?? undefined,
      });
    }
    return this;
  }

  get(model: string): ModelPricing {
    return this.overrides.get(model) ?? BUILTIN_PRICING[model] ?? DEFAULT_PRICING;
  }

  has(model: string): boolean {
    return this.overrides.has(model) || model in BUILTIN_PRICING;
  }

  async set(model: string, pricing: ModelPricing): Promise<void> {
    this.overrides.set(model, pricing);
    await this.db?.run(
      `INSERT INTO pricing_overrides (model, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (model) DO UPDATE SET
         input_per_mtok = EXCLUDED.input_per_mtok,
         output_per_mtok = EXCLUDED.output_per_mtok,
         cache_read_per_mtok = EXCLUDED.cache_read_per_mtok,
         cache_write_per_mtok = EXCLUDED.cache_write_per_mtok`,
      [
        model,
        pricing.inputPerMTok,
        pricing.outputPerMTok,
        pricing.cacheReadPerMTok ?? null,
        pricing.cacheWritePerMTok ?? null,
      ],
    );
  }

  list(): Record<string, ModelPricing> {
    return { ...BUILTIN_PRICING, ...Object.fromEntries(this.overrides) };
  }

  /**
   * Compute the USD cost of a single call. `promptTokens` are uncached input
   * tokens; cache reads/writes are billed at their own rates.
   */
  cost(
    model: string,
    usage: {
      promptTokens: number;
      completionTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    },
  ): number {
    const p = this.get(model);
    const cacheRead = p.cacheReadPerMTok ?? p.inputPerMTok * CACHE_READ_FACTOR;
    const cacheWrite = p.cacheWritePerMTok ?? p.inputPerMTok * CACHE_WRITE_FACTOR;
    const cost =
      (usage.promptTokens / 1e6) * p.inputPerMTok +
      (usage.completionTokens / 1e6) * p.outputPerMTok +
      ((usage.cacheReadTokens ?? 0) / 1e6) * cacheRead +
      ((usage.cacheWriteTokens ?? 0) / 1e6) * cacheWrite;
    return round6(cost);
  }
}

export function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
