# TokenLens — LLM Token Observability & Optimization Platform

TokenLens is a fullstack platform for tracking, analyzing, and optimizing LLM token usage.
Instrument your LLM calls with a tiny SDK, and get a live dashboard of spend, tokens,
latency, and cache efficiency — plus an optimization engine that finds concrete savings:
uncached repeated prompts, premium models doing cheap work, bloated prompts, budget
overruns, latency outliers, and unexplained cost spikes.

```
┌──────────────┐   POST /api/v1/events   ┌────────────────────────────────┐
│ Your LLM app │ ──────────────────────► │  TokenLens server              │
│ +@tokenlens/ │   (batched, idempotent) │  Express · SQLite or Postgres  │
│  sdk         │                         │  • ingestion & pricing         │
└──────────────┘                         │  • analytics + rollups         │
                                         │  • optimization & anomalies    │
        ┌────────────────────────────────│  • budgets, forecast, alerts   │
        │   React dashboard (Vite)       │  • /metrics (Prometheus) ──────┼──► scraper
        │   tiles · charts · recs        └────────────────┬───────────────┘
        └─────────────────────────────────────────────────┼──► signed webhooks
                                                          ▼   (Slack / ops)
```

## Packages

| Package | Description |
|---|---|
| `@tokenlens/server` | Express API with pluggable storage (SQLite via Node's built-in `node:sqlite`, or PostgreSQL via `pg`), versioned migrations, idempotent ingestion, analytics queries, pricing catalog, recommendation + anomaly engine, budget forecasting, routed webhook alerting, retention rollups, and a Prometheus endpoint |
| `@tokenlens/web` | React (Vite) dashboard: stat tiles with period deltas, spend time series with anomaly markers, daily token-composition stack, "where tokens go" breakdown, cost anomalies, cost-by-model, budget meters with burn-rate runway, recent alerts, recommendations — light & dark themes |
| `@tokenlens/sdk` | Zero-dependency instrumentation client: batched event recording with idempotency keys, bounded buffering, call timing, Anthropic usage mapping, prompt hashing |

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
| `TOKENLENS_DATABASE_URL` | *(unset)* | `postgres://user:pass@host:5432/db` selects the PostgreSQL backend |
| `TOKENLENS_DB` | `tokenlens.db` | SQLite database path (used when no Postgres URL is set) |
| `TOKENLENS_API_KEY` | *(unset)* | When set, all `/api/v1/*` routes (except `/health`) require it via `x-api-key` or `Authorization: Bearer` |
| `TOKENLENS_ALERT_INTERVAL_MS` | `60000` | Budget-alert evaluation interval; `0` disables the loop |
| `TOKENLENS_ALERT_WARN_AT` | `0.85` | Projected-utilization threshold that fires a warning alert |
| `TOKENLENS_ROLLUP_INTERVAL_MS` | `3600000` | Daily-rollup job interval; `0` disables the loop |
| `TOKENLENS_RETENTION_DAYS` | *(unset)* | Prune raw events older than this once they are rolled up; unset keeps raw events forever |

### Storage backends

The default is SQLite — zero dependencies, one file, ideal for a single node.
Set `TOKENLENS_DATABASE_URL` to a `postgres://` URL to run on PostgreSQL for
multi-instance deployments or larger retention windows. Both backends share
one schema and the exact same SQL surface; the Postgres path is covered by a
conformance test suite that runs against a real `postgres:16` service in CI
(`TEST_PG_URL` enables it locally).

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
| `GET /health` | Liveness check, storage backend, and rollup/prune state |
| `POST /events` | Ingest one event or `{ "events": [...] }` (max 1000/batch); returns `{ inserted, duplicates, ids }` |
| `GET /events?limit&offset` | Recent raw events |
| `GET /metrics/summary?days=30&project=` | Totals + cache hit rate, with previous-window comparison |
| `GET /metrics/timeseries?interval=day\|hour` | Bucketed events/tokens/cost |
| `GET /metrics/breakdown?by=model\|project\|provider\|operation\|user_id` | Grouped totals, ordered by cost |
| `GET /recommendations` | Optimization findings (see below) |
| `GET /anomalies?by=model&threshold=` | Spend days that deviate from the project's own baseline |
| `GET /pricing` · `PUT /pricing/:model` | View catalog / register custom per-MTok pricing |
| `GET /budgets` · `POST /budgets` · `DELETE /budgets/:id` | Budgets with live spend + projection |
| `GET /alerts/channels` · `POST /alerts/channels` · `DELETE /alerts/channels/:id` | Webhook endpoints for budget alerts (`{ url, secret?, minSeverity?, projectFilter?, format? }`; secrets are write-only) |
| `GET /alerts/history` | Alerts fired so far (per budget, per period, per severity) |
| `POST /alerts/check` | Evaluate budgets now and fire any newly crossed thresholds |
| `GET /maintenance/rollup` · `POST /maintenance/rollup` | Rollup/prune state; run the job with `{ retentionDays?, lookbackDays? }` |
| `GET /metrics` *(outside `/api/v1`)* | Prometheus exposition for TokenLens itself |

Common query filters: `project`, `model`, `provider`, `operation`, `from`, `to`, `days`.
Breakdown also accepts `orderBy=cost|tokens`.

## Budget alerts & webhooks

Register a webhook channel and TokenLens will POST a JSON alert the first time
each budget crosses a threshold in a period — **warning** when projected spend
reaches 85% of the limit (`TOKENLENS_ALERT_WARN_AT`), **critical** when actual
spend passes 100%. Each (budget, severity, period) fires exactly once,
enforced by a database unique constraint, so the evaluator is safe to run on
an interval and across restarts.

```bash
curl -X POST http://localhost:8787/api/v1/alerts/channels \
  -H 'content-type: application/json' \
  -d '{"url":"https://ops.example.com/hooks/tokenlens","secret":"shared-secret"}'
```

Payload:

```json
{
  "type": "budget.threshold",
  "severity": "warning",
  "project": "rag-search",
  "period": "monthly",
  "periodStart": "2026-07-01T00:00:00.000Z",
  "spendUsd": 40.81, "limitUsd": 47, "projectedUsd": 73.25,
  "utilization": 0.87, "projectedUtilization": 1.56,
  "burnRateUsdPerDay": 2.77, "exhaustionDate": "2026-07-22T03:19:06.608Z",
  "firedAt": "2026-07-18T06:32:44.709Z"
}
```

When a channel has a `secret`, the request carries
`x-tokenlens-signature: sha256=<hex>` — an HMAC-SHA256 of the raw body.
Verify it by recomputing the HMAC over the exact bytes received.

### Routing, retries, and formats

A channel accepts routing rules so a pager and a team channel can share one
budget without cross-posting:

| Field | Default | Effect |
|---|---|---|
| `minSeverity` | `warning` | `critical` suppresses warning-level alerts on that channel |
| `projectFilter` | `""` (all) | deliver only alerts for one project |
| `format` | `json` | `slack` renders a `{ text }` body for a Slack incoming webhook |

Delivery retries with exponential backoff on transport faults, `429`, and
`5xx`. A `4xx` is treated as a permanent rejection and is **not** retried —
a revoked URL will still be revoked in 250 ms. Attempt counts and the last
error are recorded on the alert so a silent misconfiguration is visible in
`GET /alerts/history`.

## Idempotent ingestion

SDK delivery is at-least-once: a flush whose response is lost gets retried,
and the server may already have committed it. Every event therefore carries a
generated `dedupeKey`, and a partial unique index makes a replay a no-op
instead of double-counted spend:

```bash
# same batch, sent twice
{"inserted":2,"duplicates":0,"ids":[11428,11429]}
{"inserted":0,"duplicates":2,"ids":[]}
```

Events sent without a key are never deduplicated against each other (the
index is partial on `dedupe_key <> ''`), so a caller that opts out with
`idempotency: false` keeps the old behaviour.

## Cost anomaly detection

`GET /api/v1/anomalies` finds spend days that break from the project's own
recent baseline. Spend series are spiky and often *contain* the outlier being
hunted, so mean/standard-deviation is the wrong tool — one 20x day inflates
sigma enough to hide itself. TokenLens uses the median and the median
absolute deviation instead:

```
z = 0.6745 * (x - median) / MAD        (Iglewicz & Hoaglin, |z| > 3.5)
```

Three properties that matter in production:

- **A constant baseline** makes MAD zero, which would divide by zero for every
  day. A ratio-vs-median rule takes over.
- **The current day is always partial**, so it is excluded from both the
  baseline and the results — otherwise every morning looks like an outage.
- **Each anomaly is attributed**: contributors are ranked by how far each
  model (or project/operation) sits above its *own* median, so the answer is
  "claude-sonnet-5 caused 98% of this" rather than just "spend went up".

## Retention rollups

Raw events are the source of truth, but a busy deployment accumulates them far
faster than anyone queries per-event detail. The rollup job aggregates complete
UTC days into `events_daily`, then optionally prunes raw events older than the
retention window:

```bash
curl -X POST http://localhost:8787/api/v1/maintenance/rollup \
  -H 'content-type: application/json' -d '{"retentionDays":30}'
```

Summary, daily timeseries, and breakdown queries transparently union rolled-up
days with raw ones, so **pruning does not change what those endpoints return** —
including weighted average latency. Two invariants keep it safe:

1. Only days strictly before today are rolled up.
2. Raw events are never pruned past the rolled-up frontier, however short the
   retention window is.

Two limits are deliberate: **hourly** timeseries and the recommendation engine
read raw events only, because sub-day resolution and per-event detail do not
survive pruning. Size the retention window to cover the recommendation lookback
you care about (30 days by default).

## Monitoring TokenLens itself

`GET /metrics` serves a Prometheus exposition — process counters (events
ingested, duplicates rejected, alerts fired, webhook deliveries and failures)
plus gauges sourced from the database (30-day spend and tokens, per-model
spend, budget utilization, burn rate, days to exhaustion). Scrapes are cached
for a few seconds so a tight interval cannot turn monitoring into load. The
endpoint sits behind `TOKENLENS_API_KEY` when one is set.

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
- **cost-anomaly** — days that break from the project's own baseline, with the model or
  project that drove the swing (see [Cost anomaly detection](#cost-anomaly-detection)).

Budget findings also carry a burn-rate forecast: an exponentially weighted daily rate over
recent complete days, the date the budget runs out at that rate, and whether that lands
inside the current period. EWMA tracks a step change in traffic far faster than a
period average, which is the difference between "you will overshoot" and "you have three
days left".

## Testing

```bash
npm test                                            # SQLite only
TEST_PG_URL=postgres://user@localhost:5432/db npm test   # + PostgreSQL conformance
```

231 vitest tests across pricing, analytics, the recommendation engine, anomaly
detection, forecasting, rollups and retention, idempotency, migrations, alert
routing/retry/signing, the Prometheus endpoint, the HTTP API, and auth.

A dedicated **industrial edge-case suite** runs its data-layer half against
*every* configured backend, because the dialects disagree in exactly the places
it probes:

| Area | What is asserted |
|---|---|
| Clock skew | future-dated events stay out of windowed queries but are not lost; anomaly baselines ignore them |
| Period boundaries | leap-year February, December→January rollover, and a projection one minute past midnight that must not extrapolate to five figures |
| Hostile identifiers | SQL-injection strings, unicode, emoji, wildcards, backslashes, and NUL bytes round-trip or fail cleanly; `%` never behaves as a pattern |
| Float behaviour | thousands of sub-cent costs summing accurately; billion-token counts staying exact; pg int8/numeric arriving as numbers, not strings |
| Division by zero | cache hit rate with no input, latency average with no samples, zero-burn budgets, all-zero-cost breakdown ordering |
| Concurrency | interleaved transactions, rollback leaving no partial rows, reads never observing a half-written transaction, concurrent inserts of one dedupe key |
| Payload limits | oversized batches, malformed JSON, `NaN`/`Infinity`/`1e999`, negative and fractional tokens, timestamps without a timezone |

Without `TEST_PG_URL` the PostgreSQL suites skip cleanly; CI provides a
`postgres:16` service container so both backends are exercised on every PR.

## Notes & limitations

- SQLite keeps the platform dependency-free and easily embeddable; switch to PostgreSQL
  with `TOKENLENS_DATABASE_URL` for multi-instance deployments. Schema changes go through
  the versioned migration list in `packages/server/src/storage.ts` and run on startup.
- Each driver holds a single connection and serializes statements against it, which keeps
  transactions correct but caps ingest throughput; front a very high-volume deployment
  with a queue, or extend the Postgres driver to a connection pool.
- The built-in pricing catalog covers current Anthropic models; register other providers'
  models via `PUT /api/v1/pricing/:model`. Unknown models fall back to a default rate.
- `node:sqlite` is flagged experimental by Node — it prints a startup warning; the API
  used here (`DatabaseSync`) has been stable since Node 22.5.
