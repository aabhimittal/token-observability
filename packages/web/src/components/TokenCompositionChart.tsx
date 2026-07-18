import { useMemo, useRef, useState } from "react";
import type { TimeseriesPoint } from "../types";
import { compact, dateLabel } from "../format";
import { TOKEN_SERIES } from "../tokenSeries";
import { TokenLegend } from "./Legend";

/**
 * Daily token composition: stacked columns of prompt / completion /
 * cache-read / cache-write tokens. Columns are <=24px wide, grow from a
 * square baseline with a 4px-rounded cap on the top segment, and stack
 * segments are separated by 2px surface gaps. Hovering a day shows every
 * series' value in one tooltip.
 */
const W = 640;
const H = 220;
const M = { top: 14, right: 16, bottom: 26, left: 48 };
const GAP = 2;

function niceTicks(max: number): number[] {
  if (max <= 0) return [0];
  const step = 10 ** Math.floor(Math.log10(max));
  const norm = max / step;
  const unit = norm <= 2 ? step / 2 : norm <= 5 ? step : step * 2;
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += unit) ticks.push(v);
  return ticks;
}

export function TokenCompositionChart({ points }: { points: TimeseriesPoint[] }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  const { ticks, maxY, slots } = useMemo(() => {
    const totals = points.map((p) => TOKEN_SERIES.reduce((a, s) => a + p[s.key], 0));
    const maxRaw = Math.max(...totals, 0);
    const ticks = niceTicks(maxRaw);
    const maxY = Math.max(ticks[ticks.length - 1] ?? 0, maxRaw) || 1;
    const innerW = W - M.left - M.right;
    const slotW = innerW / Math.max(points.length, 1);
    const barW = Math.min(24, Math.max(slotW * 0.6, 3));
    const slots = points.map((_, i) => ({
      x: M.left + slotW * i + (slotW - barW) / 2,
      cx: M.left + slotW * i + slotW / 2,
      barW,
    }));
    return { ticks, maxY, slots };
  }, [points]);

  if (points.length === 0) {
    return <div className="empty">No data in this window.</div>;
  }

  const innerH = H - M.top - M.bottom;
  const baseline = H - M.bottom;
  const labelEvery = Math.max(1, Math.ceil(points.length / 7));
  const scale = (v: number) => (v / maxY) * innerH;

  function onPointerMove(e: React.PointerEvent) {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    slots.forEach((s, i) => {
      const d = Math.abs(s.cx - px);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setHover(best);
  }

  const hp = hover != null ? points[hover] : null;
  const flip = hover != null && slots[hover].cx > W * 0.68;

  return (
    <div
      className="chart-wrap"
      ref={wrapRef}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setHover(null)}
    >
      <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Token composition per day">
        {ticks.map((t) => {
          const y = baseline - scale(t);
          return (
            <g key={t}>
              <line x1={M.left} x2={W - M.right} y1={y} y2={y} stroke="var(--grid)" strokeWidth={1} />
              <text x={M.left - 8} y={y + 3.5} textAnchor="end" fontSize={10} fill="var(--text-muted)">
                {compact(t)}
              </text>
            </g>
          );
        })}
        <line x1={M.left} x2={W - M.right} y1={baseline} y2={baseline} stroke="var(--baseline)" strokeWidth={1} />
        {points.map((p, i) =>
          i % labelEvery === 0 ? (
            <text key={p.bucket} x={slots[i].cx} y={H - 8} textAnchor="middle" fontSize={10} fill="var(--text-muted)">
              {dateLabel(p.bucket)}
            </text>
          ) : null,
        )}
        {points.map((p, i) => {
          const { x, barW } = slots[i];
          const segs = TOKEN_SERIES.map((s) => ({ s, v: p[s.key] })).filter((seg) => seg.v > 0);
          let yCursor = baseline;
          const dimmed = hover != null && hover !== i;
          return (
            <g key={p.bucket} opacity={dimmed ? 0.45 : 1}>
              {segs.map((seg, j) => {
                const hRaw = scale(seg.v);
                const isTop = j === segs.length - 1;
                // 2px surface gap between touching segments (not below the bottom one).
                const gapAbove = j < segs.length - 1 ? GAP : 0;
                const y1 = yCursor;
                yCursor -= hRaw;
                const h = Math.max(hRaw - gapAbove, 0.5);
                const yTop = y1 - h - 0; // segment top after reserving the gap
                const r = isTop ? Math.min(4, h / 2, seg.s ? 4 : 4) : 0;
                const path = isTop
                  ? `M${x},${y1} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${y1} Z`
                  : `M${x},${y1} V${yTop} H${x + barW} V${y1} Z`;
                return <path key={seg.s.key} d={path} fill={seg.s.cssVar} />;
              })}
            </g>
          );
        })}
      </svg>
      {hp != null && hover != null && (
        <div
          className="tooltip"
          style={{
            left: `${(slots[hover].cx / W) * 100}%`,
            top: 8,
            transform: flip ? "translateX(calc(-100% - 12px))" : "translateX(12px)",
          }}
        >
          <div className="t-label">{dateLabel(hp.bucket)}</div>
          {TOKEN_SERIES.map((s) => (
            <div className="t-row" key={s.key}>
              <span className="t-key" style={{ background: s.cssVar }} />
              <span className="t-value">{compact(hp[s.key])}</span>
              <span className="t-series">{s.label}</span>
            </div>
          ))}
          <div className="t-row t-total">
            <span className="t-key" style={{ background: "transparent" }} />
            <span className="t-value">{compact(TOKEN_SERIES.reduce((a, s) => a + hp[s.key], 0))}</span>
            <span className="t-series">Total</span>
          </div>
        </div>
      )}
      <TokenLegend />
    </div>
  );
}
