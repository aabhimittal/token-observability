import { useMemo, useRef, useState } from "react";
import type { TimeseriesPoint } from "../types";
import { dateLabel } from "../format";

interface Props {
  points: TimeseriesPoint[];
  value: (p: TimeseriesPoint) => number;
  formatValue: (n: number) => string;
  seriesName: string;
  /** bucket -> anomaly direction; marked on the line and named in the tooltip */
  anomalies?: Map<string, "spike" | "drop">;
}

/**
 * Status colors, not a categorical slot — an anomaly is a state of a day, not
 * another series. They are always paired with the legend chip and the tooltip
 * row below, so the marker never carries the meaning by color alone.
 */
const ANOMALY_COLOR: Record<"spike" | "drop", string> = {
  spike: "var(--status-critical)",
  drop: "var(--status-serious)",
};

const W = 640;
const H = 220;
const M = { top: 14, right: 16, bottom: 26, left: 48 };

function niceTicks(max: number): number[] {
  if (max <= 0) return [0];
  const step = 10 ** Math.floor(Math.log10(max));
  const norm = max / step;
  const unit = norm <= 2 ? step / 2 : norm <= 5 ? step : step * 2;
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += unit) ticks.push(v);
  return ticks;
}

export function TimeSeriesChart({ points, value, formatValue, seriesName, anomalies }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  const { xs, ys, maxY, path, areaPath, ticks } = useMemo(() => {
    const values = points.map(value);
    const maxRaw = Math.max(...values, 0);
    const ticks = niceTicks(maxRaw);
    const maxY = Math.max(ticks[ticks.length - 1] ?? 0, maxRaw) || 1;
    const innerW = W - M.left - M.right;
    const innerH = H - M.top - M.bottom;
    const xs = points.map((_, i) =>
      points.length === 1 ? M.left + innerW / 2 : M.left + (i / (points.length - 1)) * innerW,
    );
    const ys = values.map((v) => M.top + innerH - (v / maxY) * innerH);
    const path = xs.map((x, i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${ys[i].toFixed(1)}`).join("");
    const baseline = M.top + innerH;
    const areaPath = points.length > 1 ? `${path}L${xs[xs.length - 1]},${baseline}L${xs[0]},${baseline}Z` : "";
    return { xs, ys, maxY, path, areaPath, ticks };
  }, [points, value]);

  if (points.length === 0) {
    return <div className="empty">No data in this window.</div>;
  }

  const baseline = H - M.bottom;
  const innerH = H - M.top - M.bottom;
  const labelEvery = Math.max(1, Math.ceil(points.length / 7));

  function onPointerMove(e: React.PointerEvent) {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < xs.length; i++) {
      const d = Math.abs(xs[i] - px);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    setHover(best);
  }

  const h = hover;
  const tooltipLeftPct = h != null ? (xs[h] / W) * 100 : 0;
  const flip = h != null && xs[h] > W * 0.7;

  return (
    <div
      className="chart-wrap"
      ref={wrapRef}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setHover(null)}
    >
      <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={seriesName}>
        {/* hairline gridlines + rounded y ticks */}
        {ticks.map((t) => {
          const y = M.top + innerH - (t / maxY) * innerH;
          return (
            <g key={t}>
              <line x1={M.left} x2={W - M.right} y1={y} y2={y} stroke="var(--grid)" strokeWidth={1} />
              <text x={M.left - 8} y={y + 3.5} textAnchor="end" fontSize={10} fill="var(--text-muted)">
                {formatValue(t)}
              </text>
            </g>
          );
        })}
        <line x1={M.left} x2={W - M.right} y1={baseline} y2={baseline} stroke="var(--baseline)" strokeWidth={1} />
        {/* x labels, sparse */}
        {points.map((p, i) =>
          i % labelEvery === 0 ? (
            <text key={p.bucket} x={xs[i]} y={H - 8} textAnchor="middle" fontSize={10} fill="var(--text-muted)">
              {dateLabel(p.bucket)}
            </text>
          ) : null,
        )}
        {/* area wash + 2px line */}
        {areaPath && <path d={areaPath} fill="var(--series-1)" opacity={0.1} />}
        <path d={path} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {/* end marker with surface ring */}
        <circle cx={xs[xs.length - 1]} cy={ys[ys.length - 1]} r={6} fill="var(--surface-1)" />
        <circle cx={xs[xs.length - 1]} cy={ys[ys.length - 1]} r={4} fill="var(--series-1)" />
        {/* anomalous days: 10px marker on a 2px surface ring */}
        {anomalies &&
          points.map((p, i) => {
            const direction = anomalies.get(p.bucket);
            if (!direction) return null;
            return (
              <g key={`anomaly-${p.bucket}`}>
                <circle cx={xs[i]} cy={ys[i]} r={7} fill="var(--surface-1)" />
                <circle cx={xs[i]} cy={ys[i]} r={5} fill={ANOMALY_COLOR[direction]} />
              </g>
            );
          })}
        {/* crosshair */}
        {h != null && (
          <g>
            <line x1={xs[h]} x2={xs[h]} y1={M.top} y2={baseline} stroke="var(--baseline)" strokeWidth={1} />
            <circle cx={xs[h]} cy={ys[h]} r={6} fill="var(--surface-1)" />
            <circle
              cx={xs[h]}
              cy={ys[h]}
              r={4}
              fill={
                anomalies?.get(points[h].bucket)
                  ? ANOMALY_COLOR[anomalies.get(points[h].bucket)!]
                  : "var(--series-1)"
              }
            />
          </g>
        )}
      </svg>
      {h != null && (
        <div
          className="tooltip"
          style={{
            left: `${tooltipLeftPct}%`,
            top: 10,
            transform: flip ? "translateX(calc(-100% - 12px))" : "translateX(12px)",
          }}
        >
          <div className="t-label">{dateLabel(points[h].bucket)}</div>
          <div className="t-row">
            <span className="t-key" />
            <span className="t-value">{formatValue(value(points[h]))}</span>
            <span className="t-series">{seriesName}</span>
          </div>
          <div className="t-row">
            <span className="t-key" style={{ background: "transparent" }} />
            <span className="t-series">{points[h].events.toLocaleString()} calls</span>
          </div>
          {anomalies?.get(points[h].bucket) && (
            <div className="t-row">
              <span
                className="t-key"
                style={{ background: ANOMALY_COLOR[anomalies.get(points[h].bucket)!] }}
              />
              <span className="t-series">
                {anomalies.get(points[h].bucket) === "spike" ? "Cost spike" : "Sharp drop"}
              </span>
            </div>
          )}
        </div>
      )}
      {anomalies && anomalies.size > 0 && (
        <div className="legend" role="list" aria-label="Chart annotations">
          <span className="legend-item" role="listitem">
            <span
              className="legend-dot"
              style={{ background: "var(--status-critical)" }}
              aria-hidden="true"
            />
            Cost spike
          </span>
          <span className="legend-item" role="listitem">
            <span
              className="legend-dot"
              style={{ background: "var(--status-serious)" }}
              aria-hidden="true"
            />
            Sharp drop
          </span>
        </div>
      )}
    </div>
  );
}
