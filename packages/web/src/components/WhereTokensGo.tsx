import { useState } from "react";
import type { BreakdownRow } from "../types";
import { compact } from "../format";
import { TOKEN_SERIES } from "../tokenSeries";
import { TokenLegend } from "./Legend";

export type TokenDimension = "project" | "operation" | "model";

interface Props {
  rows: BreakdownRow[];
  dimension: TokenDimension;
  onDimensionChange: (d: TokenDimension) => void;
}

const DIMENSIONS: Array<{ value: TokenDimension; label: string }> = [
  { value: "project", label: "By project" },
  { value: "operation", label: "By operation" },
  { value: "model", label: "By model" },
];

/**
 * "Where tokens go": per-key horizontal stacked bars showing token
 * composition (prompt / completion / cache read / cache write), sorted by
 * total tokens, with the exact values in table columns — the table doubles
 * as the accessibility relief for the lighter categorical hues.
 */
export function WhereTokensGo({ rows, dimension, onDimensionChange }: Props) {
  const [hover, setHover] = useState<{ row: string; series: string } | null>(null);
  const maxTotal = Math.max(...rows.map((r) => r.totalTokens), 0) || 1;

  return (
    <div>
      <div className="wtg-controls">
        <div className="range-group" role="group" aria-label="Breakdown dimension">
          {DIMENSIONS.map((d) => (
            <button
              key={d.value}
              aria-pressed={dimension === d.value}
              onClick={() => onDimensionChange(d.value)}
            >
              {d.label}
            </button>
          ))}
        </div>
        <TokenLegend />
      </div>
      {rows.length === 0 ? (
        <div className="empty">No data in this window.</div>
      ) : (
        <table className="bars-table wtg-table">
          <thead>
            <tr>
              <th>{dimension}</th>
              <th style={{ width: "38%" }}>Composition</th>
              <th className="num">Total</th>
              <th className="num">Prompt</th>
              <th className="num">Completion</th>
              <th className="num">Cache read</th>
              <th className="num">Cache write</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const rowFrac = r.totalTokens / maxTotal;
              const segs = TOKEN_SERIES.map((s) => ({ s, v: r[s.key] })).filter((x) => x.v > 0);
              const rowTotal = r.totalTokens || 1;
              let cursor = 0;
              return (
                <tr key={r.key}>
                  <td>{r.key || "(none)"}</td>
                  <td>
                    <svg
                      className="bar-track"
                      viewBox="0 0 100 14"
                      preserveAspectRatio="none"
                      aria-label={`${r.key} token composition`}
                    >
                      {segs.map((seg, j) => {
                        const w = (seg.v / rowTotal) * rowFrac * 100;
                        const x = cursor;
                        cursor += w;
                        // 2px-equivalent surface gap between segments (viewBox units).
                        const gap = j < segs.length - 1 ? 0.6 : 0;
                        const hovered = hover?.row === r.key && hover?.series === seg.s.key;
                        return (
                          <rect
                            key={seg.s.key}
                            x={x}
                            y={hovered ? 0 : 1}
                            width={Math.max(w - gap, 0.2)}
                            height={hovered ? 14 : 12}
                            fill={seg.s.cssVar}
                            onPointerEnter={() => setHover({ row: r.key, series: seg.s.key })}
                            onPointerLeave={() => setHover(null)}
                          >
                            <title>
                              {seg.s.label}: {compact(seg.v)} tokens
                            </title>
                          </rect>
                        );
                      })}
                    </svg>
                  </td>
                  <td className="num strong">{compact(r.totalTokens)}</td>
                  <td className="num">{compact(r.promptTokens)}</td>
                  <td className="num">{compact(r.completionTokens)}</td>
                  <td className="num">{compact(r.cacheReadTokens)}</td>
                  <td className="num">{compact(r.cacheWriteTokens)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
