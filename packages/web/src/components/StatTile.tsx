import { deltaPct } from "../format";

interface Props {
  label: string;
  value: string;
  current?: number;
  previous?: number | null;
  /** whether an increase is good news (defaults false: cost-like metrics) */
  upIsGood?: boolean;
  deltaSuffix?: string;
}

export function StatTile({ label, value, current, previous, upIsGood = false, deltaSuffix = "vs prior period" }: Props) {
  const delta = current != null ? deltaPct(current, previous) : null;
  let deltaEl: React.ReactNode = null;
  if (delta != null && Number.isFinite(delta)) {
    const up = delta >= 0;
    const good = up === upIsGood;
    const arrow = up ? "↑" : "↓";
    deltaEl = (
      <div className="delta">
        <span className={good ? "dir-good" : "dir-bad"}>
          {arrow} {Math.abs(delta * 100).toFixed(0)}%
        </span>{" "}
        {deltaSuffix}
      </div>
    );
  }
  return (
    <div className="card tile">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {deltaEl}
    </div>
  );
}
