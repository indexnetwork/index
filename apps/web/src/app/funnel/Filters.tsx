import { useEffect, useRef, useState, type ReactNode } from "react";

import type { FunnelSource, FunnelUserHit } from "@/services/funnel";

import { NO_FILTERS, PRESETS, type FilterState } from "./filter-state";

const SOURCES: { s: FunnelSource; label: string; title: string }[] = [
  { s: "all", label: "everyone", title: "Everyone, however they arrived" },
  { s: "web", label: "web", title: "Joined on the web, with no agent connected in their first hour" },
  { s: "mcp", label: "mcp", title: "An agent connected for them over MCP (or with an API key) within an hour of joining" },
];

const fmt = (n: number) => n.toLocaleString("en-US");
const todayIso = () => new Date().toISOString().slice(0, 10);
const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function rangeWords(f: FilterState): string {
  if (f.range !== "custom") return PRESETS.find((p) => p.r === f.range)?.label ?? "any time";
  if (f.from && f.to) return `${shortDate(f.from)} – ${shortDate(f.to)}`;
  if (f.from) return `since ${shortDate(f.from)}`;
  if (f.to) return `until ${shortDate(f.to)}`;
  return "any time";
}

type Open = "joined" | "network" | "person" | null;

/** One filter: a small label over its value, opening a panel below. */
function Field({ id, label, value, active, open, setOpen, onClear, disabled, children }: {
  id: Exclude<Open, null>;
  label: string;
  value: string;
  active: boolean;
  open: Open;
  setOpen: (o: Open) => void;
  onClear: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  const isOpen = open === id;
  return (
    <div className="fn-f" data-active={active} data-open={isOpen} data-disabled={disabled || undefined}>
      <button type="button" className="fn-f-btn" aria-expanded={isOpen} aria-haspopup="dialog" disabled={disabled}
        onClick={() => setOpen(isOpen ? null : id)}>
        <span className="fn-f-label">{label}</span>
        <span className="fn-f-value">{value}<i aria-hidden="true">▾</i></span>
      </button>
      {active && !disabled && (
        <button type="button" className="fn-f-clear" aria-label={`Clear ${label}`} onClick={onClear}>×</button>
      )}
      {isOpen && <div className="fn-f-panel" role="dialog" aria-label={label}>{children}</div>}
    </div>
  );
}

/**
 * The funnel's filters, in one bar: join date, network and how people arrived
 * combine; a person replaces them with that person's matches.
 */
export function FilterBar({ value, onChange, networks, sources, personName, searchPeople }: {
  value: FilterState;
  onChange: (next: Partial<FilterState>) => void;
  networks: { id: string; title: string; members: number }[];
  sources: { web: number; mcp: number } | null;
  personName: string | null;
  searchPeople: (q: string) => Promise<FunnelUserHit[]>;
}) {
  const [open, setOpen] = useState<Open>(null);
  const [netQ, setNetQ] = useState("");
  const [personQ, setPersonQ] = useState("");
  const [hits, setHits] = useState<FunnelUserHit[]>([]);
  const [from, setFrom] = useState(value.from ?? "");
  const [to, setTo] = useState(value.to ?? "");
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const panel = bar.current?.querySelector('[data-open="true"]');
      if (panel && !panel.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(null); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (open !== "person" || personQ.trim().length < 2) return;
    const t = setTimeout(() => { searchPeople(personQ).then(setHits).catch(() => setHits([])); }, 200);
    return () => clearTimeout(t);
  }, [open, personQ, searchPeople]);

  const pick = (next: Partial<FilterState>) => { onChange(next); setOpen(null); };
  const person = Boolean(value.person);
  const net = networks.find((n) => n.id === value.network);
  const netHits = networks.filter((n) => n.title.toLowerCase().includes(netQ.trim().toLowerCase()));
  const shownHits = personQ.trim().length >= 2 ? hits : [];
  const anyActive = value.range !== "all" || value.network || value.source !== "all" || person;
  const lockTitle = person ? "Clear the person to filter everyone" : undefined;

  return (
    <div className="fn-filters" ref={bar}>
      <Field id="joined" label="joined" value={rangeWords(value)} active={value.range !== "all"} open={open} setOpen={setOpen}
        onClear={() => onChange({ range: "all", from: null, to: null })} disabled={person}>
        <ul className="fn-f-list">
          {PRESETS.map((p) => (
            <li key={p.r}>
              <button type="button" aria-pressed={value.range === p.r} onClick={() => pick({ range: p.r, from: null, to: null })}>{p.label}</button>
            </li>
          ))}
        </ul>
        <div className="fn-f-custom">
          <span className="fn-f-hint">between</span>
          <input type="date" value={from} max={to || todayIso()} onChange={(e) => setFrom(e.target.value)} aria-label="Joined from" />
          <span className="fn-f-hint">and</span>
          <input type="date" value={to} min={from || undefined} max={todayIso()} onChange={(e) => setTo(e.target.value)} aria-label="Joined until" />
          <button type="button" className="fn-do" disabled={!from && !to}
            onClick={() => pick({ range: "custom", from: from || null, to: to || null })}>apply</button>
        </div>
      </Field>

      <Field id="network" label="network" value={net?.title ?? "all networks"} active={Boolean(value.network)} open={open} setOpen={setOpen}
        onClear={() => onChange({ network: null })} disabled={person}>
        <input className="fn-f-search" autoFocus placeholder="find a network" value={netQ} onChange={(e) => setNetQ(e.target.value)} />
        <ul className="fn-f-list fn-f-scroll">
          {!netQ && <li><button type="button" aria-pressed={!value.network} onClick={() => pick({ network: null })}>all networks</button></li>}
          {netHits.map((n) => (
            <li key={n.id}>
              <button type="button" aria-pressed={value.network === n.id} onClick={() => pick({ network: n.id })}>
                {n.title}<em>{fmt(n.members)}</em>
              </button>
            </li>
          ))}
          {netHits.length === 0 && <li className="fn-f-hint">no network matches</li>}
        </ul>
      </Field>

      <div className="fn-f fn-f-seg" data-active={value.source !== "all"} data-disabled={person || undefined} title={lockTitle}>
        <span className="fn-f-label">came from</span>
        <div className="fn-seg" role="group" aria-label="Came from">
          {SOURCES.map((x) => (
            <button key={x.s} type="button" aria-pressed={value.source === x.s} title={x.title} disabled={person}
              onClick={() => onChange({ source: x.s })}>
              {x.label}{x.s !== "all" && sources ? <em>{fmt(sources[x.s])}</em> : null}
            </button>
          ))}
        </div>
      </div>

      <span className="fn-spacer" />

      <Field id="person" label="one person" value={personName ?? "everyone"} active={person} open={open} setOpen={setOpen}
        onClear={() => onChange({ person: null })}>
        <input className="fn-f-search" autoFocus placeholder="name, email or handle" value={personQ} onChange={(e) => setPersonQ(e.target.value)} />
        <ul className="fn-f-list fn-f-scroll">
          {shownHits.map((h) => (
            <li key={h.id}>
              <button type="button" onClick={() => { pick({ person: h.id }); setPersonQ(""); }}>
                {h.name || h.email}<em>{h.email}</em>
              </button>
            </li>
          ))}
          {personQ.trim().length < 2 && <li className="fn-f-hint">type two letters to search</li>}
        </ul>
      </Field>

      {anyActive && <button type="button" className="fn-f-reset" onClick={() => onChange(NO_FILTERS)}>clear all</button>}
    </div>
  );
}
