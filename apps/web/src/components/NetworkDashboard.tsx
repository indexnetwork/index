import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { BUCKET_WORD, bucketLabel, DEFAULT_RANGE, DASHBOARD_PRESET_SET, fmtAgo, fmtCount, fmtDuration, fmtMoney, heatRows, pct, rangePhrase, rangeQuery, type DashboardBucket, type DashboardFeedKind, type DashboardRangeChoice, type NetworkDashboardActivity, type NetworkDashboardBucket, type NetworkDashboardData, type NetworkDashboardTheme } from "@/lib/network-dashboard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Placeholder } from "@/components/ui/Placeholder";
import { Card, useTip } from "./NetworkDashboardKit";
import { MarketBoard, MarketShare, OpportunityIndex, TradeFlows, UnmetDemand } from "./NetworkDashboardMarket";
import { RangePicker } from "./NetworkDashboardRange";
import "./NetworkDashboard.css";

const REFRESH_MS = 15_000;

/**
 * A network's live dashboard: what is happening now, what people are looking
 * for, the market for discovery, and how the network moves over time. Counts
 * only, never names. Refreshes every 15 seconds while the tab is visible.
 */
export default function NetworkDashboard({ networkId, load, sharing }: {
  networkId: string;
  /** Reads the stats for a period, given as the API's query string. */
  load: (query: string) => Promise<NetworkDashboardData>;
  /** Members' view: where the public copy lives, and how to switch it. Left out on the public page. */
  sharing?: { networkKey: string | null; setPublic: (isPublic: boolean) => Promise<boolean> };
}) {
  const [data, setData] = useState<NetworkDashboardData | null>(null);
  // The period lives in the address, so a link opens the same view.
  const [params, setParams] = useSearchParams();
  const choice = useMemo<DashboardRangeChoice>(() => {
    const preset = params.get("range");
    if (!preset || !DASHBOARD_PRESET_SET.has(preset)) return DEFAULT_RANGE;
    if (preset === "custom") {
      const from = params.get("from"), to = params.get("to");
      return from && to ? { preset: "custom", from, to } : DEFAULT_RANGE;
    }
    return { preset: preset as DashboardRangeChoice["preset"] };
  }, [params]);
  const query = useMemo(() => rangeQuery(choice), [choice]);
  const setChoice = (next: DashboardRangeChoice) => setParams((prev) => {
    const out = new URLSearchParams(prev);
    out.delete("from"); out.delete("to");
    if (next.preset === DEFAULT_RANGE.preset) out.delete("range"); else out.set("range", next.preset);
    if (next.preset === "custom" && next.from && next.to) { out.set("from", next.from); out.set("to", next.to); }
    return out;
  }, { replace: true });
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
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
        const next = await loadRef.current(query);
        if (cancelled) return;
        // A part that timed out on the server keeps what was shown before, for the same period only.
        setData((prev) => {
          const same = prev?.range && next.range && prev.range.preset === next.range.preset && prev.range.from.slice(0, 10) === next.range.from.slice(0, 10);
          return {
            sharing: next.sharing ?? { public: false, canChange: false },
            range: next.range,
            live: next.live,
            activity: next.activity ?? (same ? prev?.activity : null) ?? null,
            themes: next.themes ?? (same ? prev?.themes : null) ?? null,
          };
        });
        setLoadedQuery(query);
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
  }, [networkId, reload, query]);

  if (!data) {
    return failed
      ? <EmptyState tone="error" message="couldn't load this network's stats." action={{ label: "try again", onClick: () => { setFailed(false); setReload((r) => r + 1); } }} />
      : <Placeholder.Window rows={6} label="loading the stats" />;
  }

  const { live, range } = data;
  // Same for themes: until the API sends the period's shape, leave them out.
  const themes = data.themes && (data.themes.items.length === 0 || Array.isArray(data.themes.items[0]?.sliceIntents)) ? data.themes : null;
  // Older APIs answer without a period: their activity has another shape.
  const activity = range && data.activity?.series ? data.activity : null;
  const phrase = rangePhrase(choice);
  const bucket: DashboardBucket = range?.bucket ?? "day";
  const loading = loadedQuery !== query;
  const totals = activity?.totals;
  return (
    <div className={`nd${loading ? " nd--loading" : ""}`}>
      {sharing && <SharingBar state={data.sharing} networkKey={sharing.networkKey} setPublic={sharing.setPublic}
        onChange={(isPublic) => setData((prev) => prev && { ...prev, sharing: { ...prev.sharing, public: isPublic } })} />}

      {/* ── period + now ────────────────────────────────────── */}
      <div className="nd-now">
        <RangePicker choice={choice} range={range} now={now} onChange={setChoice} />
        <LiveBadge at={live.at} now={now} stale={failed} />
      </div>

      <section className="nd-stats" aria-label="the network">
        <Stat n={totals?.opportunities ?? null} label="both said yes" note={phrase}
          sub={totals ? `${fmtCount(totals.agreed)} agreed by agents` : undefined} />
        <Stat n={live.members} label="members" sub={totals ? `+${fmtCount(totals.membersJoined)} joined · ${phrase}` : undefined} />
        <Stat n={live.liveIntents} label="live intents" sub={totals ? `+${fmtCount(totals.intents)} written · ${phrase}` : undefined} />
        <Stat n={live.negotiatingNow} label="open negotiations" pulse={live.negotiatingNow > 0} sub={totals ? `+${fmtCount(totals.negotiations)} started · ${phrase}` : undefined} />
        <Stat n={live.agentsActiveHour} label="agents active" note="last hour" sub={totals ? `${fmtCount(totals.agentsActive)} · ${phrase}` : undefined} />
        <Stat n={live.outsideAgentsHour} label="outside agents" note="chatgpt, claude, grok… · last hour" sub={since(live.outsideAgentsDay, "in 24 hours", "")} />
      </section>

      {activity && <Card title={`${BUCKET_WORD[bucket]} · ${phrase}`} note="each on its own scale" full>
        <Daily series={activity.series} bucket={bucket} />
      </Card>}

      {activity && <OpportunityIndex activity={activity} bucket={bucket} />}

      <div className="nd-grid">
        <Card title="what people are looking for" note={themes ? `themes from ${fmtCount(themes.items.reduce((s, t) => s + t.intents, 0))} live intents` : undefined} wide>
          {themes ? <ThemeMap themes={themes.items} /> : <Placeholder.Window rows={3} label="grouping intents into themes" />}
        </Card>
        <Card title="just now">
          <Feed feed={live.feed} now={now} />
        </Card>
      </div>

      {themes && themes.items.length > 0 && <>
        <MarketBoard themes={themes.items} flows={themes.flows} phrase={phrase} slices={themes.slices ?? []} />
        <TradeFlows themes={themes.items} flows={themes.flows} phrase={phrase} />
        <div className="nd-grid nd-grid--2">
          <UnmetDemand themes={themes.items} />
          <MarketShare themes={themes.items} phrase={phrase} slices={themes.slices ?? []} />
        </div>
      </>}

      {activity && <Activity activity={activity} phrase={phrase} bucket={bucket} />}

      <p className="nd-foot">counts only, never names. a theme shows when at least five people are behind it. members, live intents and the feed are live; everything else covers the period picked. numbers refresh every 15 seconds to a minute, and themes are regrouped every 15 minutes.</p>
    </div>
  );
}

// ─── sharing ────────────────────────────────────────────────────────────────

/** Owners switch the public copy at <key>/stats on and off; other members only see whether it is on. */
function SharingBar({ state, networkKey, setPublic, onChange }: {
  state: NetworkDashboardData["sharing"];
  networkKey: string | null;
  setPublic: (isPublic: boolean) => Promise<boolean>;
  onChange: (isPublic: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const path = networkKey ? `/${networkKey}/stats` : null;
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
          : path ? "only members can see these stats."
          : "only members can see these stats. give the network a link name in its settings to share them."}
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

function Stat({ n, label, note, sub, tone, pulse }: { n: number | null; label: string; note?: string; sub?: string; tone?: "up" | "down"; pulse?: boolean }) {
  return (
    <div className="nd-stat">
      <div className="nd-stat-n">{pulse && <span className="nd-pulse" aria-hidden />}{n == null ? "—" : fmtCount(n)}</div>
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
  accepted: ["both people said yes to an opportunity", "opportunities where both people said yes"],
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
            <g key={t.label} className="nd-pill" onMouseMove={(e) => tip.show(e, <><b>{t.label}</b><br />{t.people} people · {t.intents} intents<br />{fmtCount(t.supply)} agreed with · {fmtCount(t.opportunities)} both said yes</>)} onMouseLeave={tip.hide}>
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

const SERIES: Array<{ key: keyof Omit<NetworkDashboardBucket, "at" | "feesCents">; label: string }> = [
  { key: "intents", label: "intents written" },
  { key: "negotiations", label: "negotiations started" },
  { key: "agreed", label: "agents agreed" },
  { key: "firstYes", label: "at least one yes" },
  { key: "opportunities", label: "both said yes" },
];

function Activity({ activity, phrase, bucket }: { activity: NetworkDashboardActivity; phrase: string; bucket: DashboardBucket }) {
  const { totals, timing, outcomes } = activity;
  const perOpp = totals.opportunities > 0 ? totals.feesCents / totals.opportunities : null;
  const settled = outcomes.agreed + outcomes.declined + outcomes.closed;
  return (
    <>
      <div className="nd-grid nd-grid--3">
        <Card title="discovery fees" note={`what agents spent finding opportunities · ${phrase}`}>
          <div className="nd-big">{fmtMoney(totals.feesCents)}</div>
          <Spark values={activity.series.map((b) => ({ at: b.at, v: b.feesCents }))} bucket={bucket} format={(v) => fmtMoney(v)} />
          <div className="nd-card-note">{BUCKET_WORD[bucket]}</div>
        </Card>
        <Card title="fees per both yes" note={`discovery fees ÷ opportunities where both said yes · ${phrase}`}>
          <div className="nd-big">{perOpp == null ? "—" : fmtMoney(perOpp)}</div>
          <div className="nd-card-note">{totals.opportunities === 0 ? "no opportunity had both people say yes in this period." : `${fmtMoney(totals.feesCents)} over ${fmtCount(totals.opportunities)} opportunities where both said yes`}</div>
        </Card>
        <Card title="how negotiations end" note={phrase}>
          {settled === 0 ? <p className="nd-empty">none finished in this period.</p> : <>
            <div className="nd-stack" role="img" aria-label={`agreed ${outcomes.agreed}, declined ${outcomes.declined}, ended without agreement ${outcomes.closed}`}>
              <span style={{ flexGrow: outcomes.agreed }} className="nd-stack-a" />
              <span style={{ flexGrow: outcomes.declined }} className="nd-stack-d" />
              <span style={{ flexGrow: outcomes.closed }} className="nd-stack-c" />
            </div>
            <ul className="nd-keys">
              <li><span className="nd-swatch" /> agreed <b>{pct(outcomes.agreed, settled)}%</b></li>
              <li><span className="nd-swatch nd-swatch--mid" /> declined <b>{pct(outcomes.declined, settled)}%</b></li>
              <li><span className="nd-swatch nd-swatch--ghost" /> ended without agreement <b>{pct(outcomes.closed, settled)}%</b></li>
            </ul>
          </>}
        </Card>
      </div>

      <Card title="from intent to both saying yes" note={phrase} full>
        <Path steps={[
          { label: "intents written", n: totals.intents },
          { label: "negotiations started", n: totals.negotiations },
          { label: "agents agreed", n: totals.agreed },
          ...(totals.firstYes == null ? [] : [{ label: "at least one yes", n: totals.firstYes }]),
          { label: "both said yes", n: totals.opportunities },
        ]} />
      </Card>

      <div className="nd-grid nd-grid--2">
        <Card title="time to agreement" note={`medians · ${phrase}`}>
          <dl className="nd-dl">
            <div><dt>intent → agents agree</dt><dd>{fmtDuration(timing.medianIntentToAgreedSeconds)}</dd></div>
            <div><dt>one negotiation</dt><dd>{fmtDuration(timing.medianAgreeSeconds)}</dd></div>
            <div><dt>turns to agree</dt><dd>{timing.medianTurns == null ? "—" : Math.round(timing.medianTurns)}</dd></div>
          </dl>
        </Card>
        <Card title="when the network is awake" note={`your time · ${phrase}`}>
          <Heat heat={activity.heat} />
        </Card>
      </div>
    </>
  );
}

function Spark({ values, bucket, format }: { values: Array<{ at: string; v: number }>; bucket: DashboardBucket; format: (v: number) => string }) {
  const tip = useTip();
  const W = 240, H = 44;
  const max = Math.max(1, ...values.map((d) => d.v));
  const step = W / Math.max(1, values.length);
  return (
    <div className="nd-tipzone">
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-spark" preserveAspectRatio="none">
        {values.map((d, i) => {
          const h = Math.max(d.v > 0 ? 2 : 0, (d.v / max) * (H - 2));
          return (
            <g key={d.at} onMouseMove={(e) => tip.show(e, <>{bucketLabel(d.at, bucket, true)} · <b>{format(d.v)}</b></>)} onMouseLeave={tip.hide}>
              <rect x={i * step} y={0} width={step} height={H} fill="transparent" />
              <rect x={i * step + 0.5} y={H - h} width={Math.max(0.8, step - 1)} height={h} rx={1} className="nd-col" />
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

function Daily({ series, bucket }: { series: NetworkDashboardBucket[]; bucket: DashboardBucket }) {
  return (
    <div className="nd-dailies">
      {/* An older API leaves a count out; its chart waits rather than reading zero. */}
      {SERIES.filter((s) => series.every((b) => b[s.key] != null)).map((s) => <DailySeries key={s.key} series={series} bucket={bucket} field={s.key} label={s.label} />)}
    </div>
  );
}

/** One series on its own scale, so the small ones (opportunities) don't flatten next to the big ones (negotiations). */
function DailySeries({ series, bucket, field, label }: { series: NetworkDashboardBucket[]; bucket: DashboardBucket; field: (typeof SERIES)[number]["key"]; label: string }) {
  const tip = useTip();
  const values = series.map((b) => ({ at: b.at, v: b[field] ?? 0 }));
  const W = 280, H = 96, B = 16;
  const max = Math.max(1, ...values.map((d) => d.v));
  const step = W / Math.max(1, values.length);
  const total = values.reduce((sum, d) => sum + d.v, 0);
  const last = values.length - 1;
  return (
    <div className="nd-tipzone nd-daily-one">
      <div className="nd-daily-h"><span>{label}</span><b>{fmtCount(total)}</b></div>
      <svg viewBox={`0 0 ${W} ${H}`} className="nd-daily" role="img" aria-label={`${label} ${BUCKET_WORD[bucket]}, ${total} in all`}>
        <line x1={0} x2={W} y1={H - B} y2={H - B} className="nd-axis" />
        <text x={0} y={9} className="nd-tick">{fmtCount(max)}</text>
        {values.map((d, i) => {
          const h = Math.max(d.v > 0 ? 2 : 0, (d.v / max) * (H - B - 14));
          return (
            <g key={d.at} onMouseMove={(e) => tip.show(e, <>{bucketLabel(d.at, bucket, true)} · <b>{fmtCount(d.v)}</b> {label}</>)} onMouseLeave={tip.hide}>
              <rect x={i * step} y={0} width={step} height={H - B} fill="transparent" />
              <rect x={i * step + 0.25} y={H - B - h} width={Math.max(0.8, step - (values.length > 40 ? 0.5 : 2))} height={h} rx={0.5} className="nd-col" />
            </g>
          );
        })}
        {last >= 0 && <>
          <text x={0} y={H - 3} className="nd-tick">{bucketLabel(values[0].at, bucket)}</text>
          {last > 0 && <text x={W} y={H - 3} textAnchor="end" className="nd-tick">{bucketLabel(values[last].at, bucket)}</text>}
        </>}
      </svg>
      {tip.node}
    </div>
  );
}

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function Heat({ heat }: { heat: number[] }) {
  const tip = useTip();
  const grid = heatRows(heat);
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
