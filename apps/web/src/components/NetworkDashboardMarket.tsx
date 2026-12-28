import { Fragment, useMemo, useState } from "react";

import { bucketLabel, fmtCount, fmtDuration, fmtMoney, pct, type DashboardBucket, type NetworkDashboardActivity, type NetworkDashboardFlow, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { Card, Trend, useTip } from "./NetworkDashboardKit";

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

// ─── opportunity index ──────────────────────────────────────────────────────

/**
 * Opportunities over the 30 days before each point per 100 open intents:
 * how readily the network turns what people ask for into opportunities.
 */
export function OpportunityIndex({ activity, bucket }: { activity: NetworkDashboardActivity; bucket: DashboardBucket }) {
  const tip = useTip();
  const series = activity.index;
  if (series.length < 2) return null;
  const now = series[series.length - 1].value;
  const then = series[0].value;
  const W = 560, H = 120, B = 16;
  const max = Math.max(0.5, ...series.map((d) => d.value)) * 1.1;
  const step = W / (series.length - 1);
  const y = (v: number) => H - B - (v / max) * (H - B - 8);
  const line = series.map((d, i) => `${(i * step).toFixed(1)},${y(d.value).toFixed(1)}`).join(" ");
  return (
    <section className="nd-card nd-card--full nd-index">
      <div className="nd-index-head">
        <div>
          <div className="nd-k">opportunity index</div>
          <div className="nd-card-note">opportunities where both said yes in the 30 days before each point, per 100 open intents</div>
          <div className="nd-index-n">{now.toFixed(1)}</div>
          <div className="nd-hero-sub">{now >= then ? "↑" : "↓"} {Math.abs(now - then).toFixed(1)} since {bucketLabel(series[0].at, bucket, true)}</div>
        </div>
        <div className="nd-tipzone nd-index-chart">
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="nd-index-svg" role="img" aria-label={`opportunity index over the period, now ${now.toFixed(1)}`}>
            <line x1={0} x2={W} y1={H - B} y2={H - B} className="nd-axis" />
            <polyline points={`0,${H - B} ${line} ${W},${H - B}`} className="nd-index-area" />
            <polyline points={line} fill="none" className="nd-index-line" />
            {series.map((d, i) => (
              <rect key={d.at} x={i * step - step / 2} y={0} width={step} height={H} fill="transparent"
                onMouseMove={(e) => tip.show(e, <>{bucketLabel(d.at, bucket, true)} · <b>{d.value.toFixed(2)}</b></>)} onMouseLeave={tip.hide} />
            ))}
            <circle cx={W} cy={y(now)} r={3.5} className="nd-index-dot" />
          </svg>
          {tip.node}
          <div className="nd-index-ticks"><span>{bucketLabel(series[0].at, bucket, true)}</span><span>{bucketLabel(series[series.length - 1].at, bucket, true)}</span></div>
        </div>
      </div>
    </section>
  );
}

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

// ─── trade flows ────────────────────────────────────────────────────────────

export function TradeFlows({ themes, flows, phrase }: { themes: NetworkDashboardTheme[]; flows: NetworkDashboardFlow[]; phrase: string }) {
  const tip = useTip();
  const cell = new Map(flows.map((f) => [`${f.a}:${f.b}`, f]));
  const get = (a: number, b: number) => cell.get(a <= b ? `${a}:${b}` : `${b}:${a}`);
  const max = Math.max(1, ...flows.map((f) => f.agreed));
  const top = [...flows].filter((f) => f.a !== f.b).sort((x, y) => y.agreed - x.agreed).slice(0, 6);
  return (
    <div className="nd-grid">
      <Card title="trade flows" note={`agreements between themes · ${phrase}. darker means more.`} wide>
        <div className="nd-tipzone nd-flows-wrap">
          <table className="nd-flows" aria-label="agreements between themes">
            <thead>
              <tr><th />{themes.map((_, j) => <th key={j} scope="col">{j + 1}</th>)}</tr>
            </thead>
            <tbody>
              {themes.map((row, i) => (
                <tr key={row.label}>
                  <th scope="row"><span className="nd-flows-num">{i + 1}</span>{row.label}</th>
                  {themes.map((col, j) => {
                    const f = get(i, j);
                    const v = f?.agreed ?? 0;
                    return (
                      <td key={j}
                        onMouseMove={(e) => tip.show(e, <>{row.label} ↔ {col.label}<br /><b>{fmtCount(v)}</b> agreements · {fmtCount(f?.opportunities ?? 0)} both said yes</>)}
                        onMouseLeave={tip.hide}>
                        <span style={{ background: v ? `rgba(20,20,20,${0.08 + 0.87 * Math.sqrt(v / max)})` : undefined }} />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {tip.node}
        </div>
      </Card>
      <Card title="biggest crossings" note="themes that find each other most">
        {top.length === 0 ? <p className="nd-empty">no agreements across themes in this period.</p> : (
          <ul className="nd-cross">
            {top.map((f) => (
              <li key={`${f.a}:${f.b}`}>
                <span className="nd-cross-l">{themes[f.a].label} <span aria-hidden>↔</span> {themes[f.b].label}</span>
                <span className="nd-bars-track"><span className="nd-bar" style={{ width: `${(f.agreed / top[0].agreed) * 100}%` }} /></span>
                <span className="nd-cross-n">{fmtCount(f.agreed)}{f.opportunities > 0 && <small> · {f.opportunities} both yes</small>}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

// ─── unmet demand + market share ────────────────────────────────────────────

export function UnmetDemand({ themes }: { themes: NetworkDashboardTheme[] }) {
  const rows = [...themes].filter((t) => t.waiting > 0).sort((a, b) => b.waiting / b.intents - a.waiting / a.intents || b.waiting - a.waiting).slice(0, 6);
  return (
    <Card title="unmet demand" note="intents whose agents haven't agreed with anyone yet">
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

/** Validated categorical slots (light surface); everything past five folds into "other". */
const SHARE_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac"];

export function MarketShare({ themes, phrase, slices }: { themes: NetworkDashboardTheme[]; phrase: string; slices: string[] }) {
  const tip = useTip();
  const top = [...themes].sort((a, b) => b.intents - a.intents).slice(0, 5);
  const rest = themes.filter((t) => !top.includes(t));
  const series = [
    ...top.map((t, i) => ({ label: t.label, color: SHARE_COLORS[i], values: t.sliceIntents })),
    ...(rest.length ? [{ label: "other themes", color: "#d9d9d5", values: Array.from({ length: 8 }, (_, w) => rest.reduce((s, t) => s + t.sliceIntents[w], 0)) }] : []),
  ];
  const cols = Array.from({ length: 8 }, (_, w) => series.reduce((s, x) => s + x.values[w], 0));
  return (
    <Card title="market share" note={`each theme's share of new intents · ${phrase}, in eight slices`}>
      <div className="nd-tipzone">
        <div className="nd-sharebars" role="img" aria-label="share of new intents by theme across the period">
          {cols.map((total, w) => (
            <div key={w} className="nd-share-col">
              {series.map((s) => {
                const v = s.values[w];
                if (!total || !v) return null;
                return <span key={s.label} style={{ flexGrow: v, background: s.color }}
                  onMouseMove={(e) => tip.show(e, <>{s.label}<br /><b>{pct(v, total)}%</b> · {v} of {total}{slices[w] ? ` · from ${shortDay(slices[w])}` : ""}</>)}
                  onMouseLeave={tip.hide} />;
              })}
              {!total && <span className="nd-share-empty" />}
            </div>
          ))}
        </div>
        {tip.node}
        <div className="nd-index-ticks"><span>{slices[0] ? shortDay(slices[0]) : ""}</span><span>now</span></div>
        <ul className="nd-share-keys">
          {series.map((s) => <li key={s.label}><span className="nd-swatch" style={{ background: s.color }} />{s.label}</li>)}
        </ul>
      </div>
    </Card>
  );
}
