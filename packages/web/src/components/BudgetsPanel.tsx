import type { BudgetStatus } from "../types";
import { pct, usd } from "../format";

export function BudgetsPanel({ budgets }: { budgets: BudgetStatus[] }) {
  if (budgets.length === 0) {
    return (
      <div className="empty">
        No budgets configured. POST /api/v1/budgets with {"{ project, period, limitUsd }"} to add one.
      </div>
    );
  }
  return (
    <div>
      {budgets.map((b) => {
        const fill = Math.min(b.utilization, 1);
        const cls = b.utilization >= 1 ? "over" : b.projectedUtilization >= 0.85 ? "warn" : "";
        return (
          <div className="budget" key={b.id}>
            <div className="b-head">
              <span className="b-name">
                {b.project} <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>({b.period})</span>
              </span>
              <span className="b-nums">
                {usd(b.spendUsd)} / {usd(b.limitUsd)}
              </span>
            </div>
            <div
              className={`meter ${cls}`}
              role="meter"
              aria-valuemin={0}
              aria-valuemax={b.limitUsd}
              aria-valuenow={b.spendUsd}
              aria-label={`${b.project} ${b.period} budget`}
            >
              <div className={`fill ${cls}`} style={{ width: `${fill * 100}%` }} />
            </div>
            <div className="b-projection">
              {pct(b.utilization)} used · projected {usd(b.projectedUsd)} ({pct(b.projectedUtilization)}) by period end
            </div>
          </div>
        );
      })}
    </div>
  );
}
