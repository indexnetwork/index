import { useEffect, useRef, useState } from "react";
import { Ghost } from "lucide-react";
import { Link } from "react-router";

import UserAvatar from "@/components/UserAvatar";
import type { MemberIntroOutcome, PickablePerson } from "@/services/introducer";

const first = (name: string) => name.trim().split(/\s+/)[0] || name;
const nameKey = (person: PickablePerson) => person.name.trim().toLowerCase();

/** What tells this person from the others found under the same name: a contact's address, a member's line. Null when the name is enough. */
const apart = (person: PickablePerson, found: PickablePerson[]) => {
  if (found.filter((p) => nameKey(p) === nameKey(person)).length < 2) return null;
  return person.kind === "contact" ? person.email ?? person.line : person.line ?? "no intro yet";
};

/**
 * "Someone else in mind": type a name and pick who you'd introduce to this
 * person. One of your contacts joins the people you could introduce, with an
 * intro to write there. Someone already on Index opens here: you write the
 * intro and send it, and their line stays with what happened. It is the same
 * type-in chip a question's "type your answer…" uses, and the people found
 * are chips beside it; a contact not on Index carries the ghost, and people
 * who share a name each say what tells them apart.
 */
export default function SuggestContact({ forName, search, onPick, onIntroduce, onPickMember, results: shape = "chips" }: {
  /** How the people found are shown: chips beside the field, or a list under it that reads as search results. */
  results?: "chips" | "list";
  /** Picking someone on Index adds them straight away (no intro to write here); rejects with why when it can't. */
  onPickMember?: (member: PickablePerson) => Promise<void>;
  /** First name of the person being helped. */
  forName: string;
  search: (q: string) => Promise<PickablePerson[]>;
  /** Adds the contact; rejects with why when it can't. */
  onPick: (contact: PickablePerson) => Promise<void>;
  /** Introduces someone on Index with your note; rejects with why when it can't. Without it, members are not offered. */
  onIntroduce?: (member: PickablePerson, context: string) => Promise<MemberIntroOutcome | "test">;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PickablePerson[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The member whose intro is being written, and the ones already sent.
  const [writing, setWriting] = useState<{ member: PickablePerson; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<{ member: PickablePerson; line: string }[]>([]);
  // Only the latest search's answer is shown.
  const asked = useRef(0);
  const term = q.trim();
  // The caller may pass a new function each render: only a new term searches again.
  const searchRef = useRef(search);
  useEffect(() => { searchRef.current = search; });

  useEffect(() => {
    const n = ++asked.current;
    if (!term) return;
    const t = setTimeout(() => {
      searchRef.current(term)
        .then((people) => { if (n === asked.current) setResults(people); })
        .catch(() => { if (n === asked.current) setResults([]); });
    }, 150);
    return () => clearTimeout(t);
  }, [term]);

  const found = results?.filter((p) => p.kind === "contact" || onPickMember || (onIntroduce && !sent.some((s) => s.member.id === p.id))) ?? null;

  const pick = (person: PickablePerson) => {
    setError(null);
    if (person.kind === "member" && onPickMember) {
      setAdding(true);
      onPickMember(person)
        .then(() => { setQ(""); setResults(null); })
        .catch((err: unknown) => setError(err instanceof Error ? err.message : `couldn't add ${person.name}.`))
        .finally(() => setAdding(false));
      return;
    }
    if (person.kind === "member") {
      setWriting({ member: person, text: "" });
      setQ("");
      setResults(null);
      return;
    }
    setAdding(true);
    onPick(person)
      .then(() => { setQ(""); setResults(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : `couldn't add ${person.name}.`))
      .finally(() => setAdding(false));
  };

  const said = (outcome: MemberIntroOutcome | "test", name: string) => {
    switch (outcome) {
      case "opened": return "introduced. both agents are talking it over.";
      case "joined": return `introduced. ${name} and ${forName} were already matched; they now see it came from you.`;
      case "connected": return `${name} and ${forName} are already connected.`;
      case "taken": return `someone already introduced ${name} and ${forName}.`;
      case "test": return "test mode: nothing was sent.";
    }
  };

  const introduce = (member: PickablePerson, text: string) => {
    const context = text.trim();
    if (!context || !onIntroduce) return;
    setSending(true);
    setError(null);
    onIntroduce(member, context)
      .then((outcome) => {
        setSent((list) => [...list, { member, line: said(outcome, first(member.name)) }]);
        setWriting(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : `couldn't introduce ${first(member.name)}. try again.`))
      .finally(() => setSending(false));
  };

  const face = (member: PickablePerson) => (
    <Link to={`/u/${member.id}`} className="sv-hp-face" title={`open ${member.name}`}>
      <UserAvatar id={member.id} name={member.name} avatar={member.avatar} size={26} />
    </Link>
  );
  const who = (member: PickablePerson) => (
    <>
      <div className="sv-hp-cn"><Link to={`/u/${member.id}`} className="sv-hp-who" title={`open ${member.name}`}>{member.name}</Link></div>
      {member.line && <div className="sv-hp-cl">{member.line}</div>}
    </>
  );

  return (
    <>
      {sent.map(({ member, line }) => (
        <div key={member.id} className="sv-hp-cand">
          {face(member)}
          <div className="sv-hp-cb">{who(member)}</div>
          <span className="sv-via">{line}</span>
        </div>
      ))}
      {writing && (
        <div className="sv-hp-cand">
          {face(writing.member)}
          <div className="sv-hp-cb">
            {who(writing.member)}
            <form
              className="sv-hp-write"
              onSubmit={(event) => { event.preventDefault(); introduce(writing.member, writing.text); }}
            >
              <textarea
                value={writing.text}
                onChange={(event) => setWriting({ member: writing.member, text: event.target.value })}
                rows={3}
                maxLength={2000}
                autoFocus
                placeholder={`why ${forName} and ${first(writing.member.name)} should talk`}
                aria-label={`your intro for ${forName} and ${first(writing.member.name)}`}
              />
              <div className="sv-hp-hint">{forName} and {first(writing.member.name)} are both emailed your message if their agents agree it&apos;s a fit.</div>
              <div className="sv-actions">
                <button type="submit" className="sv-btn go sm" disabled={!writing.text.trim() || sending}>
                  {sending ? "sending…" : "send intro"}
                </button>
                <button type="button" className="sv-link sv-hp-skip" disabled={sending} onClick={() => { setWriting(null); setError(null); }}>cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
      <div className="sv-hp-add">
        <div className="sv-chips one">
          <form className="sv-chip ghost sv-chip-own" onSubmit={(event) => event.preventDefault()}>
            <input
              value={q}
              disabled={adding}
              placeholder="someone else…"
              aria-label={`suggest someone for ${forName}`}
              size={Math.max(15, q.length + 1)}
              onChange={(event) => { setQ(event.target.value); setError(null); }}
            />
          </form>
          {term && (adding ? <span className="sv-via">adding…</span>
            : found === null ? <span className="sv-via">looking…</span>
            : found.length === 0 ? <span className="sv-via">{onIntroduce || onPickMember ? "nobody you know has that name." : "none of your contacts has that name."}</span>
            : shape === "list" ? null
            : found.map((person) => (
              <button key={`${person.kind}:${person.id}`} type="button" className="sv-chip sv-hp-pick" title={person.line ?? undefined} onClick={() => pick(person)}>
                <UserAvatar id={person.id} name={person.name} avatar={person.avatar} size={18} />
                {person.name}
                {onIntroduce && person.kind === "contact" && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"><Ghost size={12} strokeWidth={2} aria-hidden /></span>}
                {apart(person, found) && <span className="sv-hp-apart">{apart(person, found)}</span>}
              </button>
            )))}
        </div>
        {shape === "list" && term && !adding && found && found.length > 0 && (
          <div className="sv-hp-found" role="listbox" aria-label={`people matching ${term}`}>
            <div className="sv-hp-found-h">matches for “{term}”. pick who to introduce to {forName}:</div>
            {found.map((person) => (
              <button key={`${person.kind}:${person.id}`} type="button" role="option" aria-selected="false" className="sv-hp-found-row" onClick={() => pick(person)}>
                <UserAvatar id={person.id} name={person.name} avatar={person.avatar} size={22} />
                <span className="sv-hp-found-t">
                  <b>{person.name}{person.kind === "contact" && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"> <Ghost size={12} strokeWidth={2} aria-hidden /></span>}</b>
                  {person.line && <small>{person.line}</small>}
                </span>
                <span className="sv-via">{person.kind === "member" ? "on Index" : "your contact"}</span>
              </button>
            ))}
          </div>
        )}
        {error && <div className="sv-hp-err">{error}</div>}
      </div>
    </>
  );
}
