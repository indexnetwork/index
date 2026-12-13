import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { Stage, Window } from "@/components/workbench/Workbench";
import { useAuthContext } from "@/contexts/AuthContext";
import { APIError, useAuthenticatedAPI } from "@/lib/api";
import { createFunnelService, type FunnelBar, type FunnelLens, type FunnelOverview, type FunnelSource, type FunnelStep, type FunnelUserHit } from "@/services/funnel";

import { Timeline } from "./Timeline";

import "./funnel.css";

const LENSES: { l: FunnelLens; label: string }[] = [
  { l: "all", label: "all of index" },
  { l: "network", label: "a network" },
  { l: "cohort", label: "a join week" },
  { l: "person", label: "a person" },
];

const SOURCES: { s: FunnelSource; label: string; title: string }[] = [
  { s: "all", label: "everyone", title: "Everyone, however they arrived" },
  { s: "web", label: "web", title: "Joined on the web, with no agent connected in their first hour" },
  { s: "mcp", label: "mcp", title: "An agent connected for them over MCP (or with an API key) within an hour of joining" },
];

const fmt = (n: number) => n.toLocaleString("en-US");
/** Under a week a timeline is a few bars and says nothing. */
const MIN_TIMELINE_DAYS = 7;
const pct = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);

/** One sentence that says where to look first. */
function insight(data: FunnelOverview): string | null {
  const steps = data.steps.filter((s) => s.recorded);
  if (!data.steps[0]?.ref) {
    let lo: FunnelStep | null = null;
    let prev: FunnelStep | null = null;
    for (let i = 1; i < steps.length; i += 1) {
      if (steps[i].rate == null || (steps[i - 1].n ?? 0) < 5) continue;
      if (!lo || steps[i].rate! < lo.rate!) { lo = steps[i]; prev = steps[i - 1]; }
    }
    if (!lo || !prev) return null;
    const unit = data.unit === "people" ? "people" : "matches";
    return `Biggest drop: "${prev.label}" → "${lo.label}". Only ${pct(lo.rate)} of ${unit} make it.`;
  }
  let worst: FunnelStep | null = null;
  let prev: FunnelStep | null = null;
  let gap = 0;
  for (let i = 1; i < steps.length; i += 1) {
    const s = steps[i];
    if (s.rate == null || s.ref?.rate == null || (steps[i - 1].n ?? 0) < 5) continue;
    const d = s.rate - s.ref.rate;
    if (d < gap) { gap = d; worst = s; prev = steps[i - 1]; }
  }
  if (!worst || !prev || gap > -0.04) return `${data.scopeLabel}: as good as all of Index at every step.`;
  return `Biggest gap vs all of Index: "${prev.label}" → "${worst.label}", ${pct(worst.rate)} vs ${pct(worst.ref?.rate)}.`;
}

function Bars({ rows, note }: { rows: FunnelBar[]; note?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <div className="fn-bars">
      {rows.map((r) => (
        <div className="fn-bar-row" key={r.label}>
          <span className="fn-bar-label">{r.label}</span>
          <span className="fn-bar-track"><b style={{ width: `${Math.max(r.n ? 1 : 0, (r.n / max) * 100)}%` }} /></span>
          <span className="fn-bar-n">{fmt(r.n)}{note && r.note ? <em> · {r.note}</em> : null}</span>
        </div>
      ))}
    </div>
  );
}

function downloadCsv(name: string, rows: Record<string, unknown>[]) {
  if (rows.length === 0) return;
  const cols = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export default function FunnelPage() {
  const navigate = useNavigate();
  const { isAuthenticated, isLoading } = useAuthContext();
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createFunnelService(api), [api]);
  const [params, setParams] = useSearchParams();
  const lens = (LENSES.some((x) => x.l === params.get("lens")) ? params.get("lens") : "all") as FunnelLens;
  const id = params.get("id");
  const step = params.get("step");
  const source = (SOURCES.some((x) => x.s === params.get("source")) ? params.get("source") : "all") as FunnelSource;

  const [data, setData] = useState<FunnelOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<FunnelUserHit[]>([]);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) navigate("/", { replace: true });
  }, [isAuthenticated, isLoading, navigate]);

  const set = (next: { lens?: FunnelLens; id?: string | null; step?: string | null; source?: FunnelSource }) => {
    const p = new URLSearchParams();
    const l = next.lens ?? lens;
    const i = "id" in next ? next.id : id;
    const s = "step" in next ? next.step : step;
    const src = next.source ?? source;
    if (l !== "all") p.set("lens", l);
    if (i && l !== "all") p.set("id", i);
    if (s) p.set("step", s);
    if (src !== "all" && l !== "person") p.set("source", src);
    setParams(p);
  };

  useEffect(() => {
    if (!isAuthenticated) return;
    // A network or week with none picked yet opens on the first one; a person waits for a search.
    const pickFirst = lens !== "all" && !id;
    if (pickFirst && lens === "person") return;
    if (pickFirst && data) {
      const first = lens === "network" ? data.options.networks[0]?.id : data.options.cohorts[0]?.id;
      if (first) set({ id: first, step: null });
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    (pickFirst ? service.overview("all", null, null, "all") : service.overview(lens, id, step, source))
      .then((res) => { if (active) setData(res); })
      .catch((err) => {
        if (!active) return;
        if (err instanceof APIError && err.status === 403) setForbidden(true);
        else setError(err instanceof Error ? err.message : "Couldn't load the funnel");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, service, lens, id, step, source, Boolean(data)]);

  useEffect(() => {
    if (lens !== "person" || q.trim().length < 2) return;
    const t = setTimeout(() => {
      service.searchPeople(q).then(setHits).catch(() => setHits([]));
    }, 200);
    return () => clearTimeout(t);
  }, [lens, q, service]);

  const shownHits = lens === "person" && q.trim().length >= 2 ? hits : [];
  const shown = data && data.lens === lens && (lens === "all" || data.id === id) && (lens === "person" || data.source === source) ? data : null;
  const line = shown ? insight(shown) : null;
  const top = shown?.steps[0]?.n || 1;

  const download = async () => {
    if (!shown?.view) return;
    setDownloading(true);
    try {
      const people = await service.stuck(lens, id, shown.view.k, source);
      downloadCsv(`index-funnel-${shown.scopeLabel.replace(/\W+/g, "-").toLowerCase()}-${shown.view.k}.csv`, people as unknown as Record<string, unknown>[]);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Stage width={1080}>
      <Window title="funnel" onClose={() => navigate("/")} style={{ height: "100%" }}>
        <div className="mac-scroll fn-root">
          {forbidden ? (
            <p className="fn-muted">The funnel is for Index staff.</p>
          ) : (
            <>
              <div className="fn-lensbar">
                <span className="fn-label">whose funnel</span>
                <div className="fn-pills" role="group" aria-label="Lens">
                  {LENSES.map((x) => (
                    <button key={x.l} type="button" className="fn-pill" aria-pressed={lens === x.l}
                      onClick={() => set({ lens: x.l, id: null, step: null })}>{x.label}</button>
                  ))}
                </div>
                {lens === "network" && data && (
                  <select className="fn-select" value={id ?? ""} onChange={(e) => set({ id: e.target.value, step: null })}>
                    {data.options.networks.map((n) => <option key={n.id} value={n.id}>{n.title} · {fmt(n.members)}</option>)}
                  </select>
                )}
                {lens === "cohort" && data && (
                  <select className="fn-select" value={id ?? ""} onChange={(e) => set({ id: e.target.value, step: null })}>
                    {data.options.cohorts.map((c) => <option key={c.id} value={c.id}>{c.label} · {fmt(c.n)}</option>)}
                  </select>
                )}
                {lens === "person" && (
                  <div className="fn-search">
                    <input className="fn-input" placeholder={shown ? shown.scopeLabel : "find a person"} value={q} onChange={(e) => setQ(e.target.value)} />
                    {shownHits.length > 0 && (
                      <ul className="fn-hits">
                        {shownHits.map((h) => (
                          <li key={h.id}><button type="button" onClick={() => { set({ id: h.id, step: null }); setQ(""); setHits([]); }}>
                            {h.name || h.email} <span className="fn-muted">{h.email}</span>
                          </button></li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                <span className="fn-spacer" />
                <span className="fn-muted fn-small">{loading ? "loading…" : shown ? `all time · as of ${new Date(shown.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
              </div>
              {lens !== "person" && (
                <div className="fn-lensbar">
                  <span className="fn-label">came from</span>
                  <div className="fn-pills" role="group" aria-label="Source">
                    {SOURCES.map((x) => (
                      <button key={x.s} type="button" className="fn-pill" aria-pressed={source === x.s} title={x.title}
                        onClick={() => set({ source: x.s, step: null })}>
                        {x.label}{x.s !== "all" && data ? ` · ${fmt(data.options.sources[x.s])}` : ""}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {error && <p className="fn-error">{error}</p>}
              {lens === "person" && !id && <p className="fn-muted">Find a person to see how far each of their matches got.</p>}

              {shown && (
                <>
                  {line && <p className="fn-insight">{line}</p>}
                  <div className="fn-label">{shown.unit === "people" ? "people who reached each step" : `${shown.scopeLabel}'s matches at each step`} · pick a step</div>
                  <div className="fn-rail" role="tablist" style={{ gridTemplateColumns: `repeat(${shown.steps.length}, minmax(0, 1fr))` }}>
                    {shown.steps.map((s) => {
                      const h = s.n == null ? 0 : Math.max(2, (s.n / top) * 72);
                      const refH = s.ref && shown.steps[0].ref?.n ? (s.ref.n / shown.steps[0].ref.n) * 72 : null;
                      return (
                        <button key={s.k} type="button" role="tab" aria-selected={shown.step === s.k}
                          className={s.recorded ? "fn-step" : "fn-step fn-step-off"} title={s.def}
                          onClick={() => set({ step: s.k })}>
                          <span className="fn-step-name">{s.label}</span>
                          <span className="fn-step-col">
                            {s.recorded ? <span className="fn-step-bar" style={{ height: h }} /> : <span className="fn-step-ghost" />}
                            {refH != null && <span className="fn-step-ref" style={{ bottom: refH - 1 }} />}
                          </span>
                          <span className="fn-step-n">{s.n == null ? "—" : fmt(s.n)}</span>
                          <span className="fn-step-rate">
                            {!s.recorded ? "not recorded" : s.rate == null ? " " : pct(s.rate)}
                            {s.ref?.rate != null ? ` · all ${pct(s.ref.rate)}` : ""}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="fn-key">
                    <span><i className="fn-key-bar" />reached this step</span>
                    {shown.steps[0].ref && <span><i className="fn-key-ref" />all of Index</span>}
                    <span>% = share who made it from the step before</span>
                  </div>

                  {shown.view && <StepView view={shown.view} lens={lens} onFocus={(nid) => set({ lens: "network", id: nid })} onDownload={download} downloading={downloading} />}
                  {shown.person && (
                    <section className="fn-view">
                      <header className="fn-view-head"><h2>{shown.person.label}</h2><span className="fn-muted">{shown.person.def} · {shown.scopeLabel}</span></header>
                      <div className="fn-kpis">
                        <div className="fn-kpi"><b>{fmt(shown.person.reached)}</b><span>matches reached this step</span></div>
                        <div className="fn-kpi"><b>{pct(shown.person.rate)}</b><span>from the step before</span></div>
                        <div className="fn-kpi"><b>{fmt(shown.person.stuckN)}</b><span>{shown.person.k === "talked" ? "talked" : "went no further"}</span></div>
                      </div>
                      {shown.person.timeline && shown.person.timeline.days.length >= MIN_TIMELINE_DAYS && (
                        <div className="fn-block"><h3>over time</h3><Timeline t={shown.person.timeline} unit="matches" /></div>
                      )}
                      {shown.person.breakdown.length > 0 && (
                        <div className="fn-block"><h3>where they stopped</h3><Bars rows={shown.person.breakdown} /></div>
                      )}
                      <div className="fn-block">
                        <h3>{shown.person.k === "talked" ? "matches that turned into a conversation" : "matches that stopped here"}</h3>
                        <ul className="fn-list">
                          {shown.person.items.map((it) => (
                            <li key={it.opportunityId}>
                              <div><div className="fn-who">{it.other}</div><div className="fn-muted fn-small">{it.detail}{it.network ? ` · ${it.network}` : ""} · {it.days === 0 ? "today" : it.days === 1 ? "1 day ago" : `${it.days} days ago`}</div></div>
                              {it.otherUsername && <Link className="fn-open" to={`/u/${it.otherUsername}`}>open ›</Link>}
                            </li>
                          ))}
                        </ul>
                        {shown.person.moreItems > 0 && <p className="fn-muted fn-small">and {fmt(shown.person.moreItems)} more</p>}
                      </div>
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </Window>
    </Stage>
  );
}

function StepView({ view, lens, onFocus, onDownload, downloading }: {
  view: NonNullable<FunnelOverview["view"]>;
  lens: FunnelLens;
  onFocus: (networkId: string) => void;
  onDownload: () => void;
  downloading: boolean;
}) {
  return (
    <section className="fn-view">
      <header className="fn-view-head"><h2>{view.label}</h2><span className="fn-muted">{view.def}</span></header>
      <p className="fn-question">{view.question}</p>

      {view.recorded && (
        <div className="fn-kpis">
          <div className="fn-kpi"><b>{fmt(view.reached)}</b><span>reached this step{view.rate != null ? ` · ${pct(view.rate)} of the step before` : ""}</span></div>
          <div className="fn-kpi"><b>{fmt(view.newLast30)}</b><span>got here in the last 30 days</span></div>
          <div className="fn-kpi"><b>{view.medianDays == null ? "—" : view.medianDays < 1 ? `${Math.max(1, Math.round(view.medianDays * 24))} h` : `${view.medianDays} d`}</b><span>{view.medianFrom ? `median time after "${view.medianFrom}"` : "median time to get here"}</span></div>
          <div className="fn-kpi"><b>{view.stuck ? fmt(view.stuck.n) : "—"}</b><span>{view.stuck ? view.stuck.label : "last recorded step"}</span></div>
        </div>
      )}

      {view.timeline && view.timeline.days.length >= MIN_TIMELINE_DAYS && (
        <div className="fn-block"><h3>over time</h3><Timeline t={view.timeline} unit="people" /></div>
      )}

      {(view.stuck || view.breakdown) && (
        <div className="fn-two">
          {view.stuck && view.stuck.n > 0 && <div className="fn-block"><h3>{view.stuck.agingTitle}</h3><Bars rows={view.stuck.aging} /></div>}
          {view.breakdown && <div className="fn-block"><h3>{view.breakdown.title}</h3><Bars rows={view.breakdown.rows} note /></div>}
        </div>
      )}

      {view.note && <p className="fn-note">{view.note}</p>}

      {view.stuck && view.stuck.n > 0 && (
        <div className="fn-block">
          <h3>do something</h3>
          <div className="fn-act">
            <div><div className="fn-who">Download the {fmt(view.stuck.n)} people who {view.stuck.label}</div><div className="fn-muted fn-small">Name, email and how long they've been here, as a CSV.</div></div>
            <button type="button" className="fn-do" disabled={downloading} onClick={onDownload}>{downloading ? "preparing…" : "download list"}</button>
          </div>
        </div>
      )}

      {view.ideas.length > 0 && (
        <div className="fn-block">
          <h3>ideas, not built yet</h3>
          <ul className="fn-ideas">{view.ideas.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      )}

      {lens === "all" && view.networks && view.networks.length > 0 && (
        <div className="fn-block">
          <h3>networks, fewest moving on first</h3>
          <ul className="fn-list">
            {view.networks.slice(0, 6).map((n) => (
              <li key={n.id}>
                <div><div className="fn-who">{n.title}</div><div className="fn-muted fn-small">{fmt(n.next)} of {fmt(n.reached)} moved on</div></div>
                <div className="fn-right"><span className="fn-rate">{pct(n.rate)}</span><button type="button" className="fn-open" onClick={() => onFocus(n.id)}>focus ›</button></div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {view.people.length > 0 && (
        <div className="fn-block">
          <h3>{view.stuck ? "most recent here" : "most active"}</h3>
          <ul className="fn-list">
            {view.people.map((p) => (
              <li key={p.id}>
                <div><div className="fn-who">{p.name}</div><div className="fn-muted fn-small">{p.detail}</div></div>
                {p.username && <Link className="fn-open" to={`/u/${p.username}`}>open ›</Link>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
export const Component = FunnelPage;
