import { fmtCount, type NetworkDashboardGap } from "@/lib/network-dashboard";
import { Card } from "./NetworkDashboardKit";

// ─── gaps ────────────────────────────────────────────────────

const people = (n: number) => `${fmtCount(n)} ${n === 1 ? "person" : "people"}`;
const offered = (n: number) => (n === 0 ? "nobody here offers it" : `${people(n)} here ${n === 1 ? "offers" : "offer"} it`);
const waited = (d: number) => (d < 1 ? "since today" : d === 1 ? "for a day" : `for ${d} days`);

/** What people still look for that nobody here has given them: whom to invite next. */
export function Gaps({ gaps }: { gaps: NetworkDashboardGap[] }) {
  const max = Math.max(1, ...gaps.map((g) => g.people));
  return (
    <Card title="still looking for" note="what people asked for that no one here has agreed to yet. invite people who fit." full>
      {gaps.length === 0 ? <p className="nd-empty">no gaps: every group of asks has found someone here.</p> : (
        <ul className="nd-gaps">
          {gaps.map((g) => (
            <li key={g.label}>
              <span className="nd-gaps-l">{g.label}</span>
              <span className="nd-bars-track"><span className="nd-bar" style={{ width: `${(g.people / max) * 100}%` }} /></span>
              <span className="nd-gaps-n"><b>{people(g.people)}</b> waiting {waited(g.medianWaitDays)}</span>
              <span className={g.offers === 0 ? "nd-gaps-o nd-gaps-o--none" : "nd-gaps-o"}>{offered(g.offers)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
