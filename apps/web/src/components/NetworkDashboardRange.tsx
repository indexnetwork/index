import { useEffect, useRef, useState } from "react";

import { localDay, RANGE_GROUPS, rangeLabel, shiftRange, type DashboardRangeChoice, type NetworkDashboardRange } from "@/lib/network-dashboard";

const BY_KEY = new Map(RANGE_GROUPS.flat().map((p) => [p.key, p.preset]));

/** Whether a key press belongs to something the person is typing in. */
function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
}

/**
 * The period every card reads: presets in groups, a custom range of days,
 * and ‹ › to step to the period before or after. Single-letter shortcuts
 * pick a preset from anywhere on the page.
 */
export function RangePicker({ choice, range, now, onChange }: {
  choice: DashboardRangeChoice;
  /** The page's clock. */
  now: number;
  /** The period the server resolved, for stepping; missing until the first load. */
  range?: NetworkDashboardRange;
  onChange: (next: DashboardRangeChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const today = localDay(new Date(now));
  const [from, setFrom] = useState(choice.from ?? today);
  const [to, setTo] = useState(choice.to ?? today);
  const box = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onChange);
  useEffect(() => { changeRef.current = onChange; }, [onChange]);

  const openCustom = () => {
    setFrom(choice.from ?? (range ? localDay(new Date(range.from)) : today));
    setTo(choice.to ?? (range ? localDay(new Date(new Date(range.to).getTime() - 1)) : today));
    setCustom(true);
    setOpen(true);
  };
  const openCustomRef = useRef(openCustom);
  useEffect(() => { openCustomRef.current = openCustom; });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); setCustom(false); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      const preset = BY_KEY.get(e.key.toLowerCase());
      if (!preset) return;
      e.preventDefault();
      if (preset === "custom") { openCustomRef.current(); return; }
      changeRef.current({ preset });
      setOpen(false);
      setCustom(false);
    };
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) { setOpen(false); setCustom(false); } };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onDown); };
  }, []);

  const steppable = !!range && choice.preset !== "realtime" && choice.preset !== "all";
  const canBack = steppable && new Date(range!.from).getTime() > new Date(range!.min).getTime();
  // A period that reaches now has nothing after it.
  const canForward = steppable && now - new Date(range!.to).getTime() > 60_000;

  return (
    <div className="nd-range" ref={box}>
      <div className="nd-range-btn">
        <button type="button" className="nd-range-main" aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen((o) => !o); setCustom(false); }}>
          <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden><rect x="1.5" y="2.5" width="13" height="12" rx="1.5" fill="none" stroke="currentColor" /><path d="M1.5 6h13M5 1v3M11 1v3" stroke="currentColor" /></svg>
          {rangeLabel(choice)}
        </button>
        <button type="button" className="nd-range-step" aria-label="the period before" disabled={!canBack} onClick={() => range && onChange(shiftRange(range, -1))}>‹</button>
        <button type="button" className="nd-range-step" aria-label="the period after" disabled={!canForward} onClick={() => range && onChange(shiftRange(range, 1))}>›</button>
      </div>
      {open && (
        <div className="nd-range-menu" role="menu">
          {custom ? (
            <form className="nd-range-custom" onSubmit={(e) => { e.preventDefault(); if (from <= to) { onChange({ preset: "custom", from, to }); setOpen(false); setCustom(false); } }}>
              <label>from<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
              <label>to<input type="date" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} /></label>
              <div className="nd-range-actions">
                <button type="button" onClick={() => setCustom(false)}>back</button>
                <button type="submit" className="nd-range-apply" disabled={!from || !to || from > to}>apply</button>
              </div>
            </form>
          ) : RANGE_GROUPS.map((group, g) => (
            <div key={g} className="nd-range-group">
              {group.map((p) => (
                <button key={p.preset} type="button" role="menuitemradio" aria-checked={choice.preset === p.preset}
                  onClick={() => { if (p.preset === "custom") { openCustom(); return; } onChange({ preset: p.preset }); setOpen(false); }}>
                  <span>{p.label}</span>
                  {choice.preset === p.preset && <span className="nd-range-check" aria-hidden>✓</span>}
                  <kbd>{p.key.toUpperCase()}</kbd>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
