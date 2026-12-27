import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { fmtAgo, fmtCount, fmtDuration, fmtMoney, localHeat, pct, type DashboardFeedKind, type NetworkDashboardActivity, type NetworkDashboardData, type NetworkDashboardDay, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import "./NetworkDashboard.css";

const REFRESH_MS = 15_000;

/**
 * A network's live dashboard: what is happening now, what people are looking
 * for, the market for discovery, and how the network moves over time. Counts
 * only, never names. Refreshes every 15 seconds while the tab is visible.
 */
export default function NetworkDashboard({ networkId, load }: { networkId: string; load: () => Promise<NetworkDashboardData> }) {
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
        setData((prev) => ({ live: next.live, activity: next.activity ?? prev?.activity ?? null, themes: next.themes ?? prev?.themes ?? null }));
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
      {/* ── now ─────────────────────────────────────────────── */}
      <section className="nd-hero">
        <div>
          <div className="nd-k">opportunities · last 7 days</div>
          <div className="nd-hero-n">{fmtCount(live.opportunities7d)}</div>
          <div className="nd-hero-sub">
            {live.opportunitiesPrev7d === 0 && live.opportunities7d === 0
              ? "none yet this week or last"
              : <>{change > 0 ? "↑" : change < 0 ? "↓" : "→"} {Math.abs(change)} vs the week before · both people said yes</>}
          </div>
        </div>
        <LiveBadge at={live.at} now={now} stale={failed} />
      </section>

      <section className="nd-stats" aria-label="right now">
        <Stat n={live.members} label="members" />
        <Stat n={live.liveIntents} label="live intents" />
        <Stat n={live.negotiatingNow} label="negotiating now" pulse={live.negotiatingNow > 0} />
        <Stat n={live.agentsActiveHour} label="agents active" note="last hour" />
        <Stat n={live.outsideAgentsHour} label="outside agents" note="chatgpt, claude, grok… · last hour" />
      </section>

      <div className="nd-grid">
        <Card title="what people are looking for" note={themes ? `themes from ${fmtCount(themes.items.reduce((s, t) => s + t.intents, 0))} live intents` : undefined} wide>
          {themes ? <ThemeMap themes={themes.items} /> : <Placeholder.Window rows={3} label="grouping intents into themes" />}
        </Card>
        <Card title="just now">
          <Feed feed={live.feed} now={now} />
        </Card>
      </div>

      {themes && themes.items.length > 0 && (
        <div className="nd-grid nd-grid--3">
          <Card title="rising" note="new intents, this week vs last">
            <Rising themes={themes.items} />
          </Card>
          <Card title="offering vs looking" note="where the network is short">
            <SupplyDemand themes={themes.items} />
          </Card>
          <Card title="match rate" note="intents whose agents agreed">
            <MatchRate themes={themes.items} />
          </Card>
        </div>
      )}

      {activity && <Activity activity={activity} opportunities7d={live.opportunities7d} />}

      <p className="nd-foot">counts only, never names. themes show when at least five people are behind them. numbers refresh every 15 seconds; themes every 15 minutes.</p>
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

function Stat({ n, label, note, pulse }: { n: number; label: string; note?: string; pulse?: boolean }) {
  return (
    <div className="nd-stat">
      <div className="nd-stat-n">{pulse && <span className="nd-pulse" aria-hidden />}{fmtCount(n)}</div>
      <div className="nd-stat-l">{label}</div>
      {note && <div className="nd-stat-note">{note}</div>}
    </div>
  );
}

function Card({ title, note, wide, children }: { title: string; note?: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={`nd-card${wide ? " nd-card--wide" : ""}`}>
      <header className="nd-card-h">
        <span className="nd-k">{title}</span>
        {note && <span className="nd-card-note">{note}</span>}
      </header>
      {children}
    </section>
  );
}

/** A tooltip that follows the pointer inside its parent. */
function useTip() {
  const [tip, setTip] = useState<{ x: number; y: number; text: ReactNode } | null>(null);
  const show = (e: React.MouseEvent, text: ReactNode) => {
    const box = (e.currentTarget as Element).closest(".nd-tipzone")?.getBoundingClientRect();
    if (!box) return;
    setTip({ x: e.clientX - box.left, y: e.clientY - box.top, text });
  };
  const node = tip && <div className="nd-tip" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>;
  return { show, hide: () => setTip(null), node };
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
            <g key={t.label} className="nd-pill" onMouseMove={(e) => tip.show(e, <><b>{t.label}</b><br />{t.people} people · {t.intents} intents<br />{pct(t.matched, t.intents)}% matched · {t.last7} new this week</>)} onMouseLeave={tip.hide}>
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

function Rising({ themes }: { themes: NetworkDashboardTheme[] }) {
  const rows = [...themes].sort((a, b) => (b.last7 - b.prev7) - (a.last7 - a.prev7) || b.last7 - a.last7).slice(0, 6);
  const max = Math.max(1, ...rows.flatMap((t) => [t.last7, t.prev7]));
  return (
    <ul className="nd-bars">
      {rows.map((t) => (
        <li key={t.label} title={`${t.last7} new this week, ${t.prev7} the week before`}>
          <span className="nd-bars-l">{t.label}</span>
          <span className="nd-bars-track">
            <span className="nd-bar nd-bar--ghost" style={{ width: `${(t.prev7 / max) * 100}%` }} />
            <span className="nd-bar" style={{ width: `${(t.last7 / max) * 100}%` }} />
          </span>
          <span className="nd-bars-n">{t.last7 - t.prev7 > 0 ? "+" : ""}{t.last7 - t.prev7}</span>
        </li>
      ))}
      <li className="nd-legend"><span className="nd-swatch" /> this week <span className="nd-swatch nd-swatch--ghost" /> week before</li>
    </ul>
  );
}

function SupplyDemand({ themes }: { themes: NetworkDashboardTheme[] }) {
  // Shortest supply first: themes where many look and few offer.
  const rows = [...themes].sort((a, b) => a.offering / Math.max(1, a.intents) - b.offering / Math.max(1, b.intents) || b.looking - a.looking).slice(0, 6);
  return (
    <ul className="nd-bars">
      {rows.map((t) => (
        <li key={t.label} title={`${t.offering} offering, ${t.looking} looking`}>
          <span className="nd-bars-l">{t.label}</span>
          <span className="nd-bars-track nd-split">
            <span className="nd-bar" style={{ width: `${pct(t.offering, t.intents)}%` }} />
            <span className="nd-bar nd-bar--ghost" style={{ width: `${100 - pct(t.offering, t.intents)}%` }} />
          </span>
          <span className="nd-bars-n">{t.offering}:{t.looking}</span>
        </li>
      ))}
      <li className="nd-legend"><span className="nd-swatch" /> offering <span className="nd-swatch nd-swatch--ghost" /> looking</li>
    </ul>
  );
}

function MatchRate({ themes }: { themes: NetworkDashboardTheme[] }) {
  const rows = [...themes].sort((a, b) => b.matched / b.intents - a.matched / a.intents).slice(0, 6);
  return (
    <ul className="nd-bars">
      {rows.map((t) => (
        <li key={t.label} title={`${t.matched} of ${t.intents} intents`}>
          <span className="nd-bars-l">{t.label}</span>
          <span className="nd-bars-track"><span className="nd-bar" style={{ width: `${pct(t.matched, t.intents)}%` }} /></span>
          <span className="nd-bars-n">{pct(t.matched, t.intents)}%</span>
        </li>
      ))}
    </ul>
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

      <div className="nd-grid">
        <Card title="path to an opportunity" note="last 30 days" wide>
          <Path steps={[
            { label: "intents written", n: path.intents },
            { label: "negotiations", n: path.negotiations },
            { label: "agents agreed", n: path.agreed },
            { label: "opportunities", n: path.opportunities },
          ]} />
        </Card>
        <Card title="time to agreement" note="medians">
          <dl className="nd-dl">
            <div><dt>intent → agents agree</dt><dd>{fmtDuration(timing.medianIntentToAgreedSeconds)}</dd></div>
            <div><dt>one negotiation</dt><dd>{fmtDuration(timing.medianAgreeSeconds)}</dd></div>
            <div><dt>turns to agree</dt><dd>{timing.medianTurns == null ? "—" : Math.round(timing.medianTurns)}</dd></div>
          </dl>
        </Card>
      </div>

      <div className="nd-grid">
        <Card title="daily · last 90 days" wide>
          <Daily daily={activity.daily} />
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
  const [series, setSeries] = useState<(typeof SERIES)[number]["key"]>("opportunities");
  const tip = useTip();
  const values = lastDays(daily.map((d) => ({ day: d.day, v: d[series] })), 90);
  const W = 560, H = 150, B = 18;
  const max = Math.max(1, ...values.map((d) => d.v));
  const step = W / values.length;
  const total = values.reduce((s, d) => s + d.v, 0);
  const label = SERIES.find((s) => s.key === series)!.label;
  return (
    <div className="nd-tipzone">
      <div className="nd-seg" role="tablist" aria-label="series">
        {SERIES.map((s) => (
          <button key={s.key} type="button" role="tab" aria-pressed={series === s.key} aria-selected={series === s.key} onClick={() => setSeries(s.key)}>{s.label}</button>
        ))}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-daily" role="img" aria-label={`${label} per day, last 90 days, ${total} in all`}>
        <line x1={0} x2={W} y1={H - B} y2={H - B} className="nd-axis" />
        <text x={0} y={10} className="nd-tick">{fmtCount(max)}</text>
        {values.map((d, i) => {
          const h = Math.max(d.v > 0 ? 2 : 0, (d.v / max) * (H - B - 16));
          return (
            <g key={d.day} onMouseMove={(e) => tip.show(e, <>{shortDay(d.day)} · <b>{fmtCount(d.v)}</b> {label}</>)} onMouseLeave={tip.hide}>
              <rect x={i * step} y={0} width={step} height={H - B} fill="transparent" />
              <rect x={i * step + 0.5} y={H - B - h} width={Math.max(1, step - 1)} height={h} rx={1} className="nd-col" />
            </g>
          );
        })}
        {[0, 30, 60, 89].map((i) => (
          <text key={i} x={Math.min(W - 2, i * step)} y={H - 3} textAnchor={i === 89 ? "end" : "start"} className="nd-tick">{shortDay(values[i].day)}</text>
        ))}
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
