import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { Stage, Window } from "@/components/workbench/Workbench";
import { useAuthContext } from "@/contexts/AuthContext";
import { APIError, useAuthenticatedAPI } from "@/lib/api";
import { createFunnelService, type FunnelBar, type FunnelFilters, type FunnelOverview, type FunnelSource, type FunnelStep } from "@/services/funnel";

import { joinWindow, type FilterState, type FunnelRange } from "./filter-state";
import { FilterBar } from "./Filters";
import { Timeline } from "./Timeline";

import "./funnel.css";

const RANGES: FunnelRange[] = ["all", "7d", "30d", "90d", "custom"];
const SOURCE_KEYS: FunnelSource[] = ["all", "web", "mcp"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Filters live in the URL, so a view can be shared or bookmarked. */
function readFilters(params: URLSearchParams): FilterState {
  const range = params.get("range") as FunnelRange | null;
  const source = params.get("source") as FunnelSource | null;
  const date = (k: string) => (DATE.test(params.get(k) ?? "") ? params.get(k) : null);
  return {
    range: range && RANGES.includes(range) ? range : "all",
    from: date("from"),
    to: date("to"),
    network: params.get("network") || null,
    source: source && SOURCE_KEYS.includes(source) ? source : "all",
    person: params.get("person") || null,
  };
}

function writeFilters(f: FilterState, step: string | null): URLSearchParams {
  const p = new URLSearchParams();
  if (f.person) p.set("person", f.person);
  else {
    if (f.range !== "all") p.set("range", f.range);
    if (f.range === "custom" && f.from) p.set("from", f.from);
    if (f.range === "custom" && f.to) p.set("to", f.to);
    if (f.network) p.set("network", f.network);
    if (f.source !== "all") p.set("source", f.source);
  }
  if (step) p.set("step", step);
  return p;
}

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
  const filters = readFilters(params);
  const step = params.get("step");
  const { from, to } = joinWindow(filters);
  const query: FunnelFilters = { network: filters.network, from, to, source: filters.source, person: filters.person };
  const key = JSON.stringify([query, step]);

  const [loaded, setLoaded] = useState<{ key: string; data: FunnelOverview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) navigate("/", { replace: true });
  }, [isAuthenticated, isLoading, navigate]);

  /** Change filters (which resets the step) or just the step. */
  const update = (next: Partial<FilterState> & { step?: string | null }) => {
    const { step: nextStep, ...rest } = next;
    const changed = Object.keys(rest).length > 0;
    setParams(writeFilters({ ...filters, ...rest }, changed ? null : nextStep ?? step));
  };

  useEffect(() => {
    if (!isAuthenticated) return;
    let active = true;
    const [q, s] = JSON.parse(key) as [FunnelFilters, string | null];
    service.overview(q, s)
      .then((res) => { if (active) { setLoaded({ key, data: res }); setError(null); } })
      .catch((err) => {
        if (!active) return;
        if (err instanceof APIError && err.status === 403) setForbidden(true);
        else setError(err instanceof Error ? err.message : "Couldn't load the funnel");
      });
    return () => { active = false; };
  }, [isAuthenticated, service, key]);

  const searchPeople = useCallback((q: string) => service.searchPeople(q), [service]);
  const data = loaded?.data ?? null;
  const shown = loaded?.key === key ? loaded.data : null;
  const loading = !shown && !error && !forbidden;
  const line = shown ? insight(shown) : null;
  const top = shown?.steps[0]?.n || 1;

  const download = async () => {
    if (!shown?.view) return;
    setDownloading(true);
    try {
      const people = await service.stuck(query, shown.view.k);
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
              <FilterBar value={filters} onChange={update} networks={data?.options.networks ?? []}
                sources={data?.options.sources ?? null} personName={filters.person && data?.filters.person === filters.person ? data.scopeLabel : null}
                searchPeople={searchPeople} />
              <p className="fn-scope">
                {shown ? (
                  <>
                    <b>{fmt(shown.steps[0]?.n ?? 0)}</b> {shown.unit === "people" ? (shown.steps[0]?.n === 1 ? "person" : "people") : "matches"}
                    {" · "}{shown.scopeLabel}
                    <span className="fn-muted"> · as of {new Date(shown.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  </>
                ) : loading ? <span className="fn-muted">loading…</span> : null}
              </p>

              {error && <p className="fn-error">{error}</p>}
              {shown && shown.steps[0]?.n === 0 && <p className="fn-muted">Nobody matches these filters.</p>}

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
                          onClick={() => update({ step: s.k })}>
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

                  {shown.view && <StepView view={shown.view} showNetworks={!filters.network} onFocus={(nid) => update({ network: nid })} onDownload={download} downloading={downloading} />}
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

function StepView({ view, showNetworks, onFocus, onDownload, downloading }: {
  view: NonNullable<FunnelOverview["view"]>;
  showNetworks: boolean;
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

      {showNetworks && view.networks && view.networks.length > 0 && (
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
