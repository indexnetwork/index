import { useState } from "react";
import { Ghost } from "lucide-react";
import { Link } from "react-router";

import UserAvatar from "@/components/UserAvatar";
import { wantedInviteParts } from "@/lib/invite";
import { since } from "@/lib/since";
import type { OpportunityProposal, WantedContact } from "@/services/introducer";

/** How many people the invite names to start with. The rest wait behind "+ add from N more". */
const SHOWN = 3;

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/** "Ada, Tomas and Lena", or "Ada, Tomas and 2 more" past three. */
function names(all: string[]): string {
  const shown = all.length > 3 ? [...all.slice(0, 2), `${all.length - 2} more`] : all;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0] ?? "";
}

/**
 * "You can help" by contact: your contacts who are not on Index, the most
 * wanted first. A line opens in place to the invite as Index will send it, in
 * an Index agent's voice: it names the first few people on Index who are looking
 * for someone like the contact, one line each. Remove a line and that person
 * is left out; remove them all and the invite says only that people are
 * looking. The one part you write is your own note, which is optional.
 * Nothing goes to the people named. If the contact joins and meets one of
 * them, it shows as introduced by you.
 */
export default function WantedContacts({ contacts, senderName, onInvited, onSkip, onSkipContact }: {
  contacts: WantedContact[];
  senderName?: string | null;
  /** "Send invite": Index emails the contact, naming the people in these pairs (or nobody), with your note. */
  onInvited: (wanted: WantedContact, named: OpportunityProposal[], note: string) => void;
  /** "Skip" beside a person: that pair leaves. */
  onSkip: (pair: OpportunityProposal) => void;
  /** "Skip" beside "send invite": you won't invite this contact, so they leave with all their pairs. */
  onSkipContact: (wanted: WantedContact) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  // The contact whose people left out of the invite are listed, to add from.
  const [addingTo, setAddingTo] = useState<string | null>(null);
  // Pairs you added or removed yourself; until then the first few are named.
  const [picks, setPicks] = useState<Record<string, boolean>>({});
  // Your own note to each contact, the only part of the invite you write.
  const [notes, setNotes] = useState<Record<string, string>>({});

  return (
    <>
      {contacts.map((wanted) => {
        const { contact, pairs } = wanted;
        const open = contact.id === openId;
        const name = first(contact.name);
        const picked = (pair: OpportunityProposal, at: number) => picks[pair.id] ?? at < SHOWN;
        const named = pairs.filter(picked);
        const rest = pairs.filter((pair, at) => !picked(pair, at));
        const parts = wantedInviteParts({ name: contact.name, people: named.map((p) => ({ name: p.member.name, line: p.member.line })), senderName });
        const note = notes[contact.id] ?? "";
        const pick = (pair: OpportunityProposal, on: boolean) => setPicks((all) => ({ ...all, [pair.id]: on }));
        return (
          <div key={contact.id} className={`sv-hp sv-hp-c${open ? " on roomy" : ""}`}>
            <button
              type="button"
              className="sv-hp-line"
              aria-expanded={open}
              onClick={() => { setOpenId(open ? null : contact.id); setAddingTo(null); }}
            >
              <UserAvatar id={contact.ghostUserId ?? contact.id} name={contact.name} avatar={contact.avatar} size={26} />
              <span className="sv-hp-t">
                <span className="sv-hp-nm">
                  <b>{contact.name}</b>
                  <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"><Ghost size={12} strokeWidth={2} aria-hidden /></span>
                  {wanted.invitedAt && <span className="sv-hp-ps"> · invited {since(wanted.invitedAt)}</span>}
                </span>{" "}
                {open ? contact.detail || contact.line : (
                  // Folded: the faces of who is looking, and what the first of them wants.
                  <span className="sv-hp-tease" title={`${names(pairs.map((p) => first(p.member.name)))} ${pairs.length === 1 ? "is" : "are"} looking for someone like ${name}`}>
                    <span className="sv-hp-faces" aria-hidden="true">
                      {pairs.slice(0, SHOWN).map((p) => <UserAvatar key={p.id} id={p.member.userId} name={p.member.name} avatar={p.member.avatar} size={18} />)}
                    </span>
                    {pairs.length > SHOWN && <span className="sv-hp-ps">+{pairs.length - SHOWN}</span>}
                    {first(pairs[0].member.name)} {pairs[0].member.line}
                  </span>
                )}
              </span>
              <span className="sv-hp-chev" aria-hidden="true">›</span>
            </button>
            {!open && <button type="button" className="sv-link sv-hp-skipc" aria-label={`skip ${contact.name}`} title={`don't invite ${name}. they leave this list.`} onClick={() => onSkipContact(wanted)}>skip</button>}
            {open && (
              <div className="sv-hp-open">
                <div className="sv-wmsg" role="group" aria-label={`invite to ${name}`}>
                  <p>{parts.hello}</p>
                  <p>{parts.intro}</p>
                  {named.length > 0 && (
                    <ul>
                      {named.map((pair, at) => (
                        <li key={pair.id}>
                          <span><Link to={`/u/${pair.member.userId}`} title={`open ${pair.member.name}`}><b>{parts.people[at].first}</b></Link> {parts.people[at].rest}</span>
                          <button type="button" className="sv-link" aria-label={`remove ${pair.member.name} from the invite`} onClick={() => pick(pair, false)}>remove</button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="sv-wfrom">{parts.from}</p>
                  <textarea
                    value={note}
                    onChange={(event) => setNotes((all) => ({ ...all, [contact.id]: event.target.value }))}
                    rows={2}
                    maxLength={1000}
                    placeholder={`add a note to ${name} in your own words. optional.`}
                    aria-label={`your note to ${name}`}
                  />
                  <p>{parts.close}</p>
                </div>
                <div className="sv-wbar">
                  {rest.length > 0 && (
                    <button type="button" className="sv-link" aria-expanded={addingTo === contact.id} onClick={() => setAddingTo(addingTo === contact.id ? null : contact.id)}>
                      + add from {rest.length} more
                    </button>
                  )}
                  <span className="sv-wsp" />
                  <span className="sv-via">index sends this to {contact.email}.</span>
                  <button type="button" className="sv-link" aria-label={`skip ${contact.name}`} title={`don't invite ${name}. they leave this list.`} onClick={() => onSkipContact(wanted)}>skip</button>
                  <button
                    type="button"
                    className="sv-btn go"
                    disabled={!!wanted.invitedAt}
                    title={wanted.invitedAt ? `${name} was invited ${since(wanted.invitedAt)}` : `index emails this to ${contact.email}`}
                    onClick={() => onInvited(wanted, named, note.trim())}
                  >{wanted.invitedAt ? "invited" : "send invite"}</button>
                </div>
                {addingTo === contact.id && rest.length > 0 && (
                  <div className="sv-wadd">
                    {rest.map((pair) => (
                      <div key={pair.id}>
                        <span><b>{pair.member.name}</b> {pair.member.line}</span>
                        <button type="button" className="sv-link" aria-label={`add ${pair.member.name} to the invite`} onClick={() => pick(pair, true)}>add</button>
                        <button type="button" className="sv-link sv-hp-skip" aria-label={`skip ${pair.member.name} for ${name}`} title={`${name} isn't right for ${first(pair.member.name)}`} onClick={() => onSkip(pair)}>skip</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
