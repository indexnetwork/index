import { useState } from "react";

import type { FunnelTimeline } from "@/services/funnel";

const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (x: number) => `${Math.round(x * 100)}%`;

const dayWords = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

/** Smallest 1/1.5/2/2.5/5 × 10^k at or above m, so the top gridline is a round number. */
function niceMax(m: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, m)));
  for (const f of [1, 1.5, 2, 2.5, 5, 10]) if (f * p >= m) return f * p;
  return 10 * p;
}

/** "Oct 1" on the first of a month, "15" mid-month, nothing otherwise. */
function tick(iso: string, i: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const date = d.getUTCDate();
  if (date === 1 || i === 0) return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return date === 15 ? "15" : "";
}

/**
 * One step over time, day by day: bars are who first reached the step each
 * day; the line below is the share of the last 7 days' arrivals who went on to
 * the next step by now. Two charts sharing the day axis, never one chart with
 * two scales.
 */
export function Timeline({ t, unit }: { t: FunnelTimeline; unit: "people" | "matches" }) {
  const [hover, setHover] = useState<number | null>(null);
  const days = t.days;
  const n = days.length;
  if (n === 0) return null;

  const max = niceMax(Math.max(...days.map((d) => d.n)));
  const hasRate = t.nextLabel != null && days.some((d) => d.rate != null);

  // Join neighbouring days; dash any segment that touches a settling day.
  const solid: string[] = [];
  const dashed: string[] = [];
  for (let i = 1; i < n; i += 1) {
    const a = days[i - 1];
    const b = days[i];
    if (a.rate == null || b.rate == null) continue;
    const seg = `M${i - 0.5},${100 - a.rate * 100}L${i + 0.5},${100 - b.rate * 100}`;
    (a.settling || b.settling ? dashed : solid).push(seg);
  }

  const h = hover == null ? null : days[hover];
  const cols = { gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` };
  const hits = (
    <div className="fn-tl-hits" style={cols} onMouseLeave={() => setHover(null)}>
      {days.map((d, i) => <span key={d.day} onMouseEnter={() => setHover(i)} />)}
    </div>
  );
  const band = hover != null && <span className="fn-tl-band" style={{ left: `${(hover / n) * 100}%`, width: `${100 / n}%` }} />;

  return (
    <div className="fn-tl">
      <div className="fn-tl-title">reached this step, by day</div>
      <div className="fn-tl-row">
        <div className="fn-tl-axis"><span>{fmt(max)}</span><span>0</span></div>
        <div className="fn-tl-plot fn-tl-bars">
          {band}
          <div className="fn-tl-cols" style={cols}>
            {days.map((d) => (
              <span key={d.day} className="fn-tl-col">
                {d.n > 0 && <b className={d.partial ? "is-partial" : undefined} style={{ height: `${Math.max(2, (d.n / max) * 100)}%` }} />}
              </span>
            ))}
          </div>
          {hits}
        </div>
      </div>

      {hasRate && (
        <>
          <div className="fn-tl-title">of the last {t.rateWindow} days&apos; arrivals, went on to “{t.nextLabel}”</div>
          <div className="fn-tl-row">
            <div className="fn-tl-axis"><span>100%</span><span>50%</span><span>0</span></div>
            <div className="fn-tl-plot fn-tl-rate">
              {band}
              <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" aria-hidden="true">
                {solid.length > 0 && <path d={solid.join("")} className="fn-tl-line" vectorEffect="non-scaling-stroke" />}
                {dashed.length > 0 && <path d={dashed.join("")} className="fn-tl-line is-settling" vectorEffect="non-scaling-stroke" />}
              </svg>
              {h?.rate != null && hover != null && (
                <i className={h.settling ? "fn-tl-dot is-settling" : "fn-tl-dot"} style={{ left: `${((hover + 0.5) / n) * 100}%`, bottom: `${h.rate * 100}%` }} />
              )}
              {hits}
            </div>
          </div>
        </>
      )}

      <div className="fn-tl-row">
        <div className="fn-tl-axis" />
        <div className="fn-tl-months" style={cols}>
          {days.map((d, i) => <span key={d.day}>{tick(d.day, i)}</span>)}
        </div>
      </div>

      {h && hover != null && (
        <div className={hover / n < 0.5 ? "fn-tl-tip" : "fn-tl-tip is-right"} style={{ left: `calc(36px + (100% - 36px) * ${(hover + 0.5) / n})` }} role="status">
          <b>{dayWords(h.day)}{h.partial ? " · so far" : ""}</b>
          <span>{fmt(h.n)} {unit} reached this step</span>
          {t.nextLabel && h.n > 0 && <span>{fmt(h.next)} of them went on to “{t.nextLabel}”</span>}
          {t.nextLabel && (
            <span>
              last {t.rateWindow} days: {h.rate != null ? `${pct(h.rate)} went on` : `under ${t.minBase} ${unit}`}
              {h.settling && h.rate != null ? " · still settling" : ""}
            </span>
          )}
        </div>
      )}

      {hasRate && (
        <p className="fn-tl-cap">
          The line rolls over {t.rateWindow} days: each day, everyone who reached this step that day or in the 6 days before, and the share of them who have reached “{t.nextLabel}” since.
          {t.settleDays != null && ` It is dashed where those days are recent and still settling: three in four who move on do it within ${t.settleDays} day${t.settleDays === 1 ? "" : "s"}.`}
          {` Gaps are where those ${t.rateWindow} days hold fewer than ${t.minBase} ${unit}.`}
        </p>
      )}
    </div>
  );
}
