import { beforeEach, describe, expect, it } from "vitest";
import { insertEvent } from "../src/db.js";
import { summary } from "../src/analytics.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb } from "./helpers.js";

const pricing = new PricingCatalog();

function event(over: Record<string, unknown> = {}) {
  return {
    project: "p",
    model: "claude-sonnet-5",
    promptTokens: 1000,
    completionTokens: 100,
    costUsd: 1,
    ...over,
  } as Parameters<typeof insertEvent>[1];
}

describe("idempotent ingestion", () => {
  let db: SqlDriver;

  beforeEach(async () => {
    db = await memDb();
  });

  it("inserts an event with a dedupe key once", async () => {
    const first = await insertEvent(db, event({ dedupeKey: "abc-123" }));
    expect(first).toBeTypeOf("number");
    const second = await insertEvent(db, event({ dedupeKey: "abc-123" }));
    expect(second).toBeNull();

    const s = await summary(db, {});
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(1);
  });

  it("does not collide events that carry no dedupe key", async () => {
    // The unique index is partial, so '' must never be treated as a key.
    for (let i = 0; i < 5; i++) await insertEvent(db, event());
    expect((await summary(db, {})).current.events).toBe(5);
  });

  it("treats distinct keys as distinct events", async () => {
    await insertEvent(db, event({ dedupeKey: "k1" }));
    await insertEvent(db, event({ dedupeKey: "k2" }));
    expect((await summary(db, {})).current.events).toBe(2);
  });

  it("keeps the first write when a retry carries different values", async () => {
    // A retried batch may be rebuilt with a recomputed cost; the key wins.
    await insertEvent(db, event({ dedupeKey: "same", costUsd: 5 }));
    await insertEvent(db, event({ dedupeKey: "same", costUsd: 999 }));
    const s = await summary(db, {});
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(5);
  });

  it("deduplicates a replayed batch inside one transaction", async () => {
    const batch = [event({ dedupeKey: "b1" }), event({ dedupeKey: "b2" }), event({ dedupeKey: "b3" })];
    const send = () =>
      db.withTransaction(async () => {
        let inserted = 0;
        let duplicates = 0;
        for (const e of batch) {
          if ((await insertEvent(db, e)) == null) duplicates++;
          else inserted++;
        }
        return { inserted, duplicates };
      });

    expect(await send()).toEqual({ inserted: 3, duplicates: 0 });
    // Same batch replayed after a timeout the client never saw resolve.
    expect(await send()).toEqual({ inserted: 0, duplicates: 3 });
    expect((await summary(db, {})).current.events).toBe(3);
  });

  it("handles a partially-overlapping replay", async () => {
    await insertEvent(db, event({ dedupeKey: "x1" }));
    const results = [
      await insertEvent(db, event({ dedupeKey: "x1" })), // already stored
      await insertEvent(db, event({ dedupeKey: "x2" })), // new
    ];
    expect(results[0]).toBeNull();
    expect(results[1]).toBeTypeOf("number");
    expect((await summary(db, {})).current.events).toBe(2);
  });

  it("accepts concurrent inserts of the same key exactly once", async () => {
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => insertEvent(db, event({ dedupeKey: "race" }))),
    );
    expect(attempts.filter((id) => id != null)).toHaveLength(1);
    expect((await summary(db, {})).current.events).toBe(1);
  });

  it("tolerates keys with unusual characters", async () => {
    const keys = ["ключ-1", "🔑-emoji", "key with spaces", "key'with\"quotes", "key\\backslash"];
    for (const k of keys) {
      expect(await insertEvent(db, event({ dedupeKey: k }))).toBeTypeOf("number");
      expect(await insertEvent(db, event({ dedupeKey: k }))).toBeNull();
    }
    expect((await summary(db, {})).current.events).toBe(keys.length);
  });
});
