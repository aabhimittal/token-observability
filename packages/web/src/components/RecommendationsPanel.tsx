import type { Recommendation, Severity } from "../types";
import { usd } from "../format";

const BADGE: Record<Severity, { icon: string; label: string }> = {
  critical: { icon: "⛔", label: "Critical" },
  warning: { icon: "⚠", label: "Warning" },
  info: { icon: "💡", label: "Tip" },
};

export function RecommendationsPanel({ recommendations }: { recommendations: Recommendation[] }) {
  if (recommendations.length === 0) {
    return <div className="empty">No optimization findings for this window — looking good.</div>;
  }
  return (
    <div>
      {recommendations.map((r) => {
        const badge = BADGE[r.severity];
        return (
          <div className="rec" key={r.id}>
            <span className={`badge ${r.severity}`}>
              <span aria-hidden="true">{badge.icon}</span>
              {badge.label}
            </span>
            <div>
              <div className="rec-title">{r.title}</div>
              <div className="rec-desc">{r.description}</div>
              {r.estimatedMonthlySavingsUsd != null && r.estimatedMonthlySavingsUsd > 0 && (
                <div className="rec-savings">≈ {usd(r.estimatedMonthlySavingsUsd)}/month potential savings</div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
