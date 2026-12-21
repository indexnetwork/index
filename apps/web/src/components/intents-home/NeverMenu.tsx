import { useEffect, useRef, useState } from "react";

/** Which side of a pair to never suggest again: the member, or your contact. */
export type NeverWho = "member" | "contact";

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/** "⋯" beside a contact's actions: a small menu to never suggest either person again. */
export default function NeverMenu({ memberName, contactName, disabled, onNever }: {
  memberName: string;
  contactName: string;
  disabled?: boolean;
  onNever: (who: NeverWho) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [open]);
  const pick = (who: NeverWho) => { setOpen(false); onNever(who); };
  return (
    <span className="sv-never" ref={ref}>
      <button type="button" className="sv-never-dots" disabled={disabled} aria-label="More" title="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg width="15" height="3" viewBox="0 0 15 3" aria-hidden><circle cx="1.5" cy="1.5" r="1.5" /><circle cx="7.5" cy="1.5" r="1.5" /><circle cx="13.5" cy="1.5" r="1.5" /></svg>
      </button>
      {open && (
        <span className="sv-never-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => pick("member")} title={`No more pairs with ${memberName}`}>never suggest {first(memberName)}</button>
          <button type="button" role="menuitem" onClick={() => pick("contact")} title={`Never pair ${contactName}, your contact, with anyone`}>never suggest {first(contactName)}</button>
        </span>
      )}
    </span>
  );
}
