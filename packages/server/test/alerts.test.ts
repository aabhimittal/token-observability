import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addChannel, alertHistory, checkBudgetAlerts, signPayload } from "../src/alerts.js";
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

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ body, signature: req.headers["x-tokenlens-signature"] as string | undefined });
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});

afterAll(() => {
  receiver.close();
});

describe("budget alerts", () => {
  let db: SqlDriver;
  const pricing = new PricingCatalog();

  beforeEach(async () => {
    db = await memDb();
    received.length = 0;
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
      ts: "2026-07-05T00:00:00Z",
      costUsd: 75,
      promptTokens: 1,
      completionTokens: 1,
    });
  }

  it("fires a critical alert and delivers a signed webhook", async () => {
    await overspentBudget();
    await addChannel(db, receiverUrl, "super-secret-key");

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

    // HMAC signature verifies against the raw body.
    const expected = `sha256=${createHmac("sha256", "super-secret-key").update(received[0].body).digest("hex")}`;
    expect(received[0].signature).toBe(expected);
    expect(signPayload(received[0].body, "super-secret-key")).toBe(expected);
  });

  it("fires each threshold only once per period", async () => {
    await overspentBudget();
    await addChannel(db, receiverUrl);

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
    // 60 spent mid-month projects to ~116% -> warning, not critical.
    await seedEvent(db, pricing, { model: "m", project: "p2", ts: "2026-07-08T00:00:00Z", costUsd: 60, promptTokens: 1, completionTokens: 1 });

    const fired = await checkBudgetAlerts(db, { now });
    expect(fired).toHaveLength(1);
    expect(fired[0].payload.severity).toBe("warning");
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
    await addChannel(db, "http://127.0.0.1:1/unreachable");
    const logs: string[] = [];
    const fired = await checkBudgetAlerts(db, { now, timeoutMs: 500, log: (m) => logs.push(m) });
    expect(fired).toHaveLength(1);
    expect(fired[0].deliveredTo).toBe(0);
    expect(logs.length).toBeGreaterThan(0);
  });
});
