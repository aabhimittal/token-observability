import { describe, expect, it } from "vitest";
import { BUILTIN_PRICING, DEFAULT_PRICING, PricingCatalog } from "../src/pricing.js";
import { memDb } from "./helpers.js";

describe("PricingCatalog", () => {
  it("computes cost from builtin per-MTok rates", () => {
    const catalog = new PricingCatalog();
    // claude-opus-4-8: $5 in / $25 out per MTok
    const cost = catalog.cost("claude-opus-4-8", { promptTokens: 1_000_000, completionTokens: 100_000 });
    expect(cost).toBeCloseTo(5 + 2.5, 6);
  });

  it("bills cache reads at 0.1x and cache writes at 1.25x input by default", () => {
    const catalog = new PricingCatalog();
    const cost = catalog.cost("claude-sonnet-5", {
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });
    // input $3/MTok -> read $0.30 + write $3.75
    expect(cost).toBeCloseTo(0.3 + 3.75, 6);
  });

  it("falls back to default pricing for unknown models", () => {
    const catalog = new PricingCatalog();
    const cost = catalog.cost("some-unknown-model", { promptTokens: 1_000_000, completionTokens: 0 });
    expect(cost).toBeCloseTo(DEFAULT_PRICING.inputPerMTok, 6);
  });

  it("persists overrides to the database and reloads them", async () => {
    const db = await memDb();
    const catalog = await new PricingCatalog(db).load();
    await catalog.set("gpt-4o-mini", { inputPerMTok: 0.15, outputPerMTok: 0.6 });
    // A fresh catalog on the same db sees the override.
    const reloaded = await new PricingCatalog(db).load();
    expect(reloaded.get("gpt-4o-mini")).toEqual({
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheReadPerMTok: undefined,
      cacheWritePerMTok: undefined,
    });
  });

  it("override wins over builtin", async () => {
    const catalog = new PricingCatalog();
    await catalog.set("claude-haiku-4-5", { inputPerMTok: 2, outputPerMTok: 10 });
    expect(catalog.get("claude-haiku-4-5").inputPerMTok).toBe(2);
    expect(BUILTIN_PRICING["claude-haiku-4-5"].inputPerMTok).toBe(1);
  });
});
