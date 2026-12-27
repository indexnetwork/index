import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { fmtAgo, fmtCount, fmtDuration, fmtMoney, localHeat, pct, type DashboardFeedKind, type NetworkDashboardActivity, type NetworkDashboardData, type NetworkDashboardDay, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import { Card, useTip } from "./NetworkDashboardKit";
import { MarketBoard, MarketShare, OpportunityIndex, TradeFlows, UnmetDemand } from "./NetworkDashboardMarket";
import "./NetworkDashboard.css";

const REFRESH_MS = 15_000;

/**
 * A network's live dashboard: what is happening now, what people are looking
 * for, the market for discovery, and how the network moves over time. Counts
 * only, never names. Refreshes every 15 seconds while the tab is visible.
 */
export default function NetworkDashboard({ networkId, load, sharing }: {
  networkId: string;
  load: () => Promise<NetworkDashboardData>;
  /** Members' view: where the public copy lives, and how to switch it. Left out on the public page. */
  sharing?: { networkKey: string | null; setPublic: (isPublic: boolean) => Promise<boolean> };
}) {
  const [data, setData] = useState<NetworkDashboardData | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; }, [load]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (document.visibilityState !== "visible" || inFlight) return;
      inFlight = true;
      try {
        const next = await loadRef.current();
        if (cancelled) return;
        // A part that timed out on the server keeps what was shown before.
        setData((prev) => ({ sharing: next.sharing ?? { public: false, canChange: false }, live: next.live, activity: next.activity ?? prev?.activity ?? null, themes: next.themes ?? prev?.themes ?? null }));
        setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { cancelled = true; clearInterval(timer); clearInterval(tick); document.removeEventListener("visibilitychange", refresh); };
  }, [networkId, reload]);

  if (!data) {
    return failed
      ? <EmptyState tone="error" message="couldn't load this network's dashboard." action={{ label: "try again", onClick: () => { setFailed(false); setReload((r) => r + 1); } }} />
      : <Placeholder.Window rows={6} label="loading the dashboard" />;
  }

  const { live, activity, themes } = data;
  const change = live.opportunities7d - live.opportunitiesPrev7d;
  return (
    <div className="nd">
      {sharing && <SharingBar state={data.sharing} networkKey={sharing.networkKey} setPublic={sharing.setPublic}
        onChange={(isPublic) => setData((prev) => prev && { ...prev, sharing: { ...prev.sharing, public: isPublic } })} />}

      {/* ── now ─────────────────────────────────────────────── */}
      <div className="nd-now">
        <span className="nd-k">right now</span>
        <LiveBadge at={live.at} now={now} stale={failed} />
      </div>

      <section className="nd-stats" aria-label="right now">
        <Stat n={live.opportunities7d} label="opportunities" note="last 7 days · both people said yes"
          sub={live.opportunitiesPrev7d === 0 && live.opportunities7d === 0 ? "none this week or last"
            : `${change > 0 ? "↑" : change < 0 ? "↓" : "→"} ${fmtCount(Math.abs(change))} vs the week before`}
          tone={change > 0 ? "up" : change < 0 ? "down" : undefined} />
        <Stat n={live.members} label="members" sub={since(live.membersJoined7d, "joined this week")} />
        <Stat n={live.liveIntents} label="live intents" sub={since(live.intentsWritten7d, "written this week")} />
        <Stat n={live.negotiatingNow} label="negotiating now" pulse={live.negotiatingNow > 0} sub={since(live.negotiationsStarted24h, "started in 24 hours")} />
        <Stat n={live.agentsActiveHour} label="agents active" note="last hour" sub={since(live.agentsActiveDay, "in 24 hours", "")} />
        <Stat n={live.outsideAgentsHour} label="outside agents" note="chatgpt, claude, grok… · last hour" sub={since(live.outsideAgentsDay, "in 24 hours", "")} />
      </section>

      {activity && <Card title="daily · last 90 days" note="each on its own scale" full>
        <Daily daily={activity.daily} />
      </Card>}

      {activity && <OpportunityIndex activity={activity} />}

      <div className="nd-grid">
        <Card title="what people are looking for" note={themes ? `themes from ${fmtCount(themes.items.reduce((s, t) => s + t.intents, 0))} live intents` : undefined} wide>
          {themes ? <ThemeMap themes={themes.items} /> : <Placeholder.Window rows={3} label="grouping intents into themes" />}
        </Card>
        <Card title="just now">
          <Feed feed={live.feed} now={now} />
        </Card>
      </div>

      {themes && themes.items.length > 0 && <>
        <MarketBoard themes={themes.items} flows={themes.flows} />
        <TradeFlows themes={themes.items} flows={themes.flows} />
        <div className="nd-grid nd-grid--2">
          <UnmetDemand themes={themes.items} />
          <MarketShare themes={themes.items} />
        </div>
      </>}

      {activity && <Activity activity={activity} opportunities7d={live.opportunities7d} />}

      <p className="nd-foot">counts only, never names. a theme shows when at least five people are behind it. live numbers refresh every 15 seconds, market numbers every minute, and themes are regrouped every 15 minutes.</p>
    </div>
  );
}

// ─── sharing ────────────────────────────────────────────────────────────────

/** Owners switch the public copy at <key>/dashboard on and off; other members only see whether it is on. */
function SharingBar({ state, networkKey, setPublic, onChange }: {
  state: NetworkDashboardData["sharing"];
  networkKey: string | null;
  setPublic: (isPublic: boolean) => Promise<boolean>;
  onChange: (isPublic: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const path = networkKey ? `/${networkKey}/dashboard` : null;
  if (!state.canChange && !state.public) return null;
  const toggle = async () => {
    setSaving(true);
    setFailed(false);
    try {
      onChange(await setPublic(!state.public));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  const link = path && <Link to={path} target="_blank" rel="noreferrer">index.network{path} ›</Link>;
  return (
    <div className="nd-share" role="group" aria-label="public sharing">
      {state.canChange ? (
        <button type="button" role="switch" aria-checked={state.public} className="nd-switch" disabled={saving || (!path && !state.public)} onClick={() => void toggle()}>
          <span className="nd-switch-track" aria-hidden><span className="nd-switch-dot" /></span>
          share publicly
        </button>
      ) : <span className="nd-k">shared publicly</span>}
      <span className="nd-share-note">
        {failed ? "couldn't change that. try again in a moment."
          : state.public ? <>anyone with the link can watch: {link ?? "no link yet"}</>
          : path ? "only members can see this dashboard."
          : "only members can see this dashboard. give the network a link name in its settings to share it."}
      </span>
    </div>
  );
}

// ─── pieces ─────────────────────────────────────────────────────────────────

function LiveBadge({ at, now, stale }: { at: string; now: number; stale: boolean }) {
  return (
    <div className={`nd-live${stale ? " nd-live--stale" : ""}`} role="status">
      <span className="nd-live-dot" aria-hidden />
      {stale ? "reconnecting…" : <>live · {fmtAgo(at, now)}</>}
    </div>
  );
}

/** A pillar's second line; nothing while an older API leaves the count out. */
const since = (n: number | undefined, what: string, sign = "+") => (typeof n === "number" ? `${sign}${fmtCount(n)} ${what}` : undefined);

function Stat({ n, label, note, sub, tone, pulse }: { n: number; label: string; note?: string; sub?: string; tone?: "up" | "down"; pulse?: boolean }) {
  return (
    <div className="nd-stat">
      <div className="nd-stat-n">{pulse && <span className="nd-pulse" aria-hidden />}{fmtCount(n)}</div>
      <div className="nd-stat-l">{label}</div>
      {note && <div className="nd-stat-note">{note}</div>}
      {sub && <div className={`nd-stat-sub${tone ? ` nd-${tone}` : ""}`}>{sub}</div>}
    </div>
  );
}

const FEED_TEXT: Record<DashboardFeedKind, [string, string]> = {
  joined: ["someone joined", "people joined"],
  intent: ["someone wrote a new intent", "new intents written"],
  opened: ["two agents started negotiating", "negotiations started"],
  agreed: ["agents agreed on an opportunity", "opportunities agreed by agents"],
  accepted: ["both people said yes to an opportunity", "opportunities with both yeses"],
};

function Feed({ feed, now }: { feed: NetworkDashboardData["live"]["feed"]; now: number }) {
  // Runs of the same kind collapse into one line ("6 negotiations started").
  const rows = useMemo(() => {
    const out: Array<{ kind: DashboardFeedKind; at: string; n: number }> = [];
    for (const e of feed) {
      const last = out[out.length - 1];
      if (last && last.kind === e.kind) last.n++;
      else out.push({ ...e, n: 1 });
    }
    return out.slice(0, 10);
  }, [feed]);
  if (rows.length === 0) return <p className="nd-empty">quiet so far.</p>;
  return (
    <ol className="nd-feed">
      {rows.map((r, i) => (
        <li key={`${r.at}-${i}`} className={i === 0 && now - new Date(r.at).getTime() < 120_000 ? "nd-feed-new" : undefined}>
          <span className={`nd-feed-mark nd-feed-mark--${r.kind}`} aria-hidden />
          <span className="nd-feed-t">{r.n > 1 ? `${r.n} ${FEED_TEXT[r.kind][1]}` : FEED_TEXT[r.kind][0]}</span>
          <span className="nd-feed-at">{fmtAgo(r.at, now)}</span>
        </li>
      ))}
    </ol>
  );
}

type Pill = { t: NetworkDashboardTheme; size: number; w: number; h: number; x: number; y: number };

/**
 * Places one pill per theme, biggest first, at the free spot nearest where its
 * meaning puts it. Grows the map taller until every theme fits.
 */
function layoutPills(themes: NetworkDashboardTheme[], W: number): { H: number; placed: Pill[] } {
  const maxPeople = Math.max(...themes.map((t) => t.people));
  const GAP = 6;
  for (let H = 300; ; H += 40) {
    const pills: Pill[] = themes.map((t) => {
      const size = 11 + 4 * Math.sqrt(t.people / maxPeople);
      const w = Math.min(W, t.label.length * size * 0.58 + 24);
      const h = size + 14;
      return { t, size, w, h, x: W / 2 + t.x * (W / 2 - w / 2 - 8), y: H / 2 + t.y * (H / 2 - h / 2 - 8) };
    });
    const placed: Pill[] = [];
    const fits = (p: Pill, x: number, y: number) =>
      x - p.w / 2 >= 0 && x + p.w / 2 <= W && y - p.h / 2 >= 0 && y + p.h / 2 <= H &&
      placed.every((q) => Math.abs(x - q.x) >= (p.w + q.w) / 2 + GAP || Math.abs(y - q.y) >= (p.h + q.h) / 2 + GAP);
    for (const p of [...pills].sort((a, b) => b.t.people - a.t.people)) {
      const tx = Math.min(W - p.w / 2, Math.max(p.w / 2, p.x));
      const ty = Math.min(H - p.h / 2, Math.max(p.h / 2, p.y));
      let best: { x: number; y: number } | null = null;
      for (let r = 0; r <= W && !best; r += 4) {
        const steps = Math.max(1, Math.round((2 * Math.PI * r) / 6));
        let bestD = Infinity;
        for (let k = 0; k < steps; k++) {
          const a = (k / steps) * 2 * Math.PI;
          // Wider than tall: search further sideways than up and down.
          const x = tx + Math.cos(a) * r * 1.6, y = ty + Math.sin(a) * r;
          if (fits(p, x, y)) { const d = Math.hypot(x - tx, y - ty); if (d < bestD) { bestD = d; best = { x, y }; } }
        }
      }
      if (!best) break;
      p.x = best.x; p.y = best.y;
      placed.push(p);
    }
    if (placed.length === pills.length || H > 1200) return { H, placed };
  }
}

function ThemeMap({ themes }: { themes: NetworkDashboardTheme[] }) {
  const tip = useTip();
  const W = 600;
  // The page re-renders every second for its clock; the layout only when themes change.
  const { H, placed } = useMemo(() => (themes.length ? layoutPills(themes, W) : { H: 0, placed: [] }), [themes]);
  if (themes.length === 0) return <p className="nd-empty">not enough people writing intents yet to show themes.</p>;
  const sorted = [...themes].sort((x, y) => y.people - x.people);
  const darkCut = sorted[Math.floor((sorted.length - 1) / 2)].people;
  return (
    <div className="nd-tipzone">
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-map" role="img" aria-label={`theme map: ${themes.map((t) => `${t.label}, ${t.people} people`).join("; ")}`}>
        {placed.map(({ t, size, w, h, x, y }) => {
          const dark = t.people >= darkCut;
          return (
            <g key={t.label} className="nd-pill" onMouseMove={(e) => tip.show(e, <><b>{t.label}</b><br />{t.people} people · {t.intents} intents<br />{fmtCount(t.supply)} agreed with · {t.opportunities30} cleared in 30 days</>)} onMouseLeave={tip.hide}>
              <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={h / 2} className={dark ? "nd-pill-bg nd-pill-bg--dark" : "nd-pill-bg"} />
              <text x={x} y={y + size * 0.36} textAnchor="middle" fontSize={size} className={dark ? "nd-pill-t nd-pill-t--dark" : "nd-pill-t"}>{t.label}</text>
            </g>
          );
        })}
      </svg>
      {/* Narrow screens: the same themes as a list, since the map's text would be too small to read. */}
      <ul className="nd-pill-list">
        {sorted.map((t) => (
          <li key={t.label} className={t.people >= darkCut ? "nd-pill-li nd-pill-li--dark" : "nd-pill-li"}>{t.label} <span>{t.people}</span></li>
        ))}
      </ul>
      {tip.node}
      <p className="nd-card-note nd-map-note">themes close together are close in meaning. bigger and darker means more people.</p>
    </div>
  );
}

// ─── market + time ──────────────────────────────────────────────────────────

const SERIES: Array<{ key: keyof Omit<NetworkDashboardDay, "day">; label: string }> = [
  { key: "intents", label: "intents" },
  { key: "negotiations", label: "negotiations" },
  { key: "agreed", label: "agents agreed" },
  { key: "opportunities", label: "opportunities" },
];

function Activity({ activity, opportunities7d }: { activity: NetworkDashboardActivity; opportunities7d: number }) {
  const { path, timing, market, outcomes } = activity;
  // Thirty days keeps the ratio steady; one quiet week swings it wildly.
  const fees30 = market.feesDaily.reduce((sum, f) => sum + f.cents, 0);
  const perOpp = path.opportunities > 0 ? fees30 / path.opportunities : null;
  const perOppWeek = opportunities7d > 0 ? market.feesWeekCents / opportunities7d : null;
  const settled = outcomes.agreed + outcomes.declined + outcomes.closed;
  return (
    <>
      <div className="nd-grid nd-grid--3">
        <Card title="discovery fees · today" note="what agents spent finding opportunities">
          <div className="nd-big">{fmtMoney(market.feesTodayCents)}</div>
          <Spark values={lastDays(market.feesDaily.map((f) => ({ day: f.day, v: f.cents })), 30)} format={(v) => fmtMoney(v)} />
          <div className="nd-card-note">last 30 days</div>
        </Card>
        <Card title="fees per opportunity" note="discovery fees ÷ opportunities">
          <div className="nd-big">{perOpp == null ? "—" : fmtMoney(perOpp)}</div>
          <div className="nd-card-note">last 30 days · {perOppWeek == null ? "no opportunities this week yet" : `${fmtMoney(perOppWeek)} this week`}</div>
        </Card>
        <Card title="how negotiations end" note="last 30 days">
          {settled === 0 ? <p className="nd-empty">none finished yet.</p> : <>
            <div className="nd-stack" role="img" aria-label={`agreed ${outcomes.agreed}, declined ${outcomes.declined}, closed without agreement ${outcomes.closed}`}>
              <span style={{ flexGrow: outcomes.agreed }} className="nd-stack-a" />
              <span style={{ flexGrow: outcomes.declined }} className="nd-stack-d" />
              <span style={{ flexGrow: outcomes.closed }} className="nd-stack-c" />
            </div>
            <ul className="nd-keys">
              <li><span className="nd-swatch" /> agreed <b>{pct(outcomes.agreed, settled)}%</b></li>
              <li><span className="nd-swatch nd-swatch--mid" /> declined <b>{pct(outcomes.declined, settled)}%</b></li>
              <li><span className="nd-swatch nd-swatch--ghost" /> closed, no deal <b>{pct(outcomes.closed, settled)}%</b></li>
            </ul>
          </>}
        </Card>
      </div>

      <Card title="path to an opportunity" note="last 30 days" full>
        <Path steps={[
          { label: "intents written", n: path.intents },
          { label: "negotiations", n: path.negotiations },
          { label: "agents agreed", n: path.agreed },
          { label: "opportunities", n: path.opportunities },
        ]} />
      </Card>

      <div className="nd-grid nd-grid--2">
        <Card title="time to agreement" note="medians, intents written in the last 90 days">
          <dl className="nd-dl">
            <div><dt>intent → agents agree</dt><dd>{fmtDuration(timing.medianIntentToAgreedSeconds)}</dd></div>
            <div><dt>one negotiation</dt><dd>{fmtDuration(timing.medianAgreeSeconds)}</dd></div>
            <div><dt>turns to agree</dt><dd>{timing.medianTurns == null ? "—" : Math.round(timing.medianTurns)}</dd></div>
          </dl>
        </Card>
        <Card title="when the network is awake" note="your time · last 30 days">
          <Heat heat={activity.heat} />
        </Card>
      </div>
    </>
  );
}

function lastDays(rows: Array<{ day: string; v: number }>, days: number): Array<{ day: string; v: number }> {
  const byDay = new Map(rows.map((r) => [r.day, r.v]));
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    return { day, v: byDay.get(day) ?? 0 };
  });
}

const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function Spark({ values, format }: { values: Array<{ day: string; v: number }>; format: (v: number) => string }) {
  const tip = useTip();
  const W = 240, H = 44;
  const max = Math.max(1, ...values.map((d) => d.v));
  const step = W / values.length;
  return (
    <div className="nd-tipzone">
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-spark" preserveAspectRatio="none">
        {values.map((d, i) => {
          const h = Math.max(d.v > 0 ? 2 : 0, (d.v / max) * (H - 2));
          return (
            <g key={d.day} onMouseMove={(e) => tip.show(e, <>{shortDay(d.day)} · <b>{format(d.v)}</b></>)} onMouseLeave={tip.hide}>
              <rect x={i * step} y={0} width={step} height={H} fill="transparent" />
              <rect x={i * step + 1} y={H - h} width={Math.max(1, step - 2)} height={h} rx={1} className="nd-col" />
            </g>
          );
        })}
      </svg>
      {tip.node}
    </div>
  );
}

function Path({ steps }: { steps: Array<{ label: string; n: number }> }) {
  const max = Math.max(1, ...steps.map((s) => s.n));
  return (
    <ol className="nd-path">
      {steps.map((s, i) => (
        <li key={s.label}>
          <div className="nd-path-top">
            <span className="nd-path-n">{fmtCount(s.n)}</span>
            <span className="nd-path-l">{s.label}</span>
            {i > 0 && steps[i - 1].n > 0 && (
              <span className="nd-path-rate">
                {s.n > steps[i - 1].n ? `${Math.round(s.n / steps[i - 1].n)} per ${steps[i - 1].label.split(" ")[0].replace(/s$/, "")}` : `${pct(s.n, steps[i - 1].n)}% of the step before`}
              </span>
            )}
          </div>
          {/* Square-root scale: negotiations outnumber opportunities by hundreds, and the small steps must stay visible. */}
          <span className="nd-bars-track"><span className="nd-bar" style={{ width: `${Math.max(s.n > 0 ? 1.5 : 0, Math.sqrt(s.n / max) * 100)}%` }} /></span>
        </li>
      ))}
    </ol>
  );
}

function Daily({ daily }: { daily: NetworkDashboardDay[] }) {
  return (
    <div className="nd-dailies">
      {SERIES.map((s) => <DailySeries key={s.key} daily={daily} series={s.key} label={s.label} />)}
    </div>
  );
}

/** One series on its own scale, so the small ones (opportunities) don't flatten next to the big ones (negotiations). */
function DailySeries({ daily, series, label }: { daily: NetworkDashboardDay[]; series: (typeof SERIES)[number]["key"]; label: string }) {
  const tip = useTip();
  const values = lastDays(daily.map((d) => ({ day: d.day, v: d[series] })), 90);
  const W = 280, H = 96, B = 16;
  const max = Math.max(1, ...values.map((d) => d.v));
  const step = W / values.length;
  const total = values.reduce((s, d) => s + d.v, 0);
  const last = values.length - 1;
  return (
    <div className="nd-tipzone nd-daily-one">
      <div className="nd-daily-h"><span>{label}</span><b>{fmtCount(total)}</b></div>
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-daily" role="img" aria-label={`${label} per day, last 90 days, ${total} in all`}>
        <line x1={0} x2={W} y1={H - B} y2={H - B} className="nd-axis" />
        <text x={0} y={9} className="nd-tick">{fmtCount(max)}</text>
        {values.map((d, i) => {
          const h = Math.max(d.v > 0 ? 2 : 0, (d.v / max) * (H - B - 14));
          return (
            <g key={d.day} onMouseMove={(e) => tip.show(e, <>{shortDay(d.day)} · <b>{fmtCount(d.v)}</b> {label}</>)} onMouseLeave={tip.hide}>
              <rect x={i * step} y={0} width={step} height={H - B} fill="transparent" />
              <rect x={i * step + 0.25} y={H - B - h} width={Math.max(0.8, step - 0.5)} height={h} rx={0.5} className="nd-col" />
            </g>
          );
        })}
        <text x={0} y={H - 3} className="nd-tick">{shortDay(values[0].day)}</text>
        <text x={W} y={H - 3} textAnchor="end" className="nd-tick">{shortDay(values[last].day)}</text>
      </svg>
      {tip.node}
    </div>
  );
}

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function Heat({ heat }: { heat: number[] }) {
  const tip = useTip();
  const grid = localHeat(heat);
  const max = Math.max(1, ...grid.flat());
  return (
    <div className="nd-tipzone">
      <div className="nd-heat" role="img" aria-label="activity by hour of the week, in your time">
        {grid.map((row, d) => (
          <div key={d} className="nd-heat-row">
            <span className="nd-heat-d">{DAYS[d]}</span>
            {row.map((n, h) => (
              <span key={h} className="nd-heat-c" style={{ opacity: n === 0 ? 1 : undefined, background: n === 0 ? undefined : `rgba(20,20,20,${0.08 + 0.85 * Math.sqrt(n / max)})` }}
                onMouseMove={(e) => tip.show(e, <>{DAYS[d]} {String(h).padStart(2, "0")}:00 · <b>{fmtCount(n)}</b></>)} onMouseLeave={tip.hide} />
            ))}
          </div>
        ))}
        <div className="nd-heat-row nd-heat-axis"><span className="nd-heat-d" />{Array.from({ length: 24 }, (_, h) => <span key={h} className="nd-heat-c nd-heat-h">{h % 6 === 0 ? h : ""}</span>)}</div>
      </div>
      {tip.node}
      <p className="nd-card-note">agent turns and new intents per hour.</p>
    </div>
  );
}
