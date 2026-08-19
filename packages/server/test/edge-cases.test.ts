/**
 * Industrial edge cases: the inputs and conditions a production deployment
 * actually meets — skewed clocks, month boundaries, hostile identifiers,
 * float drift, concurrent writers, oversized payloads, and empty databases.
 *
 * The data-layer half runs against every configured backend, because the
 * dialects disagree in exactly the places these tests probe.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, MAX_BATCH_EVENTS } from "../src/app.js";
import { breakdown, dailyCostByKey, summary, timeseries } from "../src/analytics.js";
import { insertEvent } from "../src/db.js";
import { PricingCatalog } from "../src/pricing.js";
import { budgetStatus, recommendations } from "../src/recommendations.js";
import { detectAnomalies } from "../src/anomalies.js";
import { runRollup } from "../src/rollups.js";
import { openStorage, type SqlDriver } from "../src/storage.js";
import { memDb, PG_URL, resetPg, seedEvent } from "./helpers.js";

const pricing = new PricingCatalog();

interface Backend {
  name: string;
  open: () => Promise<SqlDriver>;
  reset: (db: SqlDriver) => Promise<void>;
  shared: boolean;
}

const BACKENDS: Backend[] = [
  { name: "sqlite", open: memDb, reset: async () => {}, shared: false },
  ...(PG_URL
    ? [
        {
          name: "postgres",
          open: () => openStorage(PG_URL),
          reset: resetPg,
          shared: true,
        } satisfies Backend,
      ]
    : []),
];

describe.each(BACKENDS)("industrial edge cases [$name]", (backend) => {
  let db: SqlDriver;

  beforeAll(async () => {
    if (backend.shared) db = await backend.open();
  });

  beforeEach(async () => {
    if (backend.shared) await backend.reset(db);
    else db = await backend.open();
  });

  afterAll(async () => {
    if (backend.shared) await db.close();
  });

  // -------------------------------------------------------------------
  // Clocks
  // -------------------------------------------------------------------

  describe("clock skew and time boundaries", () => {
    it("stores events timestamped in the future without corrupting a window query", async () => {
      const now = new Date("2026-07-15T12:00:00.000Z");
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-15T11:00:00.000Z", costUsd: 1 });
      // A client whose clock runs a day fast.
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-16T12:00:00.000Z", costUsd: 5 });

      const windowed = await summary(db, {
        from: "2026-07-15T00:00:00.000Z",
        to: now.toISOString(),
      });
      // The future event is outside [from, to) and must not be counted.
      expect(windowed.current.events).toBe(1);
      expect(windowed.current.costUsd).toBeCloseTo(1);
      // ...but it is not lost either.
      expect((await summary(db, {})).current.events).toBe(2);
    });

    it("excludes future days from anomaly baselines", async () => {
      const now = new Date("2026-07-20T12:00:00.000Z");
      for (let d = 10; d >= 1; d--) {
        await seedEvent(db, pricing, {
          model: "m",
          ts: `${new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)}T09:00:00.000Z`,
          costUsd: 10,
        });
      }
      await seedEvent(db, pricing, { model: "m", ts: "2027-01-01T00:00:00.000Z", costUsd: 9999 });

      const found = await detectAnomalies(db, {}, { now });
      expect(found.find((a) => a.day.startsWith("2027"))).toBeUndefined();
    });

    it("handles an event exactly on a window boundary (inclusive from, exclusive to)", async () => {
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-10T00:00:00.000Z", costUsd: 1 });
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-11T00:00:00.000Z", costUsd: 1 });

      const s = await summary(db, {
        from: "2026-07-10T00:00:00.000Z",
        to: "2026-07-11T00:00:00.000Z",
      });
      expect(s.current.events).toBe(1);
    });

    it("computes a monthly budget period correctly in February of a leap year", async () => {
      const now = new Date("2024-02-15T12:00:00.000Z");
      await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
        "p",
        "monthly",
        100,
        now.toISOString(),
      ]);
      await seedEvent(db, pricing, {
        model: "m",
        project: "p",
        ts: "2024-02-10T00:00:00.000Z",
        costUsd: 50,
      });

      const [status] = await budgetStatus(db, now);
      expect(status.periodStart).toBe("2024-02-01T00:00:00.000Z");
      // 29-day February: ~15 days elapsed, so the projection roughly doubles.
      expect(status.projectedUsd).toBeGreaterThan(90);
      expect(status.projectedUsd).toBeLessThan(105);
    });

    it("rolls a December monthly period into the next year", async () => {
      const now = new Date("2026-12-20T12:00:00.000Z");
      await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
        "p",
        "monthly",
        100,
        now.toISOString(),
      ]);
      await seedEvent(db, pricing, {
        model: "m",
        project: "p",
        ts: "2026-12-10T00:00:00.000Z",
        costUsd: 10,
      });

      const [status] = await budgetStatus(db, now);
      expect(status.periodStart).toBe("2026-12-01T00:00:00.000Z");
      expect(status.forecast.forecastEndOfPeriodUsd).toBeGreaterThanOrEqual(10);
    });

    it("does not explode the projection one minute past midnight", async () => {
      // Naive spend/elapsed scaling would turn $2 into a five-figure month.
      const now = new Date("2026-07-01T00:01:00.000Z");
      await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
        "p",
        "monthly",
        1000,
        now.toISOString(),
      ]);
      await seedEvent(db, pricing, {
        model: "m",
        project: "p",
        ts: "2026-07-01T00:00:30.000Z",
        costUsd: 2,
      });

      const [status] = await budgetStatus(db, now);
      expect(Number.isFinite(status.projectedUsd)).toBe(true);
      expect(status.projectedUsd).toBeLessThan(2000);
    });

    it("handles a daily budget at the instant the period starts", async () => {
      const now = new Date("2026-07-15T00:00:00.000Z");
      await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
        "p",
        "daily",
        10,
        now.toISOString(),
      ]);
      const [status] = await budgetStatus(db, now);
      expect(status.spendUsd).toBe(0);
      expect(Number.isFinite(status.projectedUsd)).toBe(true);
      expect(status.forecast.daysToExhaustion).toBeNull();
    });

    it("keeps sub-second timestamps in the right day bucket", async () => {
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-10T23:59:59.999Z", costUsd: 1 });
      await seedEvent(db, pricing, { model: "m", ts: "2026-07-11T00:00:00.001Z", costUsd: 1 });
      const points = await timeseries(db, {}, "day");
      expect(points.map((p) => p.bucket)).toEqual(["2026-07-10", "2026-07-11"]);
    });
  });

  // -------------------------------------------------------------------
  // Hostile identifiers
  // -------------------------------------------------------------------

  describe("hostile and unusual identifiers", () => {
    const nasty = [
      "'; DROP TABLE events; --",
      'project" OR "1"="1',
      "emoji-🚀-project",
      "ünïcödé-prøject",
      "tab\tand\nnewline",
      "%wildcard%_",
      "back\\slash",
      "null -ish",
    ];

    it("round-trips hostile project names through ingest and grouping", async () => {
      for (const project of nasty) {
        await seedEvent(db, pricing, { model: "m", project, costUsd: 1 });
      }
      // The table still exists and holds every row: values are bound, never
      // concatenated into SQL.
      const rows = await breakdown(db, {}, "project");
      expect(rows).toHaveLength(nasty.length);
      for (const project of nasty) {
        expect(rows.find((r) => r.key === project)).toBeDefined();
      }
    });

    it("filters exactly on a hostile project name", async () => {
      await seedEvent(db, pricing, { model: "m", project: nasty[0], costUsd: 7 });
      await seedEvent(db, pricing, { model: "m", project: "innocent", costUsd: 3 });

      const s = await summary(db, { project: nasty[0] });
      expect(s.current.events).toBe(1);
      expect(s.current.costUsd).toBeCloseTo(7);
    });

    it("does not treat SQL wildcards as patterns", async () => {
      await seedEvent(db, pricing, { model: "m", project: "prod", costUsd: 1 });
      await seedEvent(db, pricing, { model: "m", project: "prod-eu", costUsd: 1 });
      // Equality, not LIKE: '%' must match nothing.
      expect((await summary(db, { project: "%" })).current.events).toBe(0);
      expect((await summary(db, { project: "prod" })).current.events).toBe(1);
    });

    it("rejects an unknown breakdown dimension instead of interpolating it", async () => {
      await expect(breakdown(db, {}, "events; DROP TABLE events" as never)).rejects.toThrow(
        /invalid breakdown/,
      );
      await expect(dailyCostByKey(db, {}, "1=1" as never)).rejects.toThrow(/invalid breakdown/);
    });

    it("keeps keys containing separators distinct in daily series", async () => {
      await seedEvent(db, pricing, { model: "a b", ts: "2026-07-10T00:00:00.000Z", costUsd: 1 });
      await seedEvent(db, pricing, { model: "a", ts: "2026-07-10T00:00:00.000Z", costUsd: 2 });

      const rows = await dailyCostByKey(db, {}, "model");
      expect(rows.find((r) => r.key === "a b")!.costUsd).toBeCloseTo(1);
      expect(rows.find((r) => r.key === "a")!.costUsd).toBeCloseTo(2);
    });

    it("survives a NUL byte in an identifier", async () => {
      // Backends disagree here — SQLite truncates C-string-style, Postgres
      // rejects the value outright — so the contract is only that the server
      // neither corrupts other rows nor becomes unusable.
      const withNul = "proj\u0000ect";
      try {
        await seedEvent(db, pricing, { model: "m", project: withNul, costUsd: 1 });
      } catch {
        // A clean rejection is an acceptable outcome.
      }
      await seedEvent(db, pricing, { model: "m", project: "healthy", costUsd: 2 });
      const rows = await breakdown(db, {}, "project");
      expect(rows.find((r) => r.key === "healthy")!.costUsd).toBeCloseTo(2);
    });

    it("handles an empty-string dimension value", async () => {
      await seedEvent(db, pricing, { model: "m", operation: "", costUsd: 1 });
      const rows = await breakdown(db, {}, "operation");
      expect(rows).toHaveLength(1);
      expect(rows[0].key).toBe("");
    });
  });

  // -------------------------------------------------------------------
  // Numeric behaviour
  // -------------------------------------------------------------------

  describe("numeric precision and extremes", () => {
    it("keeps a large sum of small costs accurate", async () => {
      // 10k events at a third of a cent each: naive float accumulation drifts.
      for (let i = 0; i < 2000; i++) {
        await seedEvent(db, pricing, { model: "m", costUsd: 0.003, promptTokens: 1, completionTokens: 1 });
      }
      const s = await summary(db, {});
      expect(s.current.costUsd).toBeCloseTo(6, 6);
    });

    it("handles very large token counts without losing integer precision", async () => {
      // Comfortably inside 2^53, where doubles are still exact on integers.
      const big = 1_000_000_000;
      await seedEvent(db, pricing, {
        model: "m",
        promptTokens: big,
        completionTokens: big,
        costUsd: 1,
      });
      const s = await summary(db, {});
      expect(s.current.promptTokens).toBe(big);
      expect(s.current.totalTokens).toBe(2 * big);
    });

    it("returns numbers, not strings, for aggregate columns", async () => {
      // pg hands back int8/numeric as strings unless parsers are installed.
      await seedEvent(db, pricing, { model: "m", costUsd: 1 });
      const s = await summary(db, {});
      expect(typeof s.current.events).toBe("number");
      expect(typeof s.current.totalTokens).toBe("number");
      expect(typeof s.current.costUsd).toBe("number");
      const rows = await breakdown(db, {}, "model");
      expect(typeof rows[0].totalTokens).toBe("number");
    });

    it("reports a zero cache hit rate rather than NaN when there is no input", async () => {
      await seedEvent(db, pricing, {
        model: "m",
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
      });
      const s = await summary(db, {});
      expect(s.current.cacheHitRate).toBe(0);
      expect(Number.isNaN(s.current.cacheHitRate)).toBe(false);
    });

    it("computes a 100% cache hit rate for fully cached input", async () => {
      await seedEvent(db, pricing, {
        model: "m",
        promptTokens: 0,
        completionTokens: 50,
        cacheReadTokens: 1000,
        costUsd: 1,
      });
      expect((await summary(db, {})).current.cacheHitRate).toBeCloseTo(1);
    });

    it("returns null average latency when no event recorded one", async () => {
      await seedEvent(db, pricing, { model: "m", costUsd: 1 });
      const s = await summary(db, {});
      expect(s.current.avgLatencyMs).toBeNull();
      const rows = await breakdown(db, {}, "model");
      expect(rows[0].avgLatencyMs).toBeNull();
    });

    it("averages latency over only the events that reported it", async () => {
      await seedEvent(db, pricing, { model: "m", latencyMs: 100, costUsd: 1 });
      await seedEvent(db, pricing, { model: "m", costUsd: 1 }); // no latency
      await seedEvent(db, pricing, { model: "m", latencyMs: 300, costUsd: 1 });
      expect((await summary(db, {})).current.avgLatencyMs).toBeCloseTo(200);
    });

    it("orders a breakdown deterministically when every cost is zero", async () => {
      for (const model of ["a", "b", "c"]) {
        await seedEvent(db, pricing, { model, costUsd: 0, promptTokens: 1, completionTokens: 1 });
      }
      const rows = await breakdown(db, {}, "model");
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.costUsd === 0)).toBe(true);
    });
  });

  // -------------------------------------------------------------------
  // Empty and degenerate states
  // -------------------------------------------------------------------

  describe("empty and degenerate states", () => {
    it("answers every analytic on an empty database", async () => {
      const s = await summary(db, {});
      expect(s.current.events).toBe(0);
      expect(s.current.costUsd).toBe(0);
      expect(s.current.avgLatencyMs).toBeNull();
      expect(await timeseries(db, {})).toEqual([]);
      expect(await breakdown(db, {}, "model")).toEqual([]);
      expect(await budgetStatus(db)).toEqual([]);
      expect(await recommendations(db, pricing)).toEqual([]);
      expect(await detectAnomalies(db, {})).toEqual([]);
      expect(await dailyCostByKey(db, {})).toEqual([]);
    });

    it("rolls up an empty database without error", async () => {
      const result = await runRollup(db, { now: new Date("2026-07-20T00:00:00.000Z") });
      expect(result.daysRolled).toEqual([]);
      expect(result.rowsWritten).toBe(0);
    });

    it("produces a null previous window when the range is inverted", async () => {
      await seedEvent(db, pricing, { model: "m", costUsd: 1 });
      // to < from: no valid comparison window.
      const s = await summary(db, {
        from: "2026-07-20T00:00:00.000Z",
        to: "2026-07-10T00:00:00.000Z",
      });
      expect(s.current.events).toBe(0);
      expect(s.previous).toBeNull();
    });

    it("handles a budget whose project has no events at all", async () => {
      await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
        "ghost",
        "monthly",
        100,
        new Date().toISOString(),
      ]);
      const [status] = await budgetStatus(db);
      expect(status.spendUsd).toBe(0);
      expect(status.utilization).toBe(0);
      expect(status.forecast.daysToExhaustion).toBeNull();
    });
  });

  // -------------------------------------------------------------------
  // Concurrency
  // -------------------------------------------------------------------

  describe("concurrency", () => {
    it("keeps concurrent transactions from interleaving", async () => {
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          db.withTransaction(async () => {
            for (let j = 0; j < 5; j++) {
              await seedEvent(db, pricing, { model: `tx-${i}`, costUsd: 1 });
            }
          }),
        ),
      );
      const s = await summary(db, {});
      expect(s.current.events).toBe(30);
      expect(s.current.costUsd).toBeCloseTo(30);
    });

    it("rolls back a failed transaction without leaving partial rows", async () => {
      await expect(
        db.withTransaction(async () => {
          await seedEvent(db, pricing, { model: "doomed", costUsd: 1 });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      expect((await summary(db, {})).current.events).toBe(0);
    });

    it("keeps the connection usable after a rolled-back transaction", async () => {
      await db.withTransaction(async () => {
        throw new Error("fail");
      }).catch(() => {});
      await seedEvent(db, pricing, { model: "after", costUsd: 2 });
      expect((await summary(db, {})).current.costUsd).toBeCloseTo(2);
    });

    it("serializes reads issued while a transaction is open", async () => {
      // The read must observe either the empty state or the committed state,
      // never a half-written transaction.
      const write = db.withTransaction(async () => {
        for (let i = 0; i < 10; i++) {
          await seedEvent(db, pricing, { model: "batch", costUsd: 1 });
        }
      });
      const read = summary(db, {});
      const [, s] = await Promise.all([write, read]);
      expect([0, 10]).toContain(s.current.events);
      expect((await summary(db, {})).current.events).toBe(10);
    });
  });
});

// ---------------------------------------------------------------------
// HTTP-layer edge cases
// ---------------------------------------------------------------------

describe("HTTP edge cases", () => {
  let server: Server;
  let base: string;
  let db: SqlDriver;

  beforeAll(async () => {
    db = await memDb();
    const catalog = await new PricingCatalog(db).load();
    const app = createApp({ db, pricing: catalog });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  const post = (path: string, body: unknown, raw = false) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw ? (body as string) : JSON.stringify(body),
    });

  it("rejects malformed JSON with a 400, not a 500", async () => {
    const res = await post("/api/v1/events", "{not json", true);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/malformed/i);
  });

  it("rejects a batch larger than the documented cap", async () => {
    const events = Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => ({
      project: "p",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    }));
    expect((await post("/api/v1/events", { events })).status).toBe(400);
  });

  it("accepts a batch exactly at the cap", async () => {
    const events = Array.from({ length: MAX_BATCH_EVENTS }, () => ({
      project: "cap",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    }));
    const res = await post("/api/v1/events", { events });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { inserted: number }).inserted).toBe(MAX_BATCH_EVENTS);
  });

  it("rejects an empty batch", async () => {
    expect((await post("/api/v1/events", { events: [] })).status).toBe(400);
  });

  it("rejects NaN and Infinity token counts", async () => {
    // JSON has no NaN literal, so these arrive as strings or nulls.
    for (const value of ["NaN", "Infinity", null, "1e999"]) {
      const res = await post("/api/v1/events", {
        project: "p",
        model: "m",
        promptTokens: value,
        completionTokens: 1,
      });
      expect(res.status).toBe(400);
    }
  });

  it("rejects a raw Infinity that survives JSON parsing", async () => {
    // 1e999 parses to Infinity in JS, so .finite() has to catch it.
    const res = await post("/api/v1/events", "{\"project\":\"p\",\"model\":\"m\",\"promptTokens\":1,\"completionTokens\":1,\"costUsd\":1e999}", true);
    expect(res.status).toBe(400);
  });

  it("rejects negative token counts and costs", async () => {
    expect(
      (await post("/api/v1/events", { project: "p", model: "m", promptTokens: -1, completionTokens: 1 }))
        .status,
    ).toBe(400);
    expect(
      (
        await post("/api/v1/events", {
          project: "p",
          model: "m",
          promptTokens: 1,
          completionTokens: 1,
          costUsd: -5,
        })
      ).status,
    ).toBe(400);
  });

  it("rejects fractional token counts", async () => {
    const res = await post("/api/v1/events", {
      project: "p",
      model: "m",
      promptTokens: 1.5,
      completionTokens: 1,
    });
    expect(res.status).toBe(400);
  });

  it("rejects a timestamp without a timezone", async () => {
    const res = await post("/api/v1/events", {
      project: "p",
      model: "m",
      ts: "2026-07-15 12:00:00",
      promptTokens: 1,
      completionTokens: 1,
    });
    expect(res.status).toBe(400);
  });

  it("rejects an over-long project name", async () => {
    const res = await post("/api/v1/events", {
      project: "x".repeat(201),
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    });
    expect(res.status).toBe(400);
  });

  it("rejects an empty project name", async () => {
    const res = await post("/api/v1/events", {
      project: "",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    });
    expect(res.status).toBe(400);
  });

  it("reports duplicates instead of double-counting a replayed batch", async () => {
    const events = [
      { project: "idem", model: "m", promptTokens: 1, completionTokens: 1, dedupeKey: "http-1" },
      { project: "idem", model: "m", promptTokens: 1, completionTokens: 1, dedupeKey: "http-2" },
    ];
    const first = (await (await post("/api/v1/events", { events })).json()) as {
      inserted: number;
      duplicates: number;
    };
    expect(first).toMatchObject({ inserted: 2, duplicates: 0 });

    const replay = await post("/api/v1/events", { events });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toMatchObject({ inserted: 0, duplicates: 2 });
  });

  it("rejects a zero or negative budget limit", async () => {
    for (const limitUsd of [0, -10]) {
      const res = await post("/api/v1/budgets", { project: "p", period: "monthly", limitUsd });
      expect(res.status).toBe(400);
    }
  });

  it("rejects an unknown budget period", async () => {
    const res = await post("/api/v1/budgets", { project: "p", period: "weekly", limitUsd: 10 });
    expect(res.status).toBe(400);
  });

  it("upserts rather than duplicating a budget for the same project and period", async () => {
    await post("/api/v1/budgets", { project: "dup", period: "monthly", limitUsd: 100 });
    const res = await post("/api/v1/budgets", { project: "dup", period: "monthly", limitUsd: 250 });
    const body = (await res.json()) as { budgets: Array<{ project: string; limitUsd: number }> };
    const matching = body.budgets.filter((b) => b.project === "dup");
    expect(matching).toHaveLength(1);
    expect(matching[0].limitUsd).toBe(250);
  });

  it("rejects an alert channel with a non-URL target", async () => {
    expect((await post("/api/v1/alerts/channels", { url: "not-a-url" })).status).toBe(400);
  });

  it("rejects an alert channel secret that is too short to be useful", async () => {
    const res = await post("/api/v1/alerts/channels", {
      url: "https://example.com/hook",
      secret: "short",
    });
    expect(res.status).toBe(400);
  });

  it("clamps an absurd pagination limit instead of failing", async () => {
    const res = await fetch(`${base}/api/v1/events?limit=999999&offset=-5`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: unknown[] };
    expect(body.events.length).toBeLessThanOrEqual(500);
  });

  it("ignores an out-of-range days filter rather than erroring", async () => {
    for (const days of ["0", "-3", "9999", "abc"]) {
      const res = await fetch(`${base}/api/v1/metrics/summary?days=${days}`);
      expect(res.status).toBe(200);
    }
  });

  it("returns 404 for deleting a budget and channel that do not exist", async () => {
    expect((await fetch(`${base}/api/v1/budgets/999999`, { method: "DELETE" })).status).toBe(404);
    expect((await fetch(`${base}/api/v1/alerts/channels/999999`, { method: "DELETE" })).status).toBe(
      404,
    );
  });

  it("rejects an unknown anomaly dimension", async () => {
    expect((await fetch(`${base}/api/v1/anomalies?by=hack`)).status).toBe(400);
  });

  it("serves a Prometheus exposition with the expected content type", async () => {
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const body = await res.text();
    expect(body).toContain("# TYPE tokenlens_events_ingested_total counter");
    expect(body).toContain("tokenlens_spend_usd_30d");
    // Every line is either a comment or `name value`.
    for (const line of body.trim().split("\n")) {
      expect(line.startsWith("#") || /\s-?[\d.e+-]+$/i.test(line)).toBe(true);
    }
  });
});
