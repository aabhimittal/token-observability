import { beforeEach, describe, expect, it } from "vitest";
import { PricingCatalog } from "../src/pricing.js";
import { budgetStatus, recommendations } from "../src/recommendations.js";
import type { SqlDriver } from "../src/storage.js";
import { isoDaysAgo, memDb, seedEvent } from "./helpers.js";

describe("recommendations", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();
  const now = new Date("2026-07-17T12:00:00Z");

  beforeEach(async () => {
    db = await memDb();
  });

  it("flags repeated uncached prompts as a cache opportunity", async () => {
    for (let i = 0; i < 5; i++) {
      await seedEvent(db, pricing, {
        model: "claude-sonnet-5",
        ts: isoDaysAgo(i * 0.1 + 0.1, now),
        promptTokens: 8000,
        completionTokens: 300,
        promptHash: "repeated-hash",
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    const cache = recs.find((r) => r.type === "cache-opportunity");
    expect(cache).toBeDefined();
    expect(cache!.estimatedMonthlySavingsUsd).toBeGreaterThan(0);
    expect((cache!.data.prompts as unknown[]).length).toBe(1);
  });

  it("does not flag repeated prompts that already hit cache", async () => {
    for (let i = 0; i < 5; i++) {
      await seedEvent(db, pricing, {
        model: "claude-sonnet-5",
        ts: isoDaysAgo(0.5, now),
        promptTokens: 1000,
        cacheReadTokens: 7000,
        completionTokens: 300,
        promptHash: "cached-hash",
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    expect(recs.find((r) => r.type === "cache-opportunity")).toBeUndefined();
  });

  it("suggests right-sizing a premium model doing short completions", async () => {
    for (let i = 0; i < 60; i++) {
      await seedEvent(db, pricing, {
        model: "claude-opus-4-8",
        ts: isoDaysAgo((i % 10) + 0.5, now),
        promptTokens: 800,
        completionTokens: 20,
        operation: "classify",
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    const rs = recs.find((r) => r.type === "model-rightsizing");
    expect(rs).toBeDefined();
    expect(rs!.data.suggestedModel).toBe("claude-sonnet-5");
    expect(rs!.estimatedMonthlySavingsUsd).toBeGreaterThan(0);
  });

  it("does not right-size long-completion workloads", async () => {
    for (let i = 0; i < 60; i++) {
      await seedEvent(db, pricing, {
        model: "claude-opus-4-8",
        ts: isoDaysAgo(0.5, now),
        promptTokens: 800,
        completionTokens: 2000,
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    expect(recs.find((r) => r.type === "model-rightsizing")).toBeUndefined();
  });

  it("flags prompt bloat when prompts dwarf completions", async () => {
    for (let i = 0; i < 25; i++) {
      await seedEvent(db, pricing, {
        model: "claude-haiku-4-5",
        ts: isoDaysAgo(0.5, now),
        project: "docs",
        operation: "summarize",
        promptTokens: 12_000,
        completionTokens: 150,
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    const bloat = recs.find((r) => r.type === "prompt-bloat");
    expect(bloat).toBeDefined();
    expect(bloat!.data.project).toBe("docs");
  });

  it("computes budget status with projection and flags risk", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p1",
      "monthly",
      100,
      now.toISOString(),
    ]);
    // Halfway through July, spend 60 of 100 -> projects to ~116 -> warning.
    await seedEvent(db, pricing, { model: "m", project: "p1", ts: "2026-07-05T00:00:00Z", costUsd: 30, promptTokens: 1, completionTokens: 1 });
    await seedEvent(db, pricing, { model: "m", project: "p1", ts: "2026-07-10T00:00:00Z", costUsd: 30, promptTokens: 1, completionTokens: 1 });

    const status = await budgetStatus(db, now);
    expect(status).toHaveLength(1);
    expect(status[0].spendUsd).toBeCloseTo(60);
    expect(status[0].projectedUsd).toBeGreaterThan(100);
    expect(status[0].periodStart).toBe("2026-07-01T00:00:00.000Z");

    const recs = await recommendations(db, pricing, {}, now);
    const budget = recs.find((r) => r.type === "budget-risk");
    expect(budget).toBeDefined();
    expect(budget!.severity).toBe("warning");
  });

  it("escalates to critical when a budget is already exceeded", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p1",
      "monthly",
      50,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, { model: "m", project: "p1", ts: "2026-07-05T00:00:00Z", costUsd: 75, promptTokens: 1, completionTokens: 1 });

    const recs = await recommendations(db, pricing, {}, now);
    const budget = recs.find((r) => r.type === "budget-risk");
    expect(budget?.severity).toBe("critical");
    // Critical items sort first.
    expect(recs[0].type).toBe("budget-risk");
  });

  it("flags latency outliers", async () => {
    for (let i = 0; i < 100; i++) {
      await seedEvent(db, pricing, {
        model: "slow-model",
        ts: isoDaysAgo(0.5, now),
        latencyMs: i < 94 ? 1000 : 30_000,
      });
    }
    const recs = await recommendations(db, pricing, {}, now);
    const lat = recs.find((r) => r.type === "latency-outlier");
    expect(lat).toBeDefined();
    expect(lat!.data.model).toBe("slow-model");
  });

  it("returns an empty list for an empty database", async () => {
    expect(await recommendations(db, pricing, {}, now)).toEqual([]);
  });
});
