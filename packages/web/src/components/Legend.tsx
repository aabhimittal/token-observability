import { TOKEN_SERIES } from "../tokenSeries";

/** Shared legend for the token-composition views (rect swatches: area/bar marks). */
export function TokenLegend() {
  return (
    <div className="legend" role="list" aria-label="Token types">
      {TOKEN_SERIES.map((s) => (
        <span className="legend-item" role="listitem" key={s.key}>
          <span className="legend-swatch" style={{ background: s.cssVar }} aria-hidden="true" />
          {s.label}
        </span>
      ))}
    </div>
  );
}
