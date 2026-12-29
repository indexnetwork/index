import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { Ghost } from "lucide-react";

import PageHead from "@/components/intents-home/PageHead";
import { ListHead, PageView } from "@/components/intents-home/SplitView";
import { useUndo } from "@/components/intents-home/undo";
import { InAppFrameContext, useInAppFrame, useRightSlot } from "@/components/intents-home/appFrameContext";
import { PersonPane, PersonSummary, type PersonTab } from "@/components/intents-home/PersonPane";
import { useProfile } from "@/components/intents-home/useProfile";
import ChatView from "@/components/chat/ChatView";
import { Stage, Window } from "@/components/workbench/Workbench";
import UserAvatar from "@/components/UserAvatar";
import IntroducePersonPicker from "@/components/IntroducePersonPicker";
import { contactKey, markSeen, memberKey, readSeen, steppedBack } from "@/lib/introduce-rotation";
import SharedNeverMenu from "@/components/intents-home/NeverMenu";
import SuggestContact from "@/components/intents-home/SuggestContact";
import WantedContacts from "@/components/intents-home/WantedContacts";
import { ContactsSetup } from "@/components/ContactsImport";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useCompact } from "@/hooks/useCompact";
import { useContactsImport } from "@/hooks/useContactsImport";
import { calendarClosenessOn } from "@/services/introducer";
import { useAuthenticatedAPI } from "@/lib/api";
import { log } from "@/lib/logger";
import { since } from "@/lib/since";
import { createIntroducerService, type IntroducerStatus, type IntroductionPhase, type IntroductionProgress, type InviteWords, type MemberIntroOutcome, type LookRow, type OpportunityProposal, type PickablePerson, type WantedContact } from "@/services/introducer";
import "@/styles/plain.css";
import "@/styles/introduce.css";

const logger = log.page.from("introduce");

const POLL_MS = 5000;
/** Where this browser keeps the people you added on Introduce. */
const ADDED_KEY = "index.introduce.added";
const MAX_CONTEXT = 2000;

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/** A person on a pair, linked to their page when they have one: the member's profile, or the contact's ghost. */
function PersonLink({ userId, name, className = "idk-person", children }: { userId: string | null; name: string; className?: string; children: ReactNode }) {
  return userId ? <Link to={`/u/${userId}`} className={className} title={`${name}'s page`}>{children}</Link> : <>{children}</>;
}

const isFinal = (p: IntroductionProgress) => p.phase !== "talking" && p.phase !== "agreed";

/** Each phase as a word and a status square, as on home. */
const PHASE: Record<IntroductionPhase, { label: string; cls: string }> = {
  talking: { label: "talking", cls: "talks" },
  agreed: { label: "agreed", cls: "waiting" },
  met: { label: "met", cls: "live" },
  no_fit: { label: "no fit", cls: "paused" },
  quiet: { label: "went quiet", cls: "paused" },
  private: { label: "ended", cls: "paused" },
};

function phaseLine(p: IntroductionProgress): string {
  const A = first(p.a.name), B = first(p.b.name);
  switch (p.phase) {
    case "talking": return "Both agents are awake and talking privately.";
    case "agreed": return `The agents agreed. Now it's up to ${A} and ${B}.`;
    case "met": return `${A} and ${B} both said yes. They're connected.`;
    case "no_fit": return "It wasn't a fit. Nothing more happens.";
    case "quiet": return "It went quiet before both said yes.";
    case "private": return "It ended. One of them keeps how it went private.";
  }
}

/** Introductions you opened, one row each: who, where it is, when it started. Never how. */
function Running({ runs, opening, freshId }: { runs: IntroductionProgress[]; opening: OpportunityProposal[]; freshId: string | null }) {
  // Live ones first, then finished, newest first within each.
  const ordered = [...runs.filter((r) => !isFinal(r)), ...runs.filter(isFinal)];
  return (
    <aside className="idk-col idk-running" aria-live="polite">
      <h2 className="idk-h2">running <span className="n">{opening.length + runs.filter((r) => !isFinal(r)).length || ""}</span></h2>
      {ordered.length + opening.length === 0 ? (
        <div className="idk-run-empty">Nothing running. Wake a pair and it shows up here.</div>
      ) : (
        <ul className="idk-rows">
          {opening.map((p) => (
            <li key={p.id} title={`Looking ${first(p.contact.name)} up and seating their agent. This takes a minute or two.`}>
              <span className="p">{first(p.member.name)} ⇄ {first(p.contact.name)}</span>
              <span className="pl-status pending">waking</span>
              <span className="t">now</span>
            </li>
          ))}
          {ordered.map((r) => (
            <li key={r.opportunityId} className={`${isFinal(r) ? "done" : ""}${r.opportunityId === freshId ? " fresh" : ""}`} title={phaseLine(r)}>
              <span className="p">{first(r.a.name)} ⇄ {first(r.b.name)}</span>
              <span className={`pl-status ${PHASE[r.phase].cls}`}>{PHASE[r.phase].label}</span>
              <span className="t">{since(r.createdAt)}</span>
              {r.reports.map((n) => <span key={n.at} className="note">{n.note}</span>)}
            </li>
          ))}
        </ul>
      )}
      <div className="idk-run-foot">🔒 You see where each ends up and any note either side sends back, never what the agents say.</div>
    </aside>
  );
}

/** Which side of a pair to never suggest again: the member, or your contact. */
type NeverWho = "member" | "contact";

/** "⋯" in the card's top-right corner: a small menu to never suggest either person again. */
function NeverMenu({ proposal, disabled, onNever }: {
  proposal: OpportunityProposal;
  disabled: boolean;
  onNever: (p: OpportunityProposal, who: NeverWho) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [open]);
  const pick = (who: NeverWho) => { setOpen(false); onNever(proposal, who); };
  return (
    <div className="idk-never" ref={ref}>
      <button type="button" className="idk-never-dots" disabled={disabled} aria-label="More" title="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg width="15" height="3" viewBox="0 0 15 3" aria-hidden><circle cx="1.5" cy="1.5" r="1.5" /><circle cx="7.5" cy="1.5" r="1.5" /><circle cx="13.5" cy="1.5" r="1.5" /></svg>
      </button>
      {open && (
        <div className="idk-never-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => pick("member")} title={`No more pairs with ${proposal.member.name}`}>
            never suggest {first(proposal.member.name)}
          </button>
          <button type="button" role="menuitem" onClick={() => pick("contact")} title={`Never pair ${proposal.contact.name}, your contact, with anyone`}>
            never suggest {first(proposal.contact.name)}
          </button>
        </div>
      )}
    </div>
  );
}

function ProposalCard({ proposal, onOpen, onSkip, onNever }: {
  proposal: OpportunityProposal;
  onOpen: (p: OpportunityProposal, context: string) => Promise<void>;
  onSkip: (p: OpportunityProposal) => void;
  /** Never suggest one side of this pair again. */
  onNever: (p: OpportunityProposal, who: NeverWho) => void;
}) {
  const [text, setText] = useState(proposal.draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opening = proposal.status === "opening";

  return (
    <div className={`idk-card idk-has-never${opening ? " opening" : ""}`}>
      {!opening && <NeverMenu proposal={proposal} disabled={busy} onNever={onNever} />}
      <div className="idk-pair">
        <div className="idk-who">
          <PersonLink userId={proposal.member.userId} name={proposal.member.name} className="idk-face">
            <UserAvatar id={proposal.member.userId} name={proposal.member.name} avatar={proposal.member.avatar} size={30} />
          </PersonLink>
          <div style={{ minWidth: 0 }}>
            <div className="idk-line" title={proposal.member.intentText}><b><PersonLink userId={proposal.member.userId} name={proposal.member.name}>{first(proposal.member.name)}</PersonLink></b> {proposal.member.line}</div>
          </div>
        </div>
        <div className="idk-link">⇄</div>
        <div className="idk-who">
          <PersonLink userId={proposal.contact.ghostUserId} name={proposal.contact.name} className="idk-face">
            <UserAvatar id={proposal.contact.id} name={proposal.contact.name} avatar={proposal.contact.avatar} size={30} />
          </PersonLink>
          <div style={{ minWidth: 0 }}>
            <div className="idk-line" title={proposal.contact.detail ?? undefined}><b><PersonLink userId={proposal.contact.ghostUserId} name={proposal.contact.name}>{first(proposal.contact.name)}</PersonLink></b> <span className="idk-notonindex" title="not on Index" aria-label="not on Index" role="img"><Ghost size={12} strokeWidth={2} aria-hidden /></span> {proposal.contact.line}</div>
          </div>
        </div>
      </div>
      {opening ? (
        <div className="idk-woke" role="status">
          <span className="idk-bot think" style={{ width: 14, height: 14 }} />
          WAKING · SEE RUNNING
        </div>
      ) : (
        <>
          <label className="idk-label" htmlFor={`intro-${proposal.id}`}>
            <span>YOUR INTRO</span>
            <span>{text.length} / {MAX_CONTEXT}</span>
          </label>
          <textarea id={`intro-${proposal.id}`} value={text} maxLength={MAX_CONTEXT} onChange={(e) => setText(e.target.value)} />
          <div className="idk-row">
            <button
              type="button"
              className="idk-btn go"
              disabled={busy || !text.trim()}
              onClick={() => {
                setBusy(true);
                setError(null);
                onOpen(proposal, text.trim())
                  .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't wake the agents"))
                  .finally(() => setBusy(false));
              }}
            >{busy ? "Waking…" : proposal.status === "failed" ? "Try again ▸" : "Wake both agents ▸"}</button>
            <button type="button" className="idk-btn small" disabled={busy} onClick={() => onSkip(proposal)}>Skip</button>
          </div>
          {(error ?? proposal.failure) && <div className="idk-error">{error ?? proposal.failure}</div>}
        </>
      )}
    </div>
  );
}

/** Someone on a pair or a running intro, opened on the right like a person on home. */
interface SidePerson {
  /** Who this is, so the same person isn't opened twice. */
  key: string;
  userId: string | null;
  name: string;
  avatar: string | null;
  /** Seeds the avatar's colour when there's no user. */
  avatarId: string;
  /** Known from the pair; otherwise read from their profile. */
  notOnIndex?: boolean;
  /** What this page knows about them, on top of their summary. */
  about?: { label: string; text: string };
}

const memberSide = (p: OpportunityProposal): SidePerson => ({
  key: `u:${p.member.userId}`, userId: p.member.userId, name: p.member.name, avatar: p.member.avatar, avatarId: p.member.userId,
  notOnIndex: false, about: { label: "looking for", text: p.member.intentText || p.member.line },
});

const contactSide = (p: OpportunityProposal): SidePerson => ({
  key: p.contact.ghostUserId ? `u:${p.contact.ghostUserId}` : `c:${p.contact.id}`,
  userId: p.contact.ghostUserId, name: p.contact.name, avatar: p.contact.avatar, avatarId: p.contact.id,
  notOnIndex: true, about: { label: "your contact", text: p.contact.detail || p.contact.line },
});

/** A name or face that opens that person on the right. */
function Opens({ who, onPerson, className = "sv-whobtn", children }: { who: SidePerson; onPerson: (who: SidePerson) => void; className?: string; children: ReactNode }) {
  return <button type="button" className={className} title={`open ${who.name}`} onClick={() => onPerson(who)}>{children}</button>;
}

/** A face and the name beside it, as one button that opens that person on the right. */
function FaceName({ who, onPerson }: { who: SidePerson; onPerson: (who: SidePerson) => void }) {
  return (
    <Opens who={who} onPerson={onPerson} className="sv-whobtn sv-facename">
      <UserAvatar id={who.avatarId} name={who.name} avatar={who.avatar} size={20} />
      <span>{who.name}</span>
      {who.notOnIndex && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"><Ghost size={12} strokeWidth={2} aria-hidden /></span>}
    </Opens>
  );
}

/** "Wants a partner." → "wants a partner", but "PM at…" stays "PM at…". */
const lc = (text: string) => {
  const t = text.replace(/\.$/, "");
  return /^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t;
};

/** One contact inside an opened person: who they are, then "introduce" (which opens the intro to edit and send) or "skip". */
/** "· skip" beside a name on an open line. The line is itself a button, so this is a span that acts as one. */
function BesideName({ label, title, onAct, children }: { label: string; title?: string; onAct: () => void; children: ReactNode }) {
  return (
    <span className="sv-hp-ps"> · <span
      role="button" tabIndex={0} className="sv-link" aria-label={label} title={title}
      onClick={(event) => { event.stopPropagation(); onAct(); }}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.stopPropagation(); event.preventDefault(); onAct(); } }}
    >{children}</span></span>
  );
}

/** Asks your agent to write the intro for a pair; the page provides it, a pair's row uses it when its intro is empty. */
const DraftIntro = createContext<((id: string) => Promise<string | null>) | null>(null);

function PairRow({ proposal, onOpen, onSkip, onNever, onPerson, show = "contact" }: {
  /** Which of the two the row is about: your contact, or (for a contact you added) the person they could help. */
  show?: "contact" | "member";
  proposal: OpportunityProposal;
  onPerson: (who: SidePerson) => void;
  onOpen: (p: OpportunityProposal, context: string) => Promise<void>;
  onSkip: (p: OpportunityProposal) => void;
  onNever: (p: OpportunityProposal, who: NeverWho) => void;
}) {
  const [text, setText] = useState(proposal.draft);
  // A pair that failed comes back with its intro open, to try again.
  const [writing, setWriting] = useState(proposal.status === "failed");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opening = proposal.status === "opening";
  // "Introduce" on a pair with no intro yet: your agent writes one, unless you start typing first.
  const draftIntro = useContext(DraftIntro);
  const [drafting, setDrafting] = useState(false);
  const typed = useRef(false);
  const introduce = () => {
    setWriting(true);
    if (text.trim() || !draftIntro || drafting) return;
    typed.current = false;
    setDrafting(true);
    draftIntro(proposal.id)
      .then((draft) => { if (draft && !typed.current) setText(draft); })
      .catch(() => { /* an empty box is fine: you write it */ })
      .finally(() => setDrafting(false));
  };
  const who = show === "member" ? memberSide(proposal) : contactSide(proposal);
  return (
    <div className="sv-hp-cand" data-sv-item={proposal.id}>
      <Opens who={who} onPerson={onPerson} className="sv-whobtn idk-face">
        <UserAvatar id={who.avatarId} name={who.name} avatar={who.avatar} size={26} />
      </Opens>
      <div className="sv-hp-cb">
        <div className="sv-hp-cn">
          <Opens who={who} onPerson={onPerson}>{who.name}</Opens>
          {show === "contact" && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"> <Ghost size={12} strokeWidth={2} aria-hidden /></span>}
        </div>
        {show === "member"
          ? <div className="sv-hp-cl">{proposal.member.intentText || proposal.member.line}</div>
          : <div className="sv-hp-cl" title={proposal.contact.detail ?? undefined}>{proposal.contact.line}</div>}
        {writing && !opening && (
          <div className="sv-hp-write">
            <textarea
              value={text}
              maxLength={MAX_CONTEXT}
              rows={3}
              autoFocus={proposal.status !== "failed"}
              placeholder={drafting ? "your agent is writing the intro…" : `why ${first(proposal.member.name)} and ${first(proposal.contact.name)} should talk`}
              aria-label={`your intro for ${first(proposal.member.name)} and ${first(proposal.contact.name)}`}
              aria-busy={drafting}
              onChange={(e) => { typed.current = true; setText(e.target.value); }}
            />
            <div className="sv-actions">
              <button
                type="button"
                className="sv-btn go sm"
                disabled={busy || !text.trim()}
                onClick={() => {
                  setBusy(true);
                  setError(null);
                  onOpen(proposal, text.trim())
                    .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't send the intro"))
                    .finally(() => setBusy(false));
                }}
              >{busy ? "sending…" : proposal.status === "failed" ? "try again" : "send intro"}</button>
              <button type="button" className="sv-link sv-hp-skip" disabled={busy} onClick={() => setWriting(false)}>cancel</button>
            </div>
            {(error ?? proposal.failure) && <div className="sv-pair-err">{error ?? proposal.failure}</div>}
          </div>
        )}
      </div>
      {opening ? (
        <span className="sv-via" role="status">introduced. both agents are talking it over.</span>
      ) : !writing && (
        <span className="sv-actions sv-hp-act">
          <button type="button" className="sv-btn sm" onClick={introduce}>introduce</button>
          <button type="button" className="sv-link sv-hp-skip" onClick={() => onSkip(proposal)}>skip</button>
          <SharedNeverMenu memberName={proposal.member.name} contactName={proposal.contact.name} disabled={busy} onNever={(side) => onNever(proposal, side)} />
        </span>
      )}
    </div>
  );
}

/**
 * The pairs, the way Home shows them: one line per person (who, what they
 * want in a few lines). A line opens in place
 * into the whole intent and those people. One line is open at a time; a lone line starts open.
 */
/** Where a person you added by name stands when they have no pairs to show. */
/** queued: another look is running, and this one starts when it ends. */
type AddedState = "looking" | "queued" | "none" | "idle";

const samePerson = (a: PickablePerson, b: PickablePerson) => a.kind === b.kind && a.id === b.id;
/** Whether these pairs are for a person you added: their own, or ones with that contact in them. */
const pairsOf = (who: PickablePerson, pairs: OpportunityProposal[]) =>
  who.kind === "member" ? pairs[0].member.userId === who.id : pairs.some((p) => p.contact.id === who.id);

/** How much each further person looking for a contact adds to that contact's place in the list. Kept weak: introductions lead, invites follow. */
const MORE_LOOKING = 0.15;

/** One line of "you can help": a person on Index with your contacts who fit, or a contact of yours several people are looking for. */
type Line =
  | { kind: "member"; key: string; pairs: OpportunityProposal[]; lead: string; score: number; seenKey: string }
  | { kind: "contact"; key: string; wanted: WantedContact; lead: string; score: number; seenKey: string };

/** How many lines at the top count as shown to you on a day. */
const LEADING = 5;

/** A contact can always be looked for; a member only when they share an ask you can see. */
const canLook = (who: PickablePerson) => who.kind === "contact" || !!who.intentId;

/**
 * A person you added by name, as one card that stays put: what they want,
 * then everyone Index is checking for them, each on a line of its own that
 * turns into "introduce" when it fits or "no fit" when it doesn't. Under
 * them, a box to name someone yourself. It reads the checks itself, every
 * few seconds while any is still going.
 */
function AddedCard({ who, state, startOpen, pairs, loadLooks, onRefresh, onRemove, onOpen, onSkip, onNever, onPerson, searchContacts, searchPeople, onSuggest, onIntroduceMember }: {
  /** Everyone you can pick, by name: for naming who a contact you added could help. */
  searchPeople: (q: string) => Promise<PickablePerson[]>;
  who: PickablePerson;
  state: AddedState;
  /** You added them just now, so their line starts open; one from an earlier visit starts folded. */
  startOpen: boolean;
  /** Their pairs that passed the check: ready to introduce. */
  pairs: OpportunityProposal[];
  loadLooks: (who: Pick<PickablePerson, "kind" | "id">) => Promise<LookRow[]>;
  /** A check just settled: read the pairs again. */
  onRefresh: () => void;
  onRemove: (who: PickablePerson) => void;
  onOpen: (p: OpportunityProposal, context: string) => Promise<void>;
  onSkip: (p: OpportunityProposal) => void;
  onNever: (p: OpportunityProposal, who: NeverWho) => void;
  onPerson: (who: SidePerson) => void;
  searchContacts: (q: string, intentId?: string) => Promise<PickablePerson[]>;
  onSuggest: (intentId: string, contact: PickablePerson) => Promise<void>;
  onIntroduceMember: (intentId: string, member: PickablePerson, context: string) => Promise<MemberIntroOutcome | "test">;
}) {
  const name = first(who.name);
  const member = who.kind === "member";
  const [rows, setRows] = useState<LookRow[] | null>(null);
  // Folded like every other line, except the one you added a moment ago.
  const [open, setOpen] = useState(startOpen);
  const checking = (rows ?? []).filter((r) => r.status === "checking").length;
  const starting = state === "looking" || state === "queued";
  const busy = starting || checking > 0;
  const before = useRef(0);
  // The page hands these in fresh on every render; reading through refs keeps the timer below steady.
  const io = useRef({ loadLooks, onRefresh });
  useEffect(() => { io.current = { loadLooks, onRefresh }; });
  const { kind, id } = who;
  const read = useCallback(async () => {
    const next = await io.current.loadLooks({ kind, id }).catch(() => null);
    if (!next) return;
    const left = next.filter((r) => r.status === "checking").length;
    // One fewer being checked: it may have become a pair.
    if (left < before.current) io.current.onRefresh();
    before.current = left;
    setRows(next);
  }, [kind, id]);
  useEffect(() => { void read(); }, [read, state]);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void read(), 4000);
    return () => clearInterval(t);
  }, [busy, read]);

  const total = pairs.length + (rows?.length ?? 0);
  const done = total - checking;
  const them = member ? "your contacts" : "people in your networks";
  // One sentence, only while there is something to say: work going on, or nothing found.
  const status = !canLook(who)
    ? `${name} hasn't shared what they're looking for in a network you're both in, so there is nobody to introduce them to yet.`
    : state === "queued"
    ? `waiting for another check to finish. ${name} is next.`
    : busy && total === 0
    ? `your agent is picking the ${them} closest to ${member ? `what ${name} wants` : name}…`
    : busy
    ? `your agent is checking ${total} of ${them}. ${done} done, ${checking} to go.`
    : pairs.length === 0
    ? `nobody worth introducing to ${name} right now. you can name someone yourself below.`
    : null;
  const canAdd = member && !!who.intentId;

  return (
    <div className={`sv-hp roomy${open ? " on" : ""}`}>
      <button type="button" className="sv-hp-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <UserAvatar id={who.id} name={who.name} avatar={who.avatar} size={26} />
        <span className="sv-hp-t">
          <span className="sv-hp-nm">
            <b>{who.name}{!member && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"> <Ghost size={12} strokeWidth={2} aria-hidden /></span>}</b>
            {open && <BesideName label={`remove ${who.name}`} title={`take ${name} off this list. you can add them again.`} onAct={() => onRemove(who)}>remove</BesideName>}
          </span>
          {who.line ?? (member ? "" : "your contact")}
        </span>
        <span className="sv-hp-chev" aria-hidden="true">›</span>
      </button>
      {open && <div className="sv-hp-open">
        {status && (
          <div className={`sv-look-status${busy ? " busy" : ""}`} role="status">
            {busy && <span className="sv-look-dot" aria-hidden="true" />}
            <span>{status}</span>
          </div>
        )}
        {pairs.map((p) => <PairRow key={p.id} proposal={p} show={member ? "contact" : "member"} onOpen={onOpen} onSkip={onSkip} onNever={onNever} onPerson={onPerson} />)}
        {(rows ?? []).filter((r) => r.status === "checking").map((r) => (
          <div key={r.id} className="sv-hp-cand sv-look-row">
            <span className="sv-hp-face"><UserAvatar id={r.id} name={r.name} avatar={r.avatar} size={26} /></span>
            <div className="sv-hp-cb">
              <div className="sv-hp-cn">{r.name}{member && <span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"> <Ghost size={12} strokeWidth={2} aria-hidden /></span>}</div>
              {r.line && <div className="sv-hp-cl">{r.line}</div>}
            </div>
            <span className="pl-status talks">checking</span>
          </div>
        ))}
        {/* "Someone else": the same type-in chip the rest of Introduce uses. */}
        {!member && (
          <SuggestContact
            results="list"
            forName={name}
            // Only people with an ask you can see: the introduction is to that ask.
            search={(q) => searchPeople(q).then((people) => people.filter((p) => p.kind === "member" && !!p.intentId))}
            onPick={() => Promise.resolve()}
            onPickMember={(person) => onSuggest(person.intentId!, who)}
          />
        )}
        {canAdd && (
          <SuggestContact
            results="list"
            forName={name}
            search={(q) => searchContacts(q, who.intentId!)}
            onPick={(contact) => onSuggest(who.intentId!, contact)}
            onIntroduce={(person, context) => onIntroduceMember(who.intentId!, person, context)}
          />
        )}
      </div>}
    </div>
  );
}

function PairGroups({ proposals: every, wanted, senderName, onInvited, onSkipContact, onOpen, onSkip, onNever, onSkipPerson, onPerson, searchContacts, searchPeople, onSuggest, onIntroduceMember, added, justAdded, addedState, loadLooks, onRefresh, onRemove }: {
  /** People you added by name, newest first: they head the list, with a line of their own until pairs for them arrive. */
  added: PickablePerson[];
  /** The person added in this visit, as `kind:id`: their line starts open. */
  justAdded: string | null;
  addedState: (who: PickablePerson) => AddedState;
  searchPeople: (q: string) => Promise<PickablePerson[]>;
  /** Your contacts several people are looking for: each is a line of its own in the same list, with the invite inside. */
  wanted: WantedContact[];
  senderName?: string | null;
  onInvited: (wanted: WantedContact, named: OpportunityProposal[], words: InviteWords) => void;
  onSkipContact: (wanted: WantedContact) => void;
  /** Where the check for a person you added stands, and reading the pairs again when one settles. */
  loadLooks: (who: Pick<PickablePerson, "kind" | "id">) => Promise<LookRow[]>;
  onRefresh: () => void;
  onRemove: (who: PickablePerson) => void;
  proposals: OpportunityProposal[];
  /** "Someone else in mind": your contacts by name, and adding the one you pick to that person. */
  searchContacts: (q: string, intentId?: string) => Promise<PickablePerson[]>;
  onSuggest: (intentId: string, contact: PickablePerson) => Promise<void>;
  /** Introduce someone already on Index to this intent's owner, with your note. */
  onIntroduceMember: (intentId: string, member: PickablePerson, context: string) => Promise<MemberIntroOutcome | "test">;
  onPerson: (who: SidePerson) => void;
  onOpen: (p: OpportunityProposal, context: string) => Promise<void>;
  onSkip: (p: OpportunityProposal) => void;
  onNever: (p: OpportunityProposal, who: NeverWho) => void;
  /** "Skip" on the person a pair is for: every pair waiting for them leaves. */
  onSkipPerson: (p: OpportunityProposal) => void;
}) {
  // A person you added keeps every pair of theirs in their own card, so those leave the list below.
  const proposals = useMemo(() => every.filter((p) => !added.some((who) => pairsOf(who, [p]))), [every, added]);
  const groups = useMemo(() => {
    const byKey = new Map<string, OpportunityProposal[]>();
    // Pairs arrive best first, so people and the contacts inside them stay in that order.
    for (const p of proposals) {
      const key = `${p.member.userId}:${p.member.intentText}`;
      byKey.set(key, [...(byKey.get(key) ?? []), p]);
    }
    // One row per person: the intent their best pair is for. Their other intents wait their turn.
    const people = new Set<string>();
    const all = [...byKey.entries()]
      .map(([key, pairs]) => ({ key, pairs }))
      .filter(({ pairs }) => !people.has(pairs[0].member.userId) && !!people.add(pairs[0].member.userId));
    return all;
  }, [proposals]);
  // What this browser showed at the top on earlier days, read once so the order holds still while you're here.
  const [seen] = useState(readSeen);
  // One list, best first: a person on Index by their best pair, a contact of yours by theirs plus a little for
  // everyone else looking for them. Two lines that lead with the same pair never sit next to each other.
  const lines = useMemo(() => {
    const top = (pairs: OpportunityProposal[]) => pairs.reduce((best, p) => ((p.score ?? 0) > (best.score ?? 0) ? p : best), pairs[0]);
    const all: Line[] = [
      ...groups.map(({ key, pairs }): Line => ({ kind: "member", key, pairs, lead: top(pairs).id, score: top(pairs).score ?? 0, seenKey: memberKey(pairs[0].member.userId) })),
      ...wanted
        .filter((w) => !added.some((who) => who.kind === "contact" && who.id === w.contact.id))
        .map((w): Line => {
          const best = top(w.pairs);
          const others = w.pairs.reduce((sum, p) => sum + (p.score ?? 0), 0) - (best.score ?? 0);
          return { kind: "contact", key: `c:${w.contact.id}`, wanted: w, lead: best.id, score: (best.score ?? 0) + MORE_LOOKING * others, seenKey: contactKey(w.contact.id) };
        }),
    // Best pair first. A line that led on two earlier days with nothing done steps behind the rest.
    ].sort((a, b) => Number(steppedBack(seen, a.seenKey)) - Number(steppedBack(seen, b.seenKey)) || b.score - a.score);
    for (let i = 1; i < all.length - 1; i++) {
      if (all[i].lead === all[i - 1].lead) [all[i], all[i + 1]] = [all[i + 1], all[i]];
    }
    return all;
  }, [groups, wanted, added, seen]);
  // The lines that led today are noted, once a day: two such days with nothing done and they step back.
  const marked = useRef(false);
  useEffect(() => {
    if (marked.current || !lines.length) return;
    marked.current = true;
    markSeen(lines.slice(0, LEADING).map((line) => line.seenKey));
  }, [lines]);
  // undefined: you haven't opened or closed anything yet.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  // A name or face inside a row's line opens that person on the right. The line is itself a button, so these are spans that act as links.
  const opens = (pair: OpportunityProposal) => ({
    role: "link" as const,
    tabIndex: 0,
    className: "sv-hp-who",
    title: `open ${pair.member.name}`,
    onClick: (event: React.MouseEvent) => { event.stopPropagation(); onPerson(memberSide(pair)); },
    onKeyDown: (event: React.KeyboardEvent) => { if (event.key === "Enter") { event.stopPropagation(); event.preventDefault(); onPerson(memberSide(pair)); } },
  });
  // Until you open or close something: a lone line starts open, unless a person you added is already open above.
  const openKey = picked === undefined ? (groups.length === 1 && !added.length ? groups[0].key : null) : picked;
  return (
    <>
      {added.map((who) => (
        <AddedCard
          key={`${who.kind}:${who.id}`}
          who={who}
          state={addedState(who)}
          startOpen={justAdded === `${who.kind}:${who.id}`}
          pairs={every.filter((p) => pairsOf(who, [p]))}
          loadLooks={loadLooks}
          onRefresh={onRefresh}
          onRemove={onRemove}
          onOpen={onOpen}
          onSkip={onSkip}
          onNever={onNever}
          onPerson={onPerson}
          searchContacts={searchContacts}
          searchPeople={searchPeople}
          onSuggest={onSuggest}
          onIntroduceMember={onIntroduceMember}
        />
      ))}
      {lines.map((line) => {
        if (line.kind === "contact") {
          return <WantedContacts key={line.key} contacts={[line.wanted]} senderName={senderName} onInvited={onInvited} onSkip={onSkip} onSkipContact={onSkipContact} skipWhenFolded={false} />;
        }
        const { key, pairs } = line;
        const open = key === openKey;
        const { member } = pairs[0];
        return (
          <div key={key} className={`sv-hp roomy${open ? " on" : ""}`}>
            <button type="button" className="sv-hp-line" aria-expanded={open} onClick={() => setPicked(open ? null : key)}>
              <span {...opens(pairs[0])}>
                <UserAvatar id={member.userId} name={member.name} avatar={member.avatar} size={26} />
              </span>
              <span className="sv-hp-t">
                <span className="sv-hp-nm">
                  <b {...(open ? opens(pairs[0]) : {})}>{member.name}</b>
                  {open && member.intentId && <BesideName label={`skip ${member.name}`} title={`don't help ${first(member.name)} with this. they leave this list.`} onAct={() => onSkipPerson(pairs[0])}>skip</BesideName>}
                </span>
                {member.intentFull || member.intentText || member.line}
              </span>
              <span className="sv-hp-chev" aria-hidden="true">›</span>
            </button>
            {open && (
              <div className="sv-hp-open">
                {pairs.map((p) => <PairRow key={p.id} proposal={p} onOpen={onOpen} onSkip={onSkip} onNever={onNever} onPerson={onPerson} />)}
                {member.intentId && (
                  <SuggestContact
                    forName={first(member.name)}
                    search={(q) => searchContacts(q, member.intentId!)}
                    onPick={(contact) => onSuggest(member.intentId!, contact)}
                    onIntroduce={(person, context) => onIntroduceMember(member.intentId!, person, context)}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * The introductions you woke, one row each, in the window on the right. Each
 * name opens that person there, in this list's place, until it's closed.
 */
function RunWindow({ runs, opening, freshId, onPerson, onClear }: {
  /** "Clear" beside "ended": every ended introduction leaves the list. */
  onClear: () => void;
  runs: IntroductionProgress[];
  opening: OpportunityProposal[];
  freshId: string | null;
  onPerson: (who: SidePerson) => void;
}) {
  const talking = runs.filter((r) => !isFinal(r));
  const ended = runs.filter(isFinal);
  const live = opening.length + talking.length;
  const row = (r: IntroductionProgress) => (
    <div key={r.opportunityId} className={`sv-runrow${isFinal(r) ? " done" : ""}${r.opportunityId === freshId ? " fresh" : ""}`} title={phaseLine(r)}>
      <span className="p"><Opens who={runSide(r, r.a)} onPerson={onPerson}>{first(r.a.name)}</Opens> ⇄ <Opens who={runSide(r, r.b)} onPerson={onPerson}>{first(r.b.name)}</Opens></span>
      <span className={`pl-status ${PHASE[r.phase].cls}`}>{PHASE[r.phase].label}</span>
      <span className="t">{since(r.createdAt)}</span>
      {r.reports.map((n) => <span key={n.at} className="note">{n.note}</span>)}
    </div>
  );
  const runSide = (r: IntroductionProgress, who: IntroductionProgress["a"]): SidePerson => ({
    key: `u:${who.userId}`, userId: who.userId, name: who.name, avatar: who.avatar, avatarId: who.userId,
    about: { label: `your intro · ${PHASE[r.phase].label}`, text: r.context || phaseLine(r) },
  });
  return (
    <div className="sv-runwin" aria-live="polite">
      <ListHead id="running">running · {live}</ListHead>
      <div className="sv-runwin-list">
        {runs.length + opening.length === 0 ? (
          <div className="sv-empty">Nothing running. Wake a pair and it shows up here.</div>
        ) : (
          <>
            {opening.map((p) => (
              <div key={p.id} className="sv-runrow" title={`Looking ${first(p.contact.name)} up and seating their agent. This takes a minute or two.`}>
                <span className="p"><Opens who={memberSide(p)} onPerson={onPerson}>{first(p.member.name)}</Opens> ⇄ <Opens who={contactSide(p)} onPerson={onPerson}>{first(p.contact.name)}</Opens></span>
                <span className="pl-status pending">waking</span>
                <span className="t">now</span>
              </div>
            ))}
            {talking.map(row)}
            {ended.length > 0 && (
              <>
                <div className="sv-lh sv-lh-fold" id="ended">
                  <span>ended · {ended.length}</span>
                  <button type="button" className="sv-open" onClick={onClear}>clear</button>
                </div>
                {ended.map(row)}
              </>
            )}
          </>
        )}
      </div>
      <div className="sv-run-foot">🔒 You see where each ends up and any note either side sends back, never what the agents say.</div>
    </div>
  );
}

/**
 * A person picked on Introduce, in the window on the right: the same pane
 * home opens (summary · chat), with what this page knows about them on top.
 */
function PersonSide({ who, onClose }: { who: SidePerson; onClose: () => void }) {
  const profile = useProfile(who.userId ?? undefined);
  const [tab, setTab] = useState<PersonTab>("summary");
  const [chatCount, setChatCount] = useState(0);
  const notOnIndex = who.notOnIndex ?? profile?.emailVerified === false;
  const canChat = !!who.userId && !notOnIndex;
  return (
    <PersonPane
      person={{ name: who.name, userId: who.userId ?? undefined, avatar: who.avatar, notOnIndex, fallbackId: who.avatarId }}
      tab={tab}
      onTab={setTab}
      chatOff={canChat ? undefined : `${first(who.name)} isn't on index yet. the chat opens here once they join.`}
      chatCount={canChat ? chatCount || undefined : undefined}
      onClose={onClose}
      summary={(
        <>
          {who.about?.text && (
            <>
              <h4 className="sv-h4">{who.about.label}</h4>
              <p>{who.about.text}</p>
            </>
          )}
          {who.userId && <PersonSummary userId={who.userId} notOnIndex={notOnIndex} help={false} />}
        </>
      )}
      chat={canChat && who.userId ? (
        <InAppFrameContext.Provider value>
          <ChatView key={who.userId} userId={who.userId} userName={who.name} userAvatar={who.avatar ?? undefined} onClose={() => setTab("summary")} bare onCount={setChatCount} />
        </InAppFrameContext.Provider>
      ) : null}
    />
  );
}

/** Before contacts are read: what introducing is, and reading them right here. */
function NeedsContacts({ status, importing, error, onConnect, onImport }: {
  status: IntroducerStatus;
  importing: boolean;
  error: string | null;
  onConnect: () => void;
  onImport: () => void;
}) {
  return (
    <ContactsSetup status={status} importing={importing} error={error} onConnect={onConnect} onImport={onImport}>
      <p><b>Introduce people you know to people on Index.</b> When someone in your networks wants something one of your contacts could help with, you see them here. You write why they should meet and send the intro. Their agents talk it over first, and they meet only if both people say yes.</p>
      <p className="idk-dim">Suggestions come from your contacts, so connect them first. A contact hears from Index only after you send an intro and both agents agree it&apos;s a fit. Then their agent emails them your message.</p>
    </ContactsSetup>
  );
}

/**
 * Introduce: pairs you could introduce (someone in your networks ⇄ one of
 * your contacts not on Index), and the introductions you woke. Needs your
 * contacts first; those live in My contacts.
 */
export default function IntroducePage() {
  const { isAuthenticated, isLoading: authLoading, user } = useAuthContext();
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createIntroducerService(api), [api]);
  const plain = useInAppFrame();
  const compact = useCompact();
  const rightSlot = useRightSlot();
  // The person opened on the right, in the running list's place; closing brings the list back.
  const [side, setSide] = useState<SidePerson | null>(null);
  useEffect(() => {
    if (!side) return;
    // Esc closes them, unless you're halfway through typing something.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT") && (target as HTMLTextAreaElement).value.trim() !== "") return;
      event.preventDefault();
      setSide(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [side]);
  const navigate = useNavigate();

  // By the person you can help, with a search to add anyone yourself. The list by your contact
  // people are looking for, where you invite the contact, is at ?view=contacts.
  const [params] = useSearchParams();
  const view: "people" | "contacts" = params.get("view") === "contacts" ? "contacts" : "people";
  const [wanted, setWanted] = useState<WantedContact[] | null>(null);

  const [status, setStatus] = useState<IntroducerStatus | null>(null);
  const [proposals, setProposals] = useState<OpportunityProposal[] | null>(null);
  const [runs, setRuns] = useState<IntroductionProgress[]>([]);
  const [freshId, setFreshId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Proposals opened from this page; when one's agents are up, it lights up in the running column.
  const openingHere = useRef(new Set<string>());
  const later = useUndo();
  const { info: showInfo } = useNotifications();
  // Skips wait behind "undo" for a few seconds before they reach the server.
  const [skipping, setSkipping] = useState<Set<string>>(() => new Set());
  // Pairs you said never to suggest hide at once; the change waits behind "undo".
  // Contacts are keyed by contact id, members of your networks by their user id.
  const [hiding, setHiding] = useState<Set<string>>(() => new Set());
  const [hidingMembers, setHidingMembers] = useState<Set<string>>(() => new Set());

  // "Clear" hides the ended introductions at once; the change waits behind "undo".
  const [clearing, setClearing] = useState(false);

  const refreshRuns = useCallback(async () => {
    try {
      setRuns(await service.introductions());
    } catch (err) {
      logger.warn("introductions failed", { error: String(err) });
    }
  }, [service]);

  const refreshProposals = useCallback(async () => {
    try {
      const next = await service.proposals();
      setProposals(next);
      for (const id of [...openingHere.current]) {
        if (next.some((p) => p.id === id && p.status === "opening")) continue;
        openingHere.current.delete(id);
        const runsNow = await service.introductions();
        setRuns(runsNow);
        setFreshId(runsNow[0]?.opportunityId ?? null);
      }
    } catch (err) {
      logger.warn("proposals failed", { error: String(err) });
    }
  }, [service]);

  // "Contacts" reads the pairs by contact, and again whenever the pairs change.
  useEffect(() => {
    if (!proposals) return;
    let stale = false;
    service.wanted()
      .then((next) => { if (!stale) setWanted(next); })
      .catch((err: unknown) => logger.warn("wanted failed", { error: String(err) }));
    return () => { stale = true; };
  }, [proposals, service]);

  const load = useCallback(async () => {
    const s = await service.status();
    setStatus(s);
    if (s.contacts.lastImportAt) setProposals(await service.proposals());
    await refreshRuns();
  }, [service, refreshRuns]);

  useEffect(() => {
    if (!isAuthenticated) return;
    load().catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't load"));
  }, [load, isAuthenticated]);

  // Regenerate: new pairs from your closest contacts, each looked up and judged. Polls the desk until that is done.
  const [regenerating, setRegenerating] = useState(false);
  // Who the look now running is for, so an empty desk after it reads as "nothing found".
  const [lookedFor, setLookedFor] = useState<string | null>(null);
  // One look runs at a time: people added meanwhile wait here, in order, and start as each one ends.
  const lookQueue = useRef<PickablePerson[]>([]);
  const [queued, setQueued] = useState<string[]>([]);
  // Looks that ran to the end, so a person with nothing found keeps saying so after the next look starts.
  const [looked, setLooked] = useState<Set<string>>(() => new Set());
  const keyOf = (who: PickablePerson) => `${who.kind}:${who.id}`;
  const enqueue = useCallback((who: PickablePerson, first = false) => {
    const rest = lookQueue.current.filter((other) => keyOf(other) !== keyOf(who));
    lookQueue.current = first ? [who, ...rest] : [...rest, who];
    setQueued(lookQueue.current.map(keyOf));
  }, []);

  const startLook = useCallback(async (who: PickablePerson) => {
    setError(null);
    setLookedFor(keyOf(who));
    setRegenerating(true);
    try {
      await service.generate(who);
    } catch (err) {
      setLookedFor(null);
      if ((err as { status?: number }).status === 409) {
        // A run is already going: wait for it, then this look goes first.
        enqueue(who, true);
        return;
      }
      setError(err instanceof Error ? err.message : "Couldn't look for pairs");
      if (!lookQueue.current.length) setRegenerating(false);
    }
  }, [service, enqueue]);

  useEffect(() => {
    if (!regenerating) return;
    const t = setInterval(() => {
      void (async () => {
        const running = await service.regenerating().catch(() => false);
        await refreshProposals();
        if (running) return;
        setLookedFor((done) => {
          if (done) setLooked((all) => new Set(all).add(done));
          return done;
        });
        const next = lookQueue.current.shift();
        setQueued(lookQueue.current.map(keyOf));
        if (next) void startLook(next);
        else setRegenerating(false);
      })();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [regenerating, service, refreshProposals, startLook]);

  const regenerate = async () => {
    setError(null);
    setRegenerating(true);
    try {
      await service.regenerate();
    } catch (err) {
      // 409: a run is already going; keep polling it.
      if ((err as { status?: number }).status !== 409) {
        setRegenerating(false);
        setError(err instanceof Error ? err.message : "Couldn't refresh");
      }
    }
  };

  const regenerateButton = (className: string) => (
    <button type="button" className={className} disabled={regenerating} onClick={() => void regenerate()}>
      {regenerating ? "refreshing…" : "refresh"}
    </button>
  );

  // Pick a person: only their pairs show, and with none you can look for some just for them.
  const [person, setPerson] = useState<PickablePerson | null>(null);
  const personKey = person ? `${person.kind}:${person.id}` : null;
  const isTheirs = (p: OpportunityProposal) =>
    !person || (person.kind === "member" ? p.member.userId === person.id : p.contact.id === person.id);

  // Look for pairs for one person. With a look already running, this one waits its turn.
  const generate = async (who: PickablePerson) => {
    if (regenerating) { enqueue(who); return; }
    await startLook(who);
  };

  const picker = <IntroducePersonPicker search={service.people} value={person} onChange={setPerson} />;

  // On the desktop page a picked person is added to the list instead of filtering it.
  // Kept in this browser, so a reload still shows who you added and how their checks went.
  const [added, setAdded] = useState<PickablePerson[]>(() => {
    try { return JSON.parse(localStorage.getItem(ADDED_KEY) ?? "[]") as PickablePerson[]; } catch { return []; }
  });
  const [justAdded, setJustAdded] = useState<string | null>(null);
  useEffect(() => {
    try { localStorage.setItem(ADDED_KEY, JSON.stringify(added.slice(0, 12))); } catch { /* private window: nothing kept */ }
  }, [added]);
  const addedState = (who: PickablePerson): AddedState => {
    const key = keyOf(who);
    if (queued.includes(key)) return "queued";
    if (lookedFor === key && regenerating) return "looking";
    return looked.has(key) || lookedFor === key ? "none" : "idle";
  };

  const noPairsFor = (who: PickablePerson, buttonClass: string) => {
    const name = first(who.name);
    if (regenerating) return <>Looking for pairs for {name}. Index checks each one on the web before it shows here, so this can take a few minutes.</>;
    const lookedHere = lookedFor === personKey || (!!personKey && looked.has(personKey));
    return (
      <>
        {lookedHere ? `Nothing worth introducing for ${name} right now.` : `No pairs with ${name} yet.`}
        <div className="ipk-go">
          <button type="button" className={buttonClass} onClick={() => void generate(who)}>{lookedHere ? "Look again" : `Find pairs for ${name}`}</button>
        </div>
      </>
    );
  };

  const contactsImport = useContactsImport({ service, status, reload: load, here: "/introduce" });

  // Keep the page fresh while anything is moving: proposals being opened, agents talking.
  const opening = (proposals ?? []).filter((p) => p.status === "opening");
  const anyLive = opening.length > 0 || runs.some((r) => !isFinal(r));
  useEffect(() => {
    if (!anyLive) return;
    const t = setInterval(() => {
      if (opening.length) void refreshProposals();
      void refreshRuns();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [anyLive, opening.length, refreshProposals, refreshRuns]);

  const open = async (proposal: OpportunityProposal, context: string) => {
    const sent = await service.open(proposal.id, context);
    if (sent.dryRun) {
      // Test mode: nothing was sent. The pair leaves the list as a sent one would, until you reload.
      showInfo("test mode: nothing was sent", "this API is set not to make real introductions. reload to bring the pair back.");
      setSkipping((all) => new Set(all).add(proposal.id));
      return;
    }
    openingHere.current.add(proposal.id);
    setProposals((all) => all?.map((p) => (p.id === proposal.id ? { ...p, status: "opening", failure: null } : p)) ?? all);
  };

  const skip = (proposal: OpportunityProposal) => {
    setProposals((all) => all?.filter((p) => p.id !== proposal.id) ?? all);
    service.skip(proposal.id).catch((err: unknown) => logger.warn("skip failed", { error: String(err) }));
  };

  const unhide = (contactId: string) => setHiding((all) => { const next = new Set(all); next.delete(contactId); return next; });

  const unhideMember = (userId: string) => setHidingMembers((all) => { const next = new Set(all); next.delete(userId); return next; });

  // The list of who you never want suggested lives in My contacts; the toast links there.
  const toNever = { label: "see list ›", go: () => navigate("/networks/contacts?filter=excluded") };

  const neverSuggest = (p: OpportunityProposal, who: NeverWho) => {
    const failed = (err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save");
    if (who === "member") {
      const userId = p.member.userId;
      setHidingMembers((all) => new Set(all).add(userId));
      later(`won't suggest ${p.member.name} again`, () => service.setMemberExcluded(userId, true)
        .then(() => setProposals((all) => all?.filter((x) => x.member.userId !== userId) ?? all))
        .catch(failed)
        .finally(() => unhideMember(userId)), () => unhideMember(userId), toNever);
      return;
    }
    const id = p.contact.id;
    setHiding((all) => new Set(all).add(id));
    later(`won't suggest ${p.contact.name} again`, () => service.setExcluded(id, true)
      .then(() => setProposals((all) => all?.filter((x) => x.contact.id !== id) ?? all))
      .catch(failed)
      .finally(() => unhide(id)), () => unhide(id), toNever);
  };

  // "Skip" on a person: every pair waiting for them leaves the desk. New pairs can bring them back.
  const skipPerson = (p: OpportunityProposal) => {
    const userId = p.member.userId;
    const intentId = p.member.intentId;
    if (!intentId) return;
    setHidingMembers((all) => new Set(all).add(userId));
    later(`skipped ${p.member.name}`, () => service.dismissHelp(intentId)
      .then(() => setProposals((all) => all?.filter((x) => x.member.userId !== userId || x.status !== "proposed") ?? all))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save"))
      .finally(() => unhideMember(userId)), () => unhideMember(userId), {
      label: `never suggest ${first(p.member.name)}`,
      go: () => {
        service.setMemberExcluded(userId, true)
          .then(() => setProposals((all) => all?.filter((x) => x.member.userId !== userId) ?? all))
          .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save"));
      },
    });
  };

  // "Clear" beside "ended": your ended introductions leave the list. Nothing changes for the two people.
  const clearEnded = () => {
    const count = runs.filter(isFinal).length;
    if (!count) return;
    setClearing(true);
    later(`cleared ${count} ended`, () => service.clearIntroductions()
      .then(refreshRuns)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save"))
      .finally(() => setClearing(false)), () => setClearing(false));
  };

  // Signed out: sign in first, then come back here.
  if (!authLoading && !isAuthenticated) return <Navigate to="/login?next=/introduce" replace />;

  // Ranked: open your closest contacts, with how often you met each.
  const toContacts = () => navigate(status?.pool?.ranked ? "/networks/contacts?filter=closest" : "/networks/contacts");
  const waiting = (proposals ?? []).filter((p) => p.status !== "opening" && !hiding.has(p.contact.id) && !hidingMembers.has(p.member.userId) && isTheirs(p));
  const ready = !!status?.contacts.lastImportAt;
  // Where pairs come from: your closest contacts, and the one network when pairs come from one.
  // "Closest" only once they're ranked by how often you email or meet them.
  const poolLine = status?.pool
    ? `from ${status.pool.ranked ? `your ${status.pool.contacts} closest contacts` : `${status.pool.contacts} of your contacts`}${status.pool.network ? ` · ${status.pool.network}` : ""} ›`
    : `from ${status?.contacts.total ?? 0} contacts ›`;
  // Closeness comes from your calendar: offer it until Google allows it.
  const askCalendar = ready && !!status && calendarClosenessOn() && !status.google.calendarScope;
  const calendarLink = (className: string) => askCalendar
    ? <button type="button" className={className} onClick={() => void contactsImport.connect()}>rank by who you meet ›</button>
    : null;
  const contactsLink = ready && status
    ? <>{calendarLink("idk-open")}<button type="button" className="idk-open" onClick={toContacts}>{poolLine}</button></>
    : null;

  // A desktop inside the app: a page like home's with the pairs, and a window on
  // the right like home's: what's running, or the person you picked.
  if (plain && !compact) {
    const shown = waiting.filter((p) => !skipping.has(p.id));
    // Waking or skipping a pair is done with it: whoever was open on the right closes, and running shows again.
    const wake = (p: OpportunityProposal, context: string) => { setSide(null); return open(p, context); };
    // Contacts with someone left to introduce, without the pairs you skipped or said never to suggest.
    const wantedShown = (wanted ?? [])
      .filter((w) => !hiding.has(w.contact.id))
      .map((w) => ({ ...w, pairs: w.pairs.filter((p) => p.status !== "opening" && !skipping.has(p.id) && !hidingMembers.has(p.member.userId)) }))
      .filter((w) => w.pairs.length > 0);
    // You sent a contact your invite: Index remembers it, and who it named. Nothing goes to those people.
    const invited = (contact: WantedContact, named: OpportunityProposal[], words: InviteWords) => {
      const mark = (at: string | null) => setWanted((all) => all?.map((w) => (w.contact.id === contact.contact.id ? { ...w, invitedAt: at } : w)) ?? all);
      mark(new Date().toISOString());
      service.invited(contact.contact.id, named.map((p) => p.id), words)
        .catch(() => { mark(contact.invitedAt); setError(`Couldn't send the invite to ${first(contact.contact.name)}`); });
    };
    // "Skip" on a contact: you won't invite them, so every pair of theirs leaves.
    const skipContact = (contact: WantedContact) => {
      const ids = contact.pairs.map((p) => p.id);
      setSkipping((all) => new Set([...all, ...ids]));
      later(`skipped ${first(contact.contact.name)}`, () => { for (const pair of contact.pairs) skip(pair); }, () => {
        setSkipping((all) => { const next = new Set(all); for (const id of ids) next.delete(id); return next; });
      }, {
        // The same second step skipping a person offers: for good.
        label: `never suggest ${first(contact.contact.name)}`,
        go: () => {
          const id = contact.contact.id;
          service.setExcluded(id, true)
            .then(() => setProposals((all) => all?.filter((x) => x.contact.id !== id) ?? all))
            .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save"));
        },
      });
    };
    // In the one list a contact gets a line of their own only when at least two people are looking for them:
    // with one, they are already inside that person's line.
    const contactLines = wantedShown.filter((w) => w.pairs.length >= 2);
    const peopleCount = new Set(shown.map((p) => p.member.userId)).size + contactLines.length;
    const skipLater = (p: OpportunityProposal) => {
      setSide(null);
      setSkipping((all) => new Set(all).add(p.id));
      later(`skipped ${first(p.member.name)} ⇄ ${first(p.contact.name)}`, () => skip(p), () => {
        setSkipping((all) => { const next = new Set(all); next.delete(p.id); return next; });
      }, {
        // For good, and for everyone: the contact leaves every pair.
        label: `never suggest ${first(p.contact.name)}`,
        go: () => {
          const id = p.contact.id;
          service.setExcluded(id, true)
            .then(() => setProposals((all) => all?.filter((x) => x.contact.id !== id) ?? all))
            .catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save"));
        },
      });
    };
    // Nothing under the title once your contacts are in, bar the offer to rank them by who you meet.
    const calendar = calendarLink("sv-open");
    const sub = ready && calendar ? <><span className="sp" />{calendar}</> : undefined;
    return (
      <>
      <PageView title={"Introduce"} sub={sub}>
        {!status ? (
          <div className="sv-empty sv-page-gap">{error ?? "loading…"}</div>
        ) : !ready ? (
          <div className="idk sv-idk-page"><NeedsContacts status={status} importing={contactsImport.importing} error={contactsImport.error} onConnect={() => void contactsImport.connect()} onImport={() => void contactsImport.doImport()} /></div>
        ) : (
          <div className="sv-intro-cols">
            <section className="sv-intro-pairs">
              <div className="sv-lh sv-lh-fold" id="pairs">
                <span>
                  you can help
                  {view === "contacts" && wanted ? ` · ${wantedShown.length}` : view === "people" ? ` · ${peopleCount}` : ""}
                  {status.dryRun && <span className="sv-hp-test" title="send intro makes no real introduction on this API">test mode</span>}
                </span>
                {regenerateButton("sv-open")}
              </div>
              {view === "contacts" ? (
                <>
                  {error && <div className="sv-empty sv-pair-err">{error}</div>}
                  {wanted === null ? (
                    <div className="sv-empty">loading contacts…</div>
                  ) : wantedShown.length === 0 ? (
                    <div className="sv-empty">Nobody in your networks is looking for one of your contacts yet. Index checks your contacts in the background against what people post, and they show up here when someone fits.</div>
                  ) : (
                    <WantedContacts contacts={wantedShown} senderName={user?.name} onInvited={invited} onSkip={skipLater} onSkipContact={skipContact} />
                  )}
                </>
              ) : (<>
              <div className="sv-pick-row">
                <IntroducePersonPicker
                  search={service.people}
                  value={null}
                  placeholder="add someone: a contact or a person in your networks"
                  onChange={(who) => {
                    if (!who) return;
                    setAdded((all) => [who, ...all.filter((other) => !samePerson(other, who))]);
                    setJustAdded(keyOf(who));
                    // Nothing for them yet: start looking straight away, unless they share no ask to look for.
                    if (!shown.some((p) => pairsOf(who, [p])) && canLook(who)) void generate(who);
                  }}
                />
              </div>
              {error && <div className="sv-empty sv-pair-err">{error}</div>}
              {proposals === null ? (
                <div className="sv-empty">loading pairs…</div>
              ) : shown.length === 0 && added.length === 0 && contactLines.length === 0 ? (
                <div className="sv-empty">No pairs yet. Index matches your contacts in the background, against what people in your networks post. New pairs show up here as they come in.</div>
              ) : <DraftIntro.Provider value={service.draft}><PairGroups
                proposals={shown} wanted={contactLines} senderName={user?.name} onInvited={invited} onSkipContact={skipContact} onOpen={wake} onSkip={skipLater} onNever={neverSuggest} onSkipPerson={skipPerson} onPerson={setSide}
                added={added}
                justAdded={justAdded}
                addedState={addedState}
                loadLooks={service.looks}
                onRefresh={() => void refreshProposals()}
                onRemove={(who) => {
                  setAdded((all) => all.filter((other) => !samePerson(other, who)));
                  lookQueue.current = lookQueue.current.filter((other) => !samePerson(other, who));
                  setQueued(lookQueue.current.map(keyOf));
                }}
                searchContacts={service.helpContacts}
                searchPeople={service.people}
                onSuggest={async (intentId, contact) => { await service.suggest(intentId, contact.id); await refreshProposals(); }}
                onIntroduceMember={async (intentId, member, context) => {
                  const sent = await service.introduceMember(intentId, member.id, context);
                  return sent.dryRun ? "test" : sent.outcome;
                }}
              /></DraftIntro.Provider>}
              </>)}
            </section>
          </div>
        )}
      </PageView>
      {rightSlot && ready && createPortal(
        <section className="ih-agentwin sv-matchwin" aria-label={side ? `you and ${first(side.name)}` : "running introductions"}>
          <div className="sv">
            <section className="sv-pane" data-zone="pane">
              {side
                ? <PersonSide key={side.key} who={side} onClose={() => setSide(null)} />
                : <RunWindow runs={clearing ? runs.filter((r) => !isFinal(r)) : runs} opening={opening} freshId={freshId} onPerson={setSide} onClear={clearEnded} />}
            </section>
          </div>
        </section>,
        rightSlot,
      )}
      </>
    );
  }

  const desk = (
    <div className="idk">
      {!status ? (
        error ? <div className="idk-error">{error}</div> : <p className="idk-dim">loading…</p>
      ) : !ready ? (
        <NeedsContacts status={status} importing={contactsImport.importing} error={contactsImport.error} onConnect={() => void contactsImport.connect()} onImport={() => void contactsImport.doImport()} />
      ) : (
        <>
          <div className="idk-bar">
            <span>{waiting.length} pair{waiting.length === 1 ? "" : "s"} you could introduce</span>
            <span className="sp" />
            {contactsLink}
          </div>
          {error && <div className="idk-error" style={{ marginBottom: 10 }}>{error}</div>}
          <div className="idk-cols">
            <section className="idk-col">
              <h2 className="idk-h2">pairs you could introduce <span className="n">{waiting.length || ""}</span>{regenerateButton("idk-open idk-regen")}</h2>
              {picker}
              {proposals === null ? (
                <p className="idk-dim">loading pairs…</p>
              ) : waiting.length === 0 && person ? (
                <div className="idk-empty">{noPairsFor(person, "idk-btn go")}</div>
              ) : waiting.length === 0 ? (
                <div className="idk-empty">
                  No pairs yet. Index matches your contacts in the background, against what people in your networks post. New pairs show up here as they come in.
                </div>
              ) : (
                waiting.map((p) => <ProposalCard key={p.id} proposal={p} onOpen={open} onSkip={skip} onNever={neverSuggest} />)
              )}
            </section>
            <Running runs={runs} opening={opening} freshId={freshId} />
          </div>
        </>
      )}
    </div>
  );

  const headStatus = !ready ? undefined : `${waiting.length} pair${waiting.length === 1 ? "" : "s"} you could introduce`;

  if (plain) {
    return (
      <div className="ih-view pl">
        <div className="pl-col">
          <PageHead title={"Introduce"} status={headStatus} />
          <div className="pl-page">{desk}</div>
        </div>
      </div>
    );
  }

  return (
    <Stage width={1040} height="min(880px, calc(100vh - 96px))">
      <Window title="introduce" onClose={() => navigate("/")} style={{ height: "100%" }}>
        <div className="mac-scroll" style={{ flex: 1, overflowY: "auto", padding: compact ? "14px 16px 22px" : "18px 24px 22px" }}>
          {desk}
        </div>
      </Window>
    </Stage>
  );
}

export const Component = IntroducePage;
