import { useState } from "react";

import type { FunnelTimeline } from "@/services/funnel";

const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (x: number) => `${Math.round(x * 100)}%`;

const weekWords = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** Smallest 1/1.5/2/2.5/5 × 10^k at or above m, so the top gridline is a round number. */
function niceMax(m: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, m)));
  for (const f of [1, 1.5, 2, 2.5, 5, 10]) if (f * p >= m) return f * p;
  return 10 * p;
}

/**
 * One step over time: bars are who first reached the step each week; the line
 * below is how many of each week's arrivals went on to the next step by now.
 * Two charts sharing the week axis, never one chart with two scales.
 */
export function Timeline({ t, unit }: { t: FunnelTimeline; unit: "people" | "matches" }) {
  const [hover, setHover] = useState<number | null>(null);
  const weeks = t.weeks;
  const n = weeks.length;
  if (n === 0) return null;

  const max = niceMax(Math.max(...weeks.map((w) => w.n)));
  const hasRate = t.nextLabel != null && weeks.some((w) => w.rate != null);
  const x = (i: number) => `${((i + 0.5) / n) * 100}%`;

  // Join neighbouring points; dash any segment that touches a settling week.
  const solid: string[] = [];
  const dashed: string[] = [];
  for (let i = 1; i < n; i += 1) {
    const a = weeks[i - 1];
    const b = weeks[i];
    if (a.rate == null || b.rate == null) continue;
    const seg = `M${i - 0.5},${100 - a.rate * 100}L${i + 0.5},${100 - b.rate * 100}`;
    (a.settling || b.settling ? dashed : solid).push(seg);
  }

  const months = weeks.map((w, i) => (i === 0 || w.week.slice(0, 7) !== weeks[i - 1].week.slice(0, 7)
    ? new Date(`${w.week}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })
    : ""));

  const h = hover == null ? null : weeks[hover];
  const hits = (
    <div className="fn-tl-hits" style={{ gridTemplateColumns: `repeat(${n}, 1fr)` }} onMouseLeave={() => setHover(null)}>
      {weeks.map((w, i) => <span key={w.week} onMouseEnter={() => setHover(i)} />)}
    </div>
  );
  const band = hover != null && <span className="fn-tl-band" style={{ left: `${(hover / n) * 100}%`, width: `${100 / n}%` }} />;

  return (
    <div className="fn-tl">
      <div className="fn-tl-title">reached this step, by week</div>
      <div className="fn-tl-row">
        <div className="fn-tl-axis"><span>{fmt(max)}</span><span>0</span></div>
        <div className="fn-tl-plot fn-tl-bars">
          {band}
          <div className="fn-tl-cols" style={{ gridTemplateColumns: `repeat(${n}, 1fr)` }}>
            {weeks.map((w) => (
              <span key={w.week} className="fn-tl-col">
                {w.n > 0 && <b className={w.partial ? "is-partial" : undefined} style={{ height: `${Math.max(2, (w.n / max) * 100)}%` }} />}
              </span>
            ))}
          </div>
          {hits}
        </div>
      </div>

      {hasRate && (
        <>
          <div className="fn-tl-title">of them, went on to “{t.nextLabel}”</div>
          <div className="fn-tl-row">
            <div className="fn-tl-axis"><span>100%</span><span>50%</span><span>0</span></div>
            <div className="fn-tl-plot fn-tl-rate">
              {band}
              <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" aria-hidden="true">
                {solid.length > 0 && <path d={solid.join("")} className="fn-tl-line" vectorEffect="non-scaling-stroke" />}
                {dashed.length > 0 && <path d={dashed.join("")} className="fn-tl-line is-settling" vectorEffect="non-scaling-stroke" />}
              </svg>
              {weeks.map((w, i) => w.rate != null && (
                <i key={w.week} className={w.settling ? "fn-tl-dot is-settling" : "fn-tl-dot"} style={{ left: x(i), bottom: `${w.rate * 100}%` }} />
              ))}
              {hits}
            </div>
          </div>
        </>
      )}

      <div className="fn-tl-row">
        <div className="fn-tl-axis" />
        <div className="fn-tl-months" style={{ gridTemplateColumns: `repeat(${n}, 1fr)` }}>
          {months.map((m, i) => <span key={weeks[i].week}>{m}</span>)}
        </div>
      </div>

      {h && hover != null && (
        <div className={hover / n < 0.5 ? "fn-tl-tip" : "fn-tl-tip is-right"} style={{ left: `calc(36px + (100% - 36px) * ${(hover + 0.5) / n})` }} role="status">
          <b>Week of {weekWords(h.week)}{h.partial ? " · so far" : ""}</b>
          <span>{fmt(h.n)} {unit} reached this step</span>
          {t.nextLabel && h.n > 0 && (
            <span>
              {fmt(h.next)} went on to “{t.nextLabel}”{h.rate != null ? ` · ${pct(h.rate)}` : ""}
              {h.settling ? " · still settling" : ""}
            </span>
          )}
        </div>
      )}

      {hasRate && (
        <p className="fn-tl-cap">
          Each point is one week's arrivals and the share of them who have reached “{t.nextLabel}” since.
          {t.settleDays != null && ` Hollow points are recent weeks, still settling: three in four who move on do it within ${t.settleDays} days.`}
          {" "}Weeks with fewer than 3 {unit} have no point.
        </p>
      )}
    </div>
  );
}
