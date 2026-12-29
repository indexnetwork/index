import { pct, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { Card } from "./NetworkDashboardKit";

/**
 * The network read as a market for opportunities: each theme is a market with
 * people looking on one side and people the agents reached agreement with on
 * the other. Stages keep one name across the page: negotiations started,
 * agents agreed, at least one yes, both said yes.
 */

// ─── unmet demand ────────────────────────────────────────────

export function UnmetDemand({ themes }: { themes: NetworkDashboardTheme[] }) {
  const rows = [...themes].filter((t) => t.waiting > 0).sort((a, b) => b.waiting / b.intents - a.waiting / a.intents || b.waiting - a.waiting).slice(0, 6);
  return (
    <Card title="unmet demand" note="intents whose agents haven't agreed with anyone yet" full>
      {rows.length === 0 ? <p className="nd-empty">every intent has found at least one agreement.</p> : (
        <ul className="nd-bars">
          {rows.map((t) => (
            <li key={t.label} title={`${t.waiting} of ${t.intents} waiting, median ${t.medianWaitDays ?? 0} days, longest ${t.oldestWaitDays ?? 0} days`}>
              <span className="nd-bars-l">{t.label}</span>
              <span className="nd-bars-track"><span className="nd-bar" style={{ width: `${pct(t.waiting, t.intents)}%` }} /></span>
              <span className="nd-bars-n">{t.waiting} · {t.medianWaitDays ?? 0}d</span>
            </li>
          ))}
          <li className="nd-legend">bar: share waiting · number: waiting · median days</li>
        </ul>
      )}
    </Card>
  );
}
