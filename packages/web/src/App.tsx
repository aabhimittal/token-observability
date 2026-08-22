import { useEffect, useState } from "react";
import { api, type QueryFilters } from "./api";
import type {
  AlertHistoryRow,
  Anomaly,
  BreakdownRow,
  BudgetStatus,
  Recommendation,
  Summary,
  TimeseriesPoint,
} from "./types";
import { StatTile } from "./components/StatTile";
import { TimeSeriesChart } from "./components/TimeSeriesChart";
import { BreakdownTable } from "./components/BreakdownTable";
import { RecommendationsPanel } from "./components/RecommendationsPanel";
import { BudgetsPanel, RecentAlerts } from "./components/BudgetsPanel";
import { AnomaliesPanel } from "./components/AnomaliesPanel";
import { TokenCompositionChart } from "./components/TokenCompositionChart";
import { WhereTokensGo, type TokenDimension } from "./components/WhereTokensGo";
import { compact, ms, pct, usd } from "./format";

const RANGES = [
  { days: 7, label: "7d" },
  { days: 30, label: "30d" },
  { days: 90, label: "90d" },
];

interface Data {
  summary: Summary;
  points: TimeseriesPoint[];
  models: BreakdownRow[];
  tokensBy: BreakdownRow[];
  recommendations: Recommendation[];
  budgets: BudgetStatus[];
  alerts: AlertHistoryRow[];
  anomalies: Anomaly[];
}

export default function App() {
  const [days, setDays] = useState(30);
  const [project, setProject] = useState<string>("");
  const [tokenDim, setTokenDim] = useState<TokenDimension>("project");
  const [projects, setProjects] = useState<string[]>([]);
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.projects().then(setProjects).catch(() => setProjects([]));
  }, []);

  useEffect(() => {
    const f: QueryFilters = { days, project: project || undefined };
    let cancelled = false;
    setLoading(true);
    Promise.all([
      api.summary(f),
      api.timeseries(f),
      api.breakdown(f, "model"),
      api.breakdown(f, tokenDim, "tokens"),
      api.recommendations(f),
      api.budgets(),
      api.alertHistory().catch(() => ({ alerts: [] as AlertHistoryRow[] })),
      api.anomalies(f).catch(() => ({ anomalies: [] as Anomaly[] })),
    ])
      .then(([summary, ts, bd, tokensBy, recs, budgets, alerts, anomalies]) => {
        if (cancelled) return;
        setData({
          summary,
          points: ts.points,
          models: bd.rows,
          tokensBy: tokensBy.rows,
          recommendations: recs.recommendations,
          budgets: budgets.budgets,
          alerts: alerts.alerts,
          anomalies: anomalies.anomalies,
        });
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, project, tokenDim]);

  const s = data?.summary.current;
  const prev = data?.summary.previous;

  return (
    <div className="layout">
      <div className="masthead">
        <h1>TokenLens</h1>
        <span className="tagline">LLM token observability &amp; optimization</span>
      </div>

      <div className="filters">
        <div className="range-group" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button key={r.days} aria-pressed={r.days === days} onClick={() => setDays(r.days)}>
              Last {r.label}
            </button>
          ))}
        </div>
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="error-banner">
          Could not reach the TokenLens API ({error}). Is the server running on port 8787?
        </div>
      )}

      <div className={loading && data ? "stale" : undefined}>
        <div className="grid-tiles">
          <StatTile
            label="Total spend"
            value={s ? usd(s.costUsd) : "–"}
            current={s?.costUsd}
            previous={prev?.costUsd}
          />
          <StatTile
            label="Tokens"
            value={s ? compact(s.totalTokens) : "–"}
            current={s?.totalTokens}
            previous={prev?.totalTokens}
          />
          <StatTile
            label="API calls"
            value={s ? compact(s.events) : "–"}
            current={s?.events}
            previous={prev?.events}
          />
          <StatTile
            label="Avg latency"
            value={s ? ms(s.avgLatencyMs) : "–"}
            current={s?.avgLatencyMs ?? undefined}
            previous={prev?.avgLatencyMs}
          />
          <StatTile
            label="Cache hit rate"
            value={s ? pct(s.cacheHitRate) : "–"}
            current={s?.cacheHitRate}
            previous={prev?.cacheHitRate}
            upIsGood
          />
        </div>

        <div className="grid-two">
          <div className="card">
            <h2>Spend per day</h2>
            <TimeSeriesChart
              points={data?.points ?? []}
              value={(p) => p.costUsd}
              formatValue={usd}
              seriesName="Spend"
              anomalies={new Map((data?.anomalies ?? []).map((a) => [a.day, a.direction]))}
            />
          </div>
          <div className="card">
            <h2>Token composition per day</h2>
            <TokenCompositionChart points={data?.points ?? []} />
          </div>
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <h2>Cost anomalies</h2>
          <AnomaliesPanel anomalies={data?.anomalies ?? []} />
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <h2>Where tokens go</h2>
          <WhereTokensGo rows={data?.tokensBy ?? []} dimension={tokenDim} onDimensionChange={setTokenDim} />
        </div>

        <div className="grid-two">
          <div className="card">
            <h2>Cost by model</h2>
            <BreakdownTable rows={data?.models ?? []} dimension="Model" />
          </div>
          <div className="card">
            <h2>Budgets</h2>
            <BudgetsPanel budgets={data?.budgets ?? []} />
            <RecentAlerts alerts={data?.alerts ?? []} />
          </div>
        </div>

        <div className="card">
          <h2>Optimization recommendations</h2>
          <RecommendationsPanel recommendations={data?.recommendations ?? []} />
        </div>
      </div>
    </div>
  );
}
