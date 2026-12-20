import { useEffect, useRef, useState } from "react";

import UserAvatar from "@/components/UserAvatar";
import type { PickablePerson } from "@/services/introducer";

/**
 * "Someone else in mind": type a name, pick one of your contacts, and they
 * join the people you could introduce to this person. It is the same
 * type-in chip a question's "type your answer…" uses, and the contacts found
 * are chips beside it. The list is your own contacts only, searched by name.
 */
export default function SuggestContact({ forName, search, onPick }: {
  /** First name of the person being helped. */
  forName: string;
  search: (q: string) => Promise<PickablePerson[]>;
  /** Adds the contact; rejects with why when it can't. */
  onPick: (contact: PickablePerson) => Promise<void>;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PickablePerson[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the latest search's answer is shown.
  const asked = useRef(0);
  const term = q.trim();

  useEffect(() => {
    const n = ++asked.current;
    if (!term) return;
    const t = setTimeout(() => {
      search(term)
        .then((people) => { if (n === asked.current) setResults(people); })
        .catch(() => { if (n === asked.current) setResults([]); });
    }, 150);
    return () => clearTimeout(t);
  }, [term, search]);

  const pick = (contact: PickablePerson) => {
    setAdding(true);
    setError(null);
    onPick(contact)
      .then(() => { setQ(""); setResults(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : `couldn't add ${contact.name}.`))
      .finally(() => setAdding(false));
  };

  return (
    <div className="sv-hp-add">
      <div className="sv-chips one">
        <form className="sv-chip ghost sv-chip-own" onSubmit={(event) => event.preventDefault()}>
          <input
            value={q}
            disabled={adding}
            placeholder="someone else…"
            aria-label={`suggest one of your contacts for ${forName}`}
            size={Math.max(15, q.length + 1)}
            onChange={(event) => { setQ(event.target.value); setError(null); }}
          />
        </form>
        {term && (adding ? <span className="sv-via">adding…</span>
          : results === null ? <span className="sv-via">looking…</span>
          : results.length === 0 ? <span className="sv-via">none of your contacts has that name.</span>
          : results.map((contact) => (
            <button key={contact.id} type="button" className="sv-chip sv-hp-pick" title={contact.line ?? undefined} onClick={() => pick(contact)}>
              <UserAvatar id={contact.id} name={contact.name} avatar={contact.avatar} size={18} />
              {contact.name}
            </button>
          )))}
      </div>
      {error && <div className="sv-hp-err">{error}</div>}
    </div>
  );
}
