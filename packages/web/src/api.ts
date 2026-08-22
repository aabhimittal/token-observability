import type {
  AlertHistoryRow,
  Anomaly,
  BreakdownRow,
  BudgetStatus,
  Recommendation,
  Summary,
  TimeseriesPoint,
} from "./types";

export interface QueryFilters {
  project?: string;
  days: number;
}

function qs(f: QueryFilters, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ days: String(f.days), ...extra });
  if (f.project) params.set("project", f.project);
  return params.toString();
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

export const api = {
  summary: (f: QueryFilters) => get<Summary>(`/api/v1/metrics/summary?${qs(f)}`),
  timeseries: (f: QueryFilters) =>
    get<{ points: TimeseriesPoint[] }>(`/api/v1/metrics/timeseries?${qs(f, { interval: "day" })}`),
  breakdown: (f: QueryFilters, by: string, orderBy: "cost" | "tokens" = "cost") =>
    get<{ rows: BreakdownRow[] }>(`/api/v1/metrics/breakdown?${qs(f, { by, orderBy })}`),
  alertHistory: () => get<{ alerts: AlertHistoryRow[] }>("/api/v1/alerts/history?limit=10"),
  anomalies: (f: QueryFilters) => get<{ anomalies: Anomaly[] }>(`/api/v1/anomalies?${qs(f)}`),
  recommendations: (f: QueryFilters) =>
    get<{ recommendations: Recommendation[] }>(`/api/v1/recommendations?${qs(f)}`),
  budgets: () => get<{ budgets: BudgetStatus[] }>("/api/v1/budgets"),
  projects: async (): Promise<string[]> => {
    const { rows } = await get<{ rows: BreakdownRow[] }>(
      "/api/v1/metrics/breakdown?by=project&days=90",
    );
    return rows.map((r) => r.key).sort();
  },
};
