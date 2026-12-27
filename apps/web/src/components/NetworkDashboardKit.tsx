import { useState, type ReactNode } from "react";

/** Shared pieces of the network dashboard. */

export function Card({ title, note, wide, full, children }: { title: string; note?: string; wide?: boolean; full?: boolean; children: ReactNode }) {
  return (
    <section className={`nd-card${wide ? " nd-card--wide" : ""}${full ? " nd-card--full" : ""}`}>
      <header className="nd-card-h">
        <span className="nd-k">{title}</span>
        {note && <span className="nd-card-note">{note}</span>}
      </header>
      {children}
    </section>
  );
}

/** A tooltip that follows the pointer inside its nearest `.nd-tipzone`. */
export function useTip() {
  const [tip, setTip] = useState<{ x: number; y: number; text: ReactNode } | null>(null);
  const show = (e: React.MouseEvent, text: ReactNode) => {
    const box = (e.currentTarget as Element).closest(".nd-tipzone")?.getBoundingClientRect();
    if (!box) return;
    setTip({ x: e.clientX - box.left, y: e.clientY - box.top, text });
  };
  const node = tip && <div className="nd-tip" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>;
  return { show, hide: () => setTip(null), node };
}

/** Eight weeks as a tiny line, oldest first. */
export function Trend({ values, width = 64, height = 18 }: { values: number[]; width?: number; height?: number }) {
  const max = Math.max(1, ...values);
  const step = width / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(height - 1 - (v / max) * (height - 2)).toFixed(1)}`).join(" ");
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="nd-trend" aria-hidden>
      <polyline points={pts} fill="none" className="nd-trend-l" />
    </svg>
  );
}
