import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { memDb } from "./helpers.js";

let server: Server;
let base: string;

beforeAll(async () => {
  const app = createApp({ db: memDb() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterAll(() => {
  server.close();
});

describe("API", () => {
  it("responds to health checks", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("ok");
  });

  it("ingests a single event and computes cost from the catalog", async () => {
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: "chat-app",
        model: "claude-opus-4-8",
        promptTokens: 1_000_000,
        completionTokens: 100_000,
      }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { inserted: number }).inserted).toBe(1);

    const summaryRes = await fetch(`${base}/metrics/summary?project=chat-app`);
    const s = (await summaryRes.json()) as { current: { costUsd: number; events: number } };
    expect(s.current.events).toBe(1);
    expect(s.current.costUsd).toBeCloseTo(7.5, 4); // $5 + $2.5
  });

  it("ingests a batch of events", async () => {
    const events = Array.from({ length: 5 }, (_, i) => ({
      project: "batch-project",
      model: "claude-haiku-4-5",
      promptTokens: 100 + i,
      completionTokens: 10,
    }));
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { inserted: number }).inserted).toBe(5);
  });

  it("rejects malformed events", async () => {
    const res = await fetch(`${base}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "x", model: "m", promptTokens: -5, completionTokens: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("serves timeseries and breakdown", async () => {
    const ts = await fetch(`${base}/metrics/timeseries?days=7`);
    expect(ts.status).toBe(200);
    const tsBody = (await ts.json()) as { interval: string; points: unknown[] };
    expect(tsBody.interval).toBe("day");
    expect(tsBody.points.length).toBeGreaterThan(0);

    const bd = await fetch(`${base}/metrics/breakdown?by=model`);
    const bdBody = (await bd.json()) as { rows: Array<{ key: string }> };
    expect(bdBody.rows.map((r) => r.key)).toContain("claude-opus-4-8");
  });

  it("rejects unknown breakdown dimensions", async () => {
    const res = await fetch(`${base}/metrics/breakdown?by=nope`);
    expect(res.status).toBe(400);
  });

  it("manages budgets", async () => {
    const create = await fetch(`${base}/budgets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "chat-app", period: "monthly", limitUsd: 500 }),
    });
    expect(create.status).toBe(201);
    const body = (await create.json()) as { budgets: Array<{ id: number; project: string; spendUsd: number }> };
    const budget = body.budgets.find((b) => b.project === "chat-app");
    expect(budget).toBeDefined();
    expect(budget!.spendUsd).toBeGreaterThan(0);

    const del = await fetch(`${base}/budgets/${budget!.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
  });

  it("exposes and overrides pricing", async () => {
    const list = await fetch(`${base}/pricing`);
    const models = ((await list.json()) as { models: Record<string, unknown> }).models;
    expect(models["claude-opus-4-8"]).toBeDefined();

    const put = await fetch(`${base}/pricing/custom-model`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inputPerMTok: 1.5, outputPerMTok: 6 }),
    });
    expect(put.status).toBe(200);
    const updated = await fetch(`${base}/pricing`);
    const updatedModels = ((await updated.json()) as { models: Record<string, { inputPerMTok: number }> }).models;
    expect(updatedModels["custom-model"].inputPerMTok).toBe(1.5);
  });

  it("serves recommendations", async () => {
    const res = await fetch(`${base}/recommendations`);
    expect(res.status).toBe(200);
    expect(Array.isArray(((await res.json()) as { recommendations: unknown[] }).recommendations)).toBe(true);
  });
});

describe("API auth", () => {
  it("enforces x-api-key when configured", async () => {
    const app = createApp({ db: memDb(), apiKey: "secret" });
    const authServer: Server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const authBase = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}/api/v1`;
    try {
      expect((await fetch(`${authBase}/health`)).status).toBe(200); // health stays open
      expect((await fetch(`${authBase}/metrics/summary`)).status).toBe(401);
      expect(
        (await fetch(`${authBase}/metrics/summary`, { headers: { "x-api-key": "secret" } })).status,
      ).toBe(200);
    } finally {
      authServer.close();
    }
  });
});
