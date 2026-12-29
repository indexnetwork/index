import { Fragment, useMemo, useState } from "react";

import { fmtCount, fmtDuration, fmtMoney, pct, type NetworkDashboardFlow, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { Card, Trend } from "./NetworkDashboardKit";

/**
 * The network read as a market for opportunities: each theme is a market with
 * people looking on one side and people the agents reached agreement with on
 * the other. Stages keep one name across the page: negotiations started,
 * agents agreed, at least one yes, both said yes.
 */

const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }).toLowerCase();
const clearRate = (t: NetworkDashboardTheme) => (t.negotiations > 0 ? t.opportunities / t.negotiations : 0);
const fmtRate = (r: number) => (r === 0 ? "0%" : r < 0.001 ? "<0.1%" : `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`);
/** The period's last slice against the one before it. */
const momentum = (t: NetworkDashboardTheme) => (t.sliceIntents.at(-1) ?? 0) - (t.sliceIntents.at(-2) ?? 0);

// ─── market board ───────────────────────────────────────────────────────────

type SortKey = "people" | "supply" | "negotiations" | "opportunities" | "rate" | "fee" | "clear" | "momentum";

const COLUMNS: Array<{ key: SortKey; label: string; title: string }> = [
  { key: "people", label: "demand", title: "different people looking here, right now" },
  { key: "supply", label: "supply", title: "different people the agents reached agreement with in the period" },
  { key: "negotiations", label: "negotiations", title: "negotiations started in the period" },
  { key: "opportunities", label: "both said yes", title: "opportunities where both people said yes in the period" },
  { key: "rate", label: "yes rate", title: "share of negotiations started in the period that both people said yes to" },
  { key: "fee", label: "fee / both yes", title: "discovery fees per opportunity where both people said yes, in the period" },
  { key: "clear", label: "first agreement", title: "median time from writing an intent (in the period) to its agents' first agreement" },
  { key: "momentum", label: "trend", title: "new intents across the period in eight slices; arrow is the last slice vs the one before" },
];

function sortValue(t: NetworkDashboardTheme, key: SortKey): number {
  switch (key) {
    case "rate": return clearRate(t);
    case "fee": return t.opportunities > 0 ? t.feesCents / t.opportunities : Infinity;
    case "clear": return t.medianClearSeconds ?? Infinity;
    case "momentum": return momentum(t);
    default: return t[key];
  }
}

export function MarketBoard({ themes, flows, phrase, slices }: { themes: NetworkDashboardTheme[]; flows: NetworkDashboardFlow[]; phrase: string; slices: string[] }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "people", desc: true });
  const [open, setOpen] = useState<string | null>(null);
  const rows = useMemo(() => {
    const ascFirst = sort.key === "fee" || sort.key === "clear";
    return themes.map((t, i) => ({ t, i })).sort((a, b) => {
      const d = sortValue(a.t, sort.key) - sortValue(b.t, sort.key);
      return (sort.desc !== ascFirst ? -d : d) || b.t.people - a.t.people;
    });
  }, [themes, sort]);
  const maxSide = Math.max(1, ...themes.flatMap((t) => [t.people, t.supply]));
  return (
    <Card title={`market board · ${phrase}`} note="each theme is a market: people looking on one side, people the agents reached agreement with on the other. click a row for its order book." full>
      <div className="nd-board-wrap">
        <table className="nd-board">
          <thead>
            <tr>
              <th className="nd-board-theme">theme</th>
              {COLUMNS.map((c) => (
                <th key={c.key} title={c.title} aria-sort={sort.key === c.key ? (sort.desc ? "descending" : "ascending") : "none"}>
                  <button type="button" onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : true }))}>
                    {c.label}{sort.key === c.key ? (sort.desc ? " ↓" : " ↑") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ t, i }) => {
              const m = momentum(t);
              const expanded = open === t.label;
              return (
                <Fragment key={t.label}>
                  <tr className={expanded ? "nd-board-row nd-board-row--open" : "nd-board-row"} onClick={() => setOpen(expanded ? null : t.label)} aria-expanded={expanded}>
                    <td className="nd-board-theme"><span className="nd-board-caret" aria-hidden>{expanded ? "▾" : "▸"}</span>{t.label}{t.freshShare >= 0.35 && <span className="nd-tag">new</span>}</td>
                    <td>{fmtCount(t.people)}</td>
                    <td>{fmtCount(t.supply)}</td>
                    <td>{fmtCount(t.negotiations)}</td>
                    <td>{fmtCount(t.opportunities)}</td>
                    <td>{fmtRate(clearRate(t))}</td>
                    <td>{t.opportunities > 0 ? fmtMoney(t.feesCents / t.opportunities) : "—"}</td>
                    <td>{fmtDuration(t.medianClearSeconds)}</td>
                    <td className="nd-board-trend"><Trend values={t.sliceIntents} /><span className={m > 0 ? "nd-up" : m < 0 ? "nd-down" : "nd-flat"}>{m > 0 ? "▲" : m < 0 ? "▼" : "–"}</span></td>
                  </tr>
                  {expanded && (
                    <tr className="nd-board-detail">
                      <td colSpan={COLUMNS.length + 1}><OrderBook theme={t} index={i} themes={themes} flows={flows} maxSide={maxSide} phrase={phrase} slices={slices} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function OrderBook({ theme: t, index, themes, flows, maxSide, phrase, slices }: { theme: NetworkDashboardTheme; index: number; themes: NetworkDashboardTheme[]; flows: NetworkDashboardFlow[]; maxSide: number; phrase: string; slices: string[] }) {
  const partners = flows
    .filter((f) => f.a === index || f.b === index)
    .map((f) => ({ other: f.a === index ? f.b : f.a, agreed: f.agreed, opportunities: f.opportunities }))
    .sort((a, b) => b.agreed - a.agreed)
    .slice(0, 4);
  const matched = t.intents - t.waiting;
  return (
    <div className="nd-book">
      <div>
        <div className="nd-k nd-book-k">order book</div>
        <div className="nd-book-sides">
          <div className="nd-book-side">
            <span className="nd-book-l">looking</span>
            <span className="nd-book-bar"><span style={{ width: `${(t.people / maxSide) * 100}%` }} /></span>
            <span className="nd-book-n">{fmtCount(t.people)}</span>
          </div>
          <div className="nd-book-side nd-book-side--supply">
            <span className="nd-book-l">agreed with</span>
            <span className="nd-book-bar"><span style={{ width: `${(t.supply / maxSide) * 100}%` }} /></span>
            <span className="nd-book-n">{fmtCount(t.supply)}</span>
          </div>
        </div>
        <p className="nd-card-note">{(t.supply / Math.max(1, t.people)).toFixed(1)} people agreed with per person looking.</p>
      </div>
      <div>
        <div className="nd-k nd-book-k">fills</div>
        <dl className="nd-book-dl">
          <div><dt>intents with an agreement</dt><dd>{fmtCount(matched)} of {fmtCount(t.intents)}</dd></div>
          <div><dt>still waiting for a first agreement</dt><dd>{fmtCount(t.waiting)}</dd></div>
          <div><dt>longest wait</dt><dd>{t.oldestWaitDays == null ? "—" : `${t.oldestWaitDays} d`}</dd></div>
          <div><dt>both said yes, all time</dt><dd>{fmtCount(t.opportunitiesAll)}</dd></div>
          <div><dt>discovery fees · {phrase}</dt><dd>{fmtMoney(t.feesCents)}</dd></div>
        </dl>
      </div>
      <div>
        <div className="nd-k nd-book-k">trades most with</div>
        {partners.length === 0 ? <p className="nd-empty">no agreements across themes yet.</p> : (
          <ul className="nd-book-partners">
            {partners.map((p) => (
              <li key={p.other}><span>{p.other === index ? "itself" : themes[p.other]?.label}</span><b>{fmtCount(p.agreed)}</b></li>
            ))}
          </ul>
        )}
        <p className="nd-card-note">agreements · {phrase}.</p>
        <div className="nd-k nd-book-k">both said yes, across the period</div>
        <SliceBars values={t.sliceOpportunities} slices={slices} />
      </div>
    </div>
  );
}

function SliceBars({ values, slices }: { values: number[]; slices: string[] }) {
  const max = Math.max(1, ...values);
  return (
    <div className="nd-weekbars" role="img" aria-label={`opportunities where both said yes, in eight slices of the period, oldest first: ${values.join(", ")}`}>
      {values.map((v, i) => <span key={i} title={`${v}${slices[i] ? ` · from ${shortDay(slices[i])}` : ""}`} style={{ height: `${Math.max(v > 0 ? 8 : 2, (v / max) * 100)}%` }} />)}
    </div>
  );
}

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
