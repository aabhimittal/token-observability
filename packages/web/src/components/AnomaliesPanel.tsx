import type { Anomaly } from "../types";
import { usd } from "../format";

/**
 * Detected spend anomalies. Status is carried by an icon + word as well as
 * colour, and the exact figures sit in the row — the panel doubles as the
 * table view for the markers on the spend chart.
 */
export function AnomaliesPanel({ anomalies }: { anomalies: Anomaly[] }) {
  if (anomalies.length === 0) {
    return <div className="empty">No unusual spend days in this window.</div>;
  }
  return (
    <div className="anomaly-list">
      {anomalies.map((a) => {
        const spike = a.direction === "spike";
        const top = a.contributors[0];
        return (
          <div className="anomaly" key={a.day}>
            <div className="anomaly-head">
              <span className={`badge ${spike ? "critical" : "warning"}`}>
                <span aria-hidden="true">{spike ? "▲" : "▼"}</span>
                {spike ? "Spike" : "Drop"}
              </span>
              <span className="anomaly-day">{a.day}</span>
              <span className="anomaly-cost">{usd(a.costUsd)}</span>
              <span className="anomaly-delta">
                {spike ? "+" : "−"}
                {usd(Math.abs(a.deltaUsd))} vs {usd(a.baselineUsd)} median
              </span>
            </div>
            {top && (
              <div className="anomaly-detail">
                Driven by <strong>{top.key || "(none)"}</strong> at {usd(top.costUsd)} (
                {Math.round(top.share * 100)}% of the swing)
                {a.robustZ != null && <> · robust z {a.robustZ.toFixed(1)}</>}
                {a.ratio != null && <> · {a.ratio.toFixed(1)}× median</>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
