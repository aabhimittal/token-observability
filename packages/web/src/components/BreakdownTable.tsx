import type { BreakdownRow } from "../types";
import { compact, ms, usd } from "../format";

interface Props {
  rows: BreakdownRow[];
  dimension: string;
}

/**
 * Model/project breakdown: a table with an inline single-hue bar per row.
 * Identity is carried by the row label; the bar encodes cost magnitude.
 */
export function BreakdownTable({ rows, dimension }: Props) {
  if (rows.length === 0) return <div className="empty">No data in this window.</div>;
  const maxCost = Math.max(...rows.map((r) => r.costUsd), 0) || 1;

  return (
    <table className="bars-table">
      <thead>
        <tr>
          <th>{dimension}</th>
          <th style={{ width: "30%" }}>Cost</th>
          <th className="num">Calls</th>
          <th className="num">Tokens</th>
          <th className="num">Avg latency</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const frac = r.costUsd / maxCost;
          const barW = Math.max(frac * 100, 0.5);
          return (
            <tr key={r.key}>
              <td>{r.key || "(none)"}</td>
              <td>
                <div className="bar-cell">
                  <svg className="bar-track" viewBox="0 0 100 14" preserveAspectRatio="none" aria-hidden="true">
                    {/* 14px-thick bar, 3px rounded data-end, square at the baseline */}
                    <path
                      className="data"
                      fill="var(--series-1)"
                      d={`M0,0 H${Math.max(barW - 3, 0.3)} Q${barW},0 ${barW},3 V11 Q${barW},14 ${Math.max(barW - 3, 0.3)},14 H0 Z`}
                    />
                  </svg>
                  <span style={{ fontVariantNumeric: "tabular-nums", minWidth: 52, textAlign: "right" }}>
                    {usd(r.costUsd)}
                  </span>
                </div>
              </td>
              <td className="num">{compact(r.events)}</td>
              <td className="num">{compact(r.totalTokens)}</td>
              <td className="num">{ms(r.avgLatencyMs)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
