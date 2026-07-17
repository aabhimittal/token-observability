export function compact(n: number): string {
  if (!Number.isFinite(n)) return "–";
  if (Math.abs(n) >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

export function usd(n: number): string {
  if (!Number.isFinite(n)) return "–";
  if (Math.abs(n) >= 10_000) return `$${(n / 1e3).toFixed(1)}K`;
  if (Math.abs(n) >= 100) return `$${n.toFixed(0)}`;
  return `$${n.toFixed(2)}`;
}

export function ms(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "–";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.round(n)}ms`;
}

export function pct(n: number): string {
  return `${(n * 100).toFixed(0)}%`;
}

export function deltaPct(current: number, previous: number | undefined | null): number | null {
  if (previous == null || previous === 0) return null;
  return (current - previous) / previous;
}

export function dateLabel(bucket: string): string {
  const d = new Date(`${bucket}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
