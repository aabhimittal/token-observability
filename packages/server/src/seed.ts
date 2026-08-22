/**
 * Seeds the database with ~30 days of plausible demo traffic, shaped so the
 * dashboard and the optimization engine both have something to show:
 * repeated uncached prompts, a premium model doing short-completion work,
 * an operation with bloated prompts, latency outliers, and a tight budget.
 *
 * Usage: npm run seed [-- --db path/or/postgres/url]
 */
import { insertEvent } from "./db.js";
import { openStorage } from "./storage.js";
import { PricingCatalog } from "./pricing.js";

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(1093);
const randInt = (min: number, max: number) => Math.floor(rand() * (max - min + 1)) + min;
const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];

const dbArgIdx = process.argv.indexOf("--db");
const target = dbArgIdx > -1 ? process.argv[dbArgIdx + 1] : undefined;
const db = await openStorage(target);
const pricing = await new PricingCatalog(db).load();

const existing = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events");
if ((existing?.n ?? 0) > 0) {
  console.log(`Database already has ${existing!.n} events — skipping seed. Clear it to reseed.`);
  await db.close();
  process.exit(0);
}

const DAYS = 30;
const now = Date.now();
const users = Array.from({ length: 12 }, (_, i) => `user-${i + 1}`);

interface Profile {
  project: string;
  provider: string;
  model: string;
  operation: string;
  callsPerDay: [number, number];
  promptTokens: [number, number];
  completionTokens: [number, number];
  latencyMs: [number, number];
  /** fraction of calls that reuse one of a few fixed prompt hashes with no caching */
  repeatedPromptRate?: number;
  /** fraction of calls with a genuine cache hit */
  cacheHitRate?: number;
  /** fraction of calls with pathological latency */
  latencyOutlierRate?: number;
}

const profiles: Profile[] = [
  {
    // Interactive chat: healthy caching, medium prompts.
    project: "chat-app",
    provider: "anthropic",
    model: "claude-sonnet-5",
    operation: "chat",
    callsPerDay: [120, 200],
    promptTokens: [800, 3500],
    completionTokens: [150, 900],
    latencyMs: [900, 4000],
    cacheHitRate: 0.55,
    latencyOutlierRate: 0.04,
  },
  {
    // RAG pipeline re-sends an identical giant system prompt with zero caching.
    project: "rag-search",
    provider: "anthropic",
    model: "claude-sonnet-5",
    operation: "answer",
    callsPerDay: [60, 100],
    promptTokens: [6000, 14000],
    completionTokens: [200, 600],
    latencyMs: [1500, 6000],
    repeatedPromptRate: 0.7,
  },
  {
    // Premium model used for one-word classification -> right-sizing candidate.
    project: "support-triage",
    provider: "anthropic",
    model: "claude-opus-4-8",
    operation: "classify",
    callsPerDay: [80, 140],
    promptTokens: [400, 1200],
    completionTokens: [5, 40],
    latencyMs: [500, 1800],
  },
  {
    // Doc summarizer with bloated prompts relative to output.
    project: "doc-pipeline",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    operation: "summarize",
    callsPerDay: [30, 60],
    promptTokens: [8000, 20000],
    completionTokens: [120, 400],
    latencyMs: [1200, 5000],
  },
];

const repeatedHashes = ["rag-sys-a1b2c3", "rag-sys-d4e5f6", "rag-sys-778899"];

let inserted = 0;
await db.withTransaction(async () => {
  for (let day = DAYS - 1; day >= 0; day--) {
    const dayStart = now - day * 86_400_000;
    // Mild weekly rhythm: weekends ~60% of weekday volume.
    const weekday = new Date(dayStart).getUTCDay();
    const volumeFactor = weekday === 0 || weekday === 6 ? 0.6 : 1;

    // A deliberate incident 6 days ago: a runaway retry loop in the RAG
    // pipeline multiplies its traffic for one day, so the anomaly detector
    // and its contributor attribution have something real to find.
    const incidentFactor = day === 6 ? 9 : 1;

    for (const p of profiles) {
      const spiking = incidentFactor > 1 && p.project === "rag-search";
      const calls = Math.round(randInt(...p.callsPerDay) * volumeFactor * (spiking ? incidentFactor : 1));
      for (let i = 0; i < calls; i++) {
        const ts = new Date(dayStart + randInt(0, 86_399_000)).toISOString();
        let promptTokens = randInt(...p.promptTokens);
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let promptHash = "";

        if (p.repeatedPromptRate && rand() < p.repeatedPromptRate) {
          promptHash = pick(repeatedHashes);
          promptTokens = 9000 + randInt(-200, 200); // near-identical repeated prompt
        } else if (p.cacheHitRate && rand() < p.cacheHitRate) {
          cacheReadTokens = Math.round(promptTokens * (0.5 + rand() * 0.4));
          promptTokens -= cacheReadTokens;
          if (rand() < 0.15) cacheWriteTokens = randInt(500, 2000);
        }

        const completionTokens = randInt(...p.completionTokens);
        let latencyMs = randInt(...p.latencyMs);
        if (p.latencyOutlierRate && rand() < p.latencyOutlierRate) {
          latencyMs = randInt(15_000, 45_000);
        }

        await insertEvent(db, {
          ts,
          project: p.project,
          provider: p.provider,
          model: p.model,
          operation: p.operation,
          userId: pick(users),
          promptTokens,
          completionTokens,
          cacheReadTokens,
          cacheWriteTokens,
          latencyMs,
          promptHash,
          costUsd: pricing.cost(p.model, { promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens }),
        });
        inserted++;
      }
    }
  }
});

// A monthly budget sized so current spend projects past 85% -> budget-risk rec + warning alert.
const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
const monthSpend = await db.get<{ c: number | null }>(
  "SELECT SUM(cost_usd) AS c FROM events WHERE project = 'rag-search' AND ts >= ?",
  [monthStart],
);
const upsertBudget = `INSERT INTO budgets (project, period, limit_usd, created_at) VALUES (?, ?, ?, ?)
   ON CONFLICT (project, period) DO UPDATE SET limit_usd = EXCLUDED.limit_usd`;
await db.run(upsertBudget, [
  "rag-search",
  "monthly",
  Math.max(Math.round((monthSpend?.c ?? 10) * 1.1), 5),
  new Date().toISOString(),
]);
await db.run(upsertBudget, ["chat-app", "monthly", 2000, new Date().toISOString()]);

console.log(`Seeded ${inserted} events over ${DAYS} days into ${db.dialect} backend (+2 budgets).`);
await db.close();
