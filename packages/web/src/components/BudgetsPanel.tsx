import type { AlertHistoryRow, BudgetStatus } from "../types";
import { pct, usd } from "../format";

export function RecentAlerts({ alerts }: { alerts: AlertHistoryRow[] }) {
  if (alerts.length === 0) return null;
  return (
    <div className="recent-alerts">
      <div className="ra-title">Recent alerts</div>
      {alerts.map((a) => (
        <div className="ra-row" key={a.id}>
          <span className={`badge ${a.severity}`}>
            <span aria-hidden="true">{a.severity === "critical" ? "⛔" : "⚠"}</span>
            {a.severity === "critical" ? "Critical" : "Warning"}
          </span>
          <span className="ra-text">
            {a.project} {a.period} budget — {usd(a.spendUsd)} of {usd(a.limitUsd)}
            {a.delivered ? " · webhook sent" : ""}
          </span>
          <span className="ra-time">{new Date(a.createdAt).toLocaleDateString()}</span>
        </div>
      ))}
    </div>
  );
}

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
            <div className="b-runway">
              {b.forecast.burnRateUsdPerDay > 0 ? (
                <>
                  {usd(b.forecast.burnRateUsdPerDay)}/day burn rate
                  {b.forecast.exhaustsThisPeriod && b.forecast.exhaustionDate ? (
                    <>
                      {" · "}
                      <strong>
                        {b.utilization >= 1
                          ? "budget already exhausted"
                          : `runs out ${b.forecast.exhaustionDate.slice(0, 10)}`}
                      </strong>
                    </>
                  ) : (
                    " · stays within budget this period"
                  )}
                </>
              ) : (
                "No recent spend"
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
