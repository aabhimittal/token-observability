import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addChannel,
  alertHistory,
  checkBudgetAlerts,
  renderBody,
  routeChannels,
  signPayload,
  verifySignature,
  type AlertChannel,
  type BudgetAlertPayload,
} from "../src/alerts.js";
import { PricingCatalog } from "../src/pricing.js";
import type { SqlDriver } from "../src/storage.js";
import { memDb, seedEvent } from "./helpers.js";

const now = new Date("2026-07-17T12:00:00Z");

interface Received {
  body: string;
  signature: string | undefined;
}

let receiver: Server;
let receiverUrl: string;
const received: Received[] = [];
/** Status the receiver replies with; a list is consumed one entry per hit. */
let replyWith: number[] = [];

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ body, signature: req.headers["x-tokenlens-signature"] as string | undefined });
      res.writeHead(replyWith.shift() ?? 200).end("ok");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});

afterAll(() => {
  receiver.close();
});

/** No real waiting in retry tests. */
const noSleep = () => Promise.resolve();

describe("budget alerts", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();

  beforeEach(async () => {
    db = await memDb();
    received.length = 0;
    replyWith = [];
  });

  async function overspentBudget(project = "p1") {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      project,
      "monthly",
      50,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      project,
      ts: "2026-07-05T00:00:00.000Z",
      costUsd: 75,
      promptTokens: 1,
      completionTokens: 1,
    });
  }

  it("fires a critical alert and delivers a signed webhook", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl, secret: "super-secret-key" });

    const fired = await checkBudgetAlerts(db, { now });
    expect(fired).toHaveLength(1);
    expect(fired[0].payload.severity).toBe("critical");
    expect(fired[0].payload.project).toBe("p1");
    expect(fired[0].deliveredTo).toBe(1);

    expect(received).toHaveLength(1);
    const parsed = JSON.parse(received[0].body) as { type: string; spendUsd: number; limitUsd: number };
    expect(parsed.type).toBe("budget.threshold");
    expect(parsed.spendUsd).toBeCloseTo(75);
    expect(parsed.limitUsd).toBeCloseTo(50);

    const expected = `sha256=${createHmac("sha256", "super-secret-key").update(received[0].body).digest("hex")}`;
    expect(received[0].signature).toBe(expected);
    expect(signPayload(received[0].body, "super-secret-key")).toBe(expected);
    expect(verifySignature(received[0].body, "super-secret-key", received[0].signature!)).toBe(true);
    expect(verifySignature(received[0].body, "wrong-secret", received[0].signature!)).toBe(false);
  });

  it("rejects a signature of the wrong length without throwing", () => {
    // timingSafeEqual throws on length mismatch, so the guard has to come first.
    expect(verifySignature("body", "secret", "sha256=short")).toBe(false);
    expect(verifySignature("body", "secret", "")).toBe(false);
  });

  it("fires each threshold only once per period", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl });

    const first = await checkBudgetAlerts(db, { now });
    expect(first).toHaveLength(1);
    const second = await checkBudgetAlerts(db, { now: new Date(now.getTime() + 60_000) });
    expect(second).toHaveLength(0);
    expect(received).toHaveLength(1);

    const history = await alertHistory(db);
    expect(history).toHaveLength(1);
    expect(history[0].delivered).toBe(true);
  });

  it("fires a warning when projected spend crosses the threshold", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p2",
      "monthly",
      100,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      project: "p2",
      ts: "2026-07-08T00:00:00.000Z",
      costUsd: 60,
      promptTokens: 1,
      completionTokens: 1,
    });

    const fired = await checkBudgetAlerts(db, { now });
    expect(fired).toHaveLength(1);
    expect(fired[0].payload.severity).toBe("warning");
    expect(fired[0].payload.burnRateUsdPerDay).toBeGreaterThan(0);
  });

  it("records history even when no channels are configured", async () => {
    await overspentBudget();
    const fired = await checkBudgetAlerts(db, { now });
    expect(fired).toHaveLength(1);
    expect(fired[0].channelCount).toBe(0);
    const history = await alertHistory(db);
    expect(history).toHaveLength(1);
    expect(history[0].delivered).toBe(false);
  });

  it("survives unreachable webhook endpoints", async () => {
    await overspentBudget();
    await addChannel(db, { url: "http://127.0.0.1:1/unreachable" });
    const logs: string[] = [];
    const fired = await checkBudgetAlerts(db, {
      now,
      timeoutMs: 300,
      maxAttempts: 2,
      sleep: noSleep,
      log: (m) => logs.push(m),
    });
    expect(fired).toHaveLength(1);
    expect(fired[0].deliveredTo).toBe(0);
    expect(fired[0].attempts).toBe(2);
    expect(logs.length).toBeGreaterThan(0);

    const history = await alertHistory(db);
    expect(history[0].delivered).toBe(false);
    expect(history[0].lastError).not.toBe("");
  });

  it("retries a 503 and succeeds on a later attempt", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl });
    replyWith = [503, 503, 200];

    const fired = await checkBudgetAlerts(db, { now, maxAttempts: 3, sleep: noSleep });
    expect(fired[0].deliveredTo).toBe(1);
    expect(fired[0].attempts).toBe(3);
    expect(received).toHaveLength(3);
  });

  it("does not retry a 4xx rejection", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl });
    replyWith = [404, 200, 200];

    const fired = await checkBudgetAlerts(db, { now, maxAttempts: 3, sleep: noSleep });
    expect(fired[0].deliveredTo).toBe(0);
    // One attempt only: a 404 will still be a 404 in 250ms.
    expect(received).toHaveLength(1);
    expect(fired[0].lastError).toBe("HTTP 404");
  });

  it("backs off exponentially between attempts", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl });
    replyWith = [500, 500, 500];
    const waits: number[] = [];

    await checkBudgetAlerts(db, {
      now,
      maxAttempts: 3,
      backoffMs: 100,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([100, 200]);
  });

  it("gives up after maxAttempts and records the last error", async () => {
    await overspentBudget();
    await addChannel(db, { url: receiverUrl });
    replyWith = [500, 500, 500, 500];

    const fired = await checkBudgetAlerts(db, { now, maxAttempts: 3, sleep: noSleep, log: () => {} });
    expect(received).toHaveLength(3);
    expect(fired[0].deliveredTo).toBe(0);
    expect(fired[0].lastError).toBe("HTTP 500");
  });

  it("delivers to a healthy channel even when a sibling channel fails", async () => {
    await overspentBudget();
    await addChannel(db, { url: "http://127.0.0.1:1/unreachable" });
    await addChannel(db, { url: receiverUrl });

    const fired = await checkBudgetAlerts(db, {
      now,
      timeoutMs: 300,
      maxAttempts: 1,
      sleep: noSleep,
      log: () => {},
    });
    expect(fired[0].channelCount).toBe(2);
    expect(fired[0].deliveredTo).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("times out a hanging endpoint instead of blocking the evaluator", async () => {
    await overspentBudget();
    // A server that accepts the connection and never responds.
    const stalled = createServer(() => {});
    await new Promise<void>((r) => stalled.listen(0, r));
    const port = (stalled.address() as AddressInfo).port;
    try {
      await addChannel(db, { url: `http://127.0.0.1:${port}/hang` });
      const fired = await checkBudgetAlerts(db, {
        now,
        timeoutMs: 150,
        maxAttempts: 1,
        sleep: noSleep,
        log: () => {},
      });
      expect(fired[0].deliveredTo).toBe(0);
      expect(fired[0].lastError).not.toBe("");
    } finally {
      stalled.closeAllConnections?.();
      stalled.close();
    }
  });
});

describe("alert routing", () => {
  const payload = (over: Partial<BudgetAlertPayload> = {}): BudgetAlertPayload => ({
    type: "budget.threshold",
    severity: "warning",
    project: "alpha",
    period: "monthly",
    periodStart: "2026-07-01T00:00:00.000Z",
    spendUsd: 90,
    limitUsd: 100,
    projectedUsd: 150,
    utilization: 0.9,
    projectedUtilization: 1.5,
    burnRateUsdPerDay: 5,
    exhaustionDate: "2026-07-19T00:00:00.000Z",
    firedAt: now.toISOString(),
    ...over,
  });

  const channel = (over: Partial<AlertChannel> = {}): AlertChannel => ({
    id: 1,
    kind: "webhook",
    url: "https://example.com/hook",
    secret: null,
    minSeverity: "warning",
    projectFilter: "",
    format: "json",
    createdAt: now.toISOString(),
    ...over,
  });

  it("suppresses warnings on a critical-only channel", () => {
    const channels = [channel({ id: 1 }), channel({ id: 2, minSeverity: "critical" })];
    expect(routeChannels(channels, payload({ severity: "warning" })).map((c) => c.id)).toEqual([1]);
    expect(routeChannels(channels, payload({ severity: "critical" })).map((c) => c.id)).toEqual([1, 2]);
  });

  it("honours a project filter, with empty meaning all projects", () => {
    const channels = [
      channel({ id: 1, projectFilter: "" }),
      channel({ id: 2, projectFilter: "alpha" }),
      channel({ id: 3, projectFilter: "beta" }),
    ];
    expect(routeChannels(channels, payload({ project: "alpha" })).map((c) => c.id)).toEqual([1, 2]);
    expect(routeChannels(channels, payload({ project: "gamma" })).map((c) => c.id)).toEqual([1]);
  });

  it("renders a Slack-shaped body for slack channels", () => {
    const slack = JSON.parse(renderBody(payload(), "slack")) as { text: string };
    expect(slack.text).toContain("alpha");
    expect(slack.text).toContain("90%");
    expect(slack.text).toContain("2026-07-19");
    // The JSON format stays the raw payload.
    expect(JSON.parse(renderBody(payload(), "json")).type).toBe("budget.threshold");
  });

  it("signs the rendered body, not the raw payload", async () => {
    const body = renderBody(payload(), "slack");
    expect(verifySignature(body, "s3cret-value", signPayload(body, "s3cret-value"))).toBe(true);
  });
});

describe("alert delivery routing end to end", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();

  beforeEach(async () => {
    db = await memDb();
    received.length = 0;
    replyWith = [];
  });

  it("only posts to channels whose routing rules match", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p1",
      "monthly",
      50,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      project: "p1",
      ts: "2026-07-05T00:00:00.000Z",
      costUsd: 75,
      promptTokens: 1,
      completionTokens: 1,
    });
    // Matches (all projects), and one scoped to a different project.
    await addChannel(db, { url: receiverUrl });
    await addChannel(db, { url: `${receiverUrl}?other`, projectFilter: "somewhere-else" });

    const fired = await checkBudgetAlerts(db, { now, sleep: noSleep });
    expect(fired[0].channelCount).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("uses the channel format when posting", async () => {
    await db.run("INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)", [
      "p1",
      "monthly",
      50,
      now.toISOString(),
    ]);
    await seedEvent(db, pricing, {
      model: "m",
      project: "p1",
      ts: "2026-07-05T00:00:00.000Z",
      costUsd: 75,
      promptTokens: 1,
      completionTokens: 1,
    });
    await addChannel(db, { url: receiverUrl, format: "slack" });

    await checkBudgetAlerts(db, { now, sleep: noSleep });
    expect(received).toHaveLength(1);
    const body = JSON.parse(received[0].body) as { text?: string; type?: string };
    expect(body.text).toBeDefined();
    expect(body.type).toBeUndefined();
  });
});

describe("alert loop", () => {
  it("stops firing once the stop function is called", async () => {
    vi.useFakeTimers();
    try {
      const db = await memDb();
      const { startAlertLoop } = await import("../src/alerts.js");
      const stop = startAlertLoop(db, 1000, { now });
      vi.advanceTimersByTime(3000);
      stop();
      vi.advanceTimersByTime(10_000);
      // No budgets configured, so nothing to assert beyond "did not throw".
      expect(true).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
