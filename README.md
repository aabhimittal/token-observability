# TokenLens — LLM Token Observability & Optimization Platform

TokenLens is a fullstack platform for tracking, analyzing, and optimizing LLM token usage.
Instrument your LLM calls with a tiny SDK, and get a live dashboard of spend, tokens,
latency, and cache efficiency — plus an optimization engine that finds concrete savings:
uncached repeated prompts, premium models doing cheap work, bloated prompts, budget
overruns, and latency outliers.

```
┌──────────────┐   POST /api/v1/events   ┌────────────────────────────────┐
│ Your LLM app │ ──────────────────────► │  TokenLens server              │
│ +@tokenlens/ │                         │  Express + SQLite (node:sqlite)│
│  sdk         │                         │  • ingestion & pricing         │
└──────────────┘                         │  • analytics (summary,         │
                                         │    timeseries, breakdown)      │
        ┌────────────────────────────────│  • optimization engine         │
        │   React dashboard (Vite)       │  • budgets & alerts            │
        │   tiles · charts · recs        └────────────────────────────────┘
        └────────────────────────────────────────────────────────────────-┘
```

## Packages

| Package | Description |
|---|---|
| `@tokenlens/server` | Express API + SQLite storage (Node's built-in `node:sqlite`, zero native deps), analytics queries, pricing catalog, recommendation engine, budgets |
| `@tokenlens/web` | React (Vite) dashboard: stat tiles with period deltas, spend/token time series, cost-by-model breakdown, budget meters, recommendations — light & dark themes |
| `@tokenlens/sdk` | Zero-dependency instrumentation client: batched event recording, call timing, Anthropic usage mapping, prompt hashing |

## Quickstart

Requires **Node >= 22.5** (for the built-in SQLite module).

```bash
npm install
npm run build          # builds sdk, server, and web
npm run seed           # 30 days of demo traffic + 2 budgets (skips if db non-empty)
npm start              # serves API + dashboard on http://localhost:8787
```

Open http://localhost:8787 — the dashboard is served by the API server.

For development: `npm run dev:server` (API on :8787) and `npm run dev:web`
(Vite on :5173, proxying `/api`) in two terminals.

### Configuration

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `TOKENLENS_DB` | `tokenlens.db` | SQLite database path |
| `TOKENLENS_API_KEY` | *(unset)* | When set, all `/api/v1/*` routes (except `/health`) require it via `x-api-key` or `Authorization: Bearer` |

## Instrumenting your app

```ts
import { TokenLens, usageFromAnthropic, hashPrompt } from "@tokenlens/sdk";

const lens = new TokenLens({ baseUrl: "http://localhost:8787", project: "chat-app" });

const { result: message } = await lens.track(
  {
    model: "claude-opus-4-8",
    provider: "anthropic",
    operation: "chat",
    promptHash: hashPrompt(systemPrompt), // enables cache-opportunity detection
  },
  () => anthropic.messages.create({ model: "claude-opus-4-8", max_tokens: 16000, messages }),
  (m) => usageFromAnthropic(m.usage),
);

await lens.flush(); // before process exit
```

Or POST events directly:

```bash
curl -X POST http://localhost:8787/api/v1/events \
  -H 'content-type: application/json' \
  -d '{"project":"chat-app","model":"claude-opus-4-8","promptTokens":1200,"completionTokens":300,"latencyMs":2100}'
```

Cost is computed server-side from the pricing catalog when `costUsd` is omitted
(cache reads bill at 0.1x input, cache writes at 1.25x by default).

## API

All routes are under `/api/v1`.

| Route | Description |
|---|---|
| `GET /health` | Liveness check |
| `POST /events` | Ingest one event or `{ "events": [...] }` (max 1000/batch) |
| `GET /events?limit&offset` | Recent raw events |
| `GET /metrics/summary?days=30&project=` | Totals + cache hit rate, with previous-window comparison |
| `GET /metrics/timeseries?interval=day\|hour` | Bucketed events/tokens/cost |
| `GET /metrics/breakdown?by=model\|project\|provider\|operation\|user_id` | Grouped totals, ordered by cost |
| `GET /recommendations` | Optimization findings (see below) |
| `GET /pricing` · `PUT /pricing/:model` | View catalog / register custom per-MTok pricing |
| `GET /budgets` · `POST /budgets` · `DELETE /budgets/:id` | Budgets with live spend + projection |

Common query filters: `project`, `model`, `provider`, `operation`, `from`, `to`, `days`.

## The optimization engine

`GET /api/v1/recommendations` analyzes the window (default: last 30 days) and returns
ranked findings with estimated monthly savings:

- **cache-opportunity** — identical prompts (matched by `promptHash`, >=1K tokens, >=3 hits)
  repeatedly sent with zero cache reads; savings assume repeat prefixes at ~10% of input price.
- **model-rightsizing** — premium models averaging very short completions (classification-shaped
  work); savings computed against the next cheaper tier's actual pricing.
- **prompt-bloat** — operations whose prompts average >=4K tokens and >=10x their completions;
  savings assume a 30% prompt-token reduction.
- **budget-risk** — spend projected past 85% of a configured budget (warning) or already
  over it (critical).
- **latency-outlier** — models whose p95 latency is >=4x their median and >10s.

## Testing

```bash
npm test   # 31 vitest tests: pricing, analytics, recommendation engine, HTTP API, auth
```

## Notes & limitations

- SQLite keeps the platform dependency-free and easily embeddable; for very high ingest
  volumes, front it with a queue or swap the storage layer (`packages/server/src/db.ts`).
- The built-in pricing catalog covers current Anthropic models; register other providers'
  models via `PUT /api/v1/pricing/:model`. Unknown models fall back to a default rate.
- `node:sqlite` is flagged experimental by Node — it prints a startup warning; the API
  used here (`DatabaseSync`) has been stable since Node 22.5.
