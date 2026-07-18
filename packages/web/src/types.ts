export interface SummaryTotals {
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number | null;
  cacheHitRate: number;
}

export interface Summary {
  current: SummaryTotals;
  previous: SummaryTotals | null;
}

export interface TimeseriesPoint {
  bucket: string;
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface BreakdownRow {
  key: string;
  events: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number | null;
}

export interface AlertHistoryRow {
  id: number;
  budgetId: number;
  project: string;
  period: string;
  severity: "warning" | "critical";
  periodStart: string;
  spendUsd: number;
  limitUsd: number;
  projectedUsd: number;
  delivered: boolean;
  createdAt: string;
}

export type Severity = "info" | "warning" | "critical";

export interface Recommendation {
  id: string;
  type: string;
  severity: Severity;
  title: string;
  description: string;
  estimatedMonthlySavingsUsd?: number;
  data: Record<string, unknown>;
}

export interface BudgetStatus {
  id: number;
  project: string;
  period: "daily" | "monthly";
  limitUsd: number;
  spendUsd: number;
  projectedUsd: number;
  utilization: number;
  projectedUtilization: number;
}
