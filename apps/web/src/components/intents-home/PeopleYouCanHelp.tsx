import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Ghost } from "lucide-react";
import { Link, useNavigate } from "react-router";

import UserAvatar from "@/components/UserAvatar";
import { markSeen, memberKey, readSeen, steppedBack } from "@/lib/introduce-rotation";
import { ListHead } from "@/components/intents-home/SplitView";
import { useUndo } from "@/components/intents-home/undo";
import NeverMenu, { type NeverWho } from "@/components/intents-home/NeverMenu";
import SuggestContact from "@/components/intents-home/SuggestContact";
import WantedContacts from "@/components/intents-home/WantedContacts";
import { useNotifications } from "@/contexts/NotificationContext";
import { useContactsImport } from "@/hooks/useContactsImport";
import type { HelpState } from "@/components/intents-home/useHelpRows";
import type { HelpCandidate, HelpRow, InviteWords, OpportunityProposal, PickablePerson, WantedContact } from "@/services/introducer";

/** How many people Home shows; "show all ›" opens the rest on Introduce. */
const SHOWN = 3;

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * Home's "you can help": one line per person (who and what they
 * want). A line opens in place the way Introduce
 * shows it: the name, the whole intent under it, then those people, each
 * with "introduce" and "skip". One line is open at a time. With nobody to help it renders nothing, unless you have
 * no contacts on Index yet: then it is the starter that connects them.
 *
 * Home shows the same pairs by contact first ("contacts"): your contacts who
 * are not on Index, with the people looking for someone like them under each.
 * "people" switches back to one line per person.
 *
 * With `forMember`, it is one person's profile instead: their line as on Home,
 * under the profile's own heading.
 */
export default function PeopleYouCanHelp({ rows, setRows, service, status, wanted, setWanted, forMember, senderName }: Omit<HelpState, "wanted" | "setWanted"> & Partial<Pick<HelpState, "wanted" | "setWanted">> & {
  forMember?: string;
  /** Your name, to sign the invite to a contact. */
  senderName?: string | null;
}) {
  const later = useUndo();
  const navigate = useNavigate();
  const { error: showError, info: showInfo } = useNotifications();
  const [openId, setOpenId] = useState<string | null>(null);
  // The candidate whose intro is being written, and its words.
  const [writing, setWriting] = useState<{ proposalId: string; text: string } | null>(null);
  const [sending, setSending] = useState<string | null>(null);

  // A face inside a row's line opens that profile, and so does the name once the row is open (folded, the name
  // opens the row like the rest of the line). The line is itself a button, so these are spans that act as links.
  const profileLink = (to: string, name: string) => ({
    role: "link" as const,
    tabIndex: 0,
    className: "sv-hp-who",
    title: `open ${name}`,
    onClick: (event: MouseEvent) => { event.stopPropagation(); navigate(to); },
    onKeyDown: (event: KeyboardEvent) => { if (event.key === "Enter") { event.stopPropagation(); event.preventDefault(); navigate(to); } },
  });

  // "skip" beside the name: the line is a button, so this is a span that acts as one.
  const act = (label: string, run: () => void) => ({
    role: "button" as const,
    tabIndex: 0,
    className: "sv-link",
    "aria-label": label,
    onClick: (event: MouseEvent) => { event.stopPropagation(); run(); },
    onKeyDown: (event: KeyboardEvent) => { if (event.key === "Enter" || event.key === " ") { event.stopPropagation(); event.preventDefault(); run(); } },
  });

  const patch = useCallback((intentId: string, change: (row: HelpRow) => HelpRow | null) => {
    setRows((current) => current && current.flatMap((row) => {
      if (row.intentId !== intentId) return [row];
      const next = change(row);
      return next ? [next] : [];
    }));
  }, [setRows]);

  // On Home, wait for the contacts too, so the list doesn't swap under you.
  // Home's one introduction: the best one, unless it led on two earlier days and you did nothing with it.
  const [seen] = useState(readSeen);
  const leadRow = !forMember && rows ? [...rows].sort((a, b) => Number(steppedBack(seen, memberKey(a.member.userId))) - Number(steppedBack(seen, memberKey(b.member.userId))))[0] : undefined;
  const leadId = wanted ? leadRow?.member.userId : undefined;
  const markedLead = useRef(false);
  useEffect(() => {
    if (!leadId || markedLead.current) return;
    markedLead.current = true;
    markSeen([memberKey(leadId)]);
  }, [leadId]);

  if (!rows || (!forMember && wanted === null)) return null;
  // Nobody to help and no contacts yet: offer the way in instead of nothing.
  if (rows.length === 0) return !forMember && status && status.contacts.total === 0 ? <IntroduceStarter service={service} status={status} /> : null;

  const introduce = async (row: HelpRow, candidate: HelpCandidate, text: string) => {
    const context = text.trim();
    if (!context) return;
    setSending(candidate.proposalId);
    try {
      const sent = await service.open(candidate.proposalId, context);
      if (sent.dryRun) showInfo("test mode: nothing was sent", "this API is set not to make real introductions.");
      setWriting(null);
      patch(row.intentId, (r) => ({ ...r, candidates: r.candidates.map((c) => c.proposalId === candidate.proposalId ? { ...c, status: "opening" } : c) }));
    } catch {
      showError(`couldn't introduce ${first(candidate.contact.name)}. try again.`);
    } finally {
      setSending(null);
    }
  };

  // "Someone else in mind": your own pick joins the row at once, with an empty intro to write.
  const suggest = async (row: HelpRow, contact: PickablePerson) => {
    await service.suggest(row.intentId, contact.id);
    setRows(forMember ? await service.helpFor(forMember) : await service.help());
  };

  // "Someone else in mind", already on Index: no pair to keep, the intro goes out with your note.
  const introduceMember = async (row: HelpRow, member: PickablePerson, context: string) => {
    const sent = await service.introduceMember(row.intentId, member.id, context);
    return sent.dryRun ? "test" as const : sent.outcome;
  };

  // "Skip" beside a person's name: they leave the list with every pair waiting for them; new pairs
  // can bring them back. The message that follows can make it for good.
  const skipPerson = (row: HelpRow) => {
    const before = rows;
    const memberId = row.member.userId;
    setRows((current) => current && current.filter((r) => r.member.userId !== memberId));
    if (openId === row.intentId) setOpenId(null);
    const back = () => setRows(before);
    later(`skipped ${row.member.name}`, () => {
      service.dismissHelp(row.intentId).catch(() => { showError("couldn't save that."); back(); });
    }, back, {
      label: `never suggest ${first(row.member.name)}`,
      go: () => { service.setMemberExcluded(memberId, true).catch(() => showError("couldn't save that.")); },
    });
  };

  // "Never suggest", from the "⋯" beside a contact: the person leaves for good, or that contact leaves every row.
  const never = (row: HelpRow, candidate: HelpCandidate, side: NeverWho) => {
    const before = rows;
    const memberId = row.member.userId;
    const contactId = candidate.contact.id;
    setRows((current) => current && (side === "member"
      ? current.filter((r) => r.member.userId !== memberId)
      : current.flatMap((r) => {
        const candidates = r.candidates.filter((c) => c.contact.id !== contactId);
        return candidates.length ? [{ ...r, candidates }] : [];
      })));
    if (side === "member" && openId === row.intentId) setOpenId(null);
    const back = () => setRows(before);
    later(`won't suggest ${side === "member" ? row.member.name : candidate.contact.name} again`, () => {
      (side === "member" ? service.setMemberExcluded(memberId, true) : service.setExcluded(contactId, true))
        .catch(() => { showError("couldn't save that."); back(); });
    }, back);
  };

  const notThem = (row: HelpRow, candidate: HelpCandidate) => {
    const at = row.candidates.findIndex((c) => c.proposalId === candidate.proposalId);
    patch(row.intentId, (r) => {
      const candidates = r.candidates.filter((c) => c.proposalId !== candidate.proposalId);
      return candidates.length ? { ...r, candidates } : null;
    });
    const back = () => setRows((current) => {
      if (!current) return current;
      if (!current.some((r) => r.intentId === row.intentId)) return [...current, { ...row, candidates: [candidate] }];
      return current.map((r) => r.intentId === row.intentId
        ? { ...r, candidates: [...r.candidates.slice(0, at), candidate, ...r.candidates.slice(at)] }
        : r);
    });
    later(`won't suggest ${first(candidate.contact.name)} for ${first(row.member.name)}`, () => {
      service.skip(candidate.proposalId).catch(() => { showError("couldn't save that."); back(); });
    }, back, {
      // For good, and for everyone: the contact leaves every row.
      label: `never suggest ${first(candidate.contact.name)}`,
      go: () => {
        const contactId = candidate.contact.id;
        setRows((current) => current && current.flatMap((r) => {
          const candidates = r.candidates.filter((c) => c.contact.id !== contactId);
          return candidates.length ? [{ ...r, candidates }] : [];
        }));
        service.setExcluded(contactId, true).catch(() => showError("couldn't save that."));
      },
    });
  };

  // Contacts someone is still looking for. They are the list when there are any: you invite the
  // contact, rather than introduce people one by one.
  const contacts = forMember ? [] : (wanted ?? [])
    .map((w) => ({ ...w, pairs: w.pairs.filter((p) => p.status !== "opening") }))
    .filter((w) => w.pairs.length > 0);
  const view = contacts.length ? "contacts" : "people";

  // "Send invite": Index emails the contact, naming those people, with your note. Nothing goes to them.
  const invitedFrom = (contact: WantedContact, named: OpportunityProposal[], words: InviteWords) => {
    const mark = (at: string | null) => setWanted?.((all) => all && all.map((w) => (w.contact.id === contact.contact.id ? { ...w, invitedAt: at } : w)));
    mark(new Date().toISOString());
    service.invited(contact.contact.id, named.map((p) => p.id), words)
      .then((sent) => showInfo(sent.dryRun ? `test mode: no email went to ${first(contact.contact.name)}.` : `invite sent to ${first(contact.contact.name)}.`))
      .catch(() => { mark(contact.invitedAt); showError(`couldn't send the invite to ${first(contact.contact.name)}.`); });
  };

  // "Skip" beside a person under a contact: that pair leaves both lists.
  const skipFrom = (pair: OpportunityProposal) => {
    const before = { wanted: wanted ?? null, rows };
    setWanted?.((all) => all && all.flatMap((w) => {
      const pairs = w.pairs.filter((p) => p.id !== pair.id);
      return pairs.length ? [{ ...w, pairs }] : [];
    }));
    setRows((all) => all && all.flatMap((r) => {
      const candidates = r.candidates.filter((c) => c.proposalId !== pair.id);
      return candidates.length ? [{ ...r, candidates }] : [];
    }));
    const back = () => { setWanted?.(before.wanted); setRows(before.rows); };
    later(`won't suggest ${first(pair.contact.name)} for ${first(pair.member.name)}`, () => {
      service.skip(pair.id).catch(() => { showError("couldn't save that."); back(); });
    }, back);
  };

  // "Skip" on a contact: you won't invite them, so every pair of theirs leaves both lists.
  const skipContact = (contact: WantedContact) => {
    const before = { wanted: wanted ?? null, rows };
    const ids = new Set(contact.pairs.map((p) => p.id));
    setWanted?.((all) => all && all.filter((w) => w.contact.id !== contact.contact.id));
    setRows((all) => all && all.flatMap((r) => {
      const candidates = r.candidates.filter((c) => !ids.has(c.proposalId));
      return candidates.length ? [{ ...r, candidates }] : [];
    }));
    const back = () => { setWanted?.(before.wanted); setRows(before.rows); };
    later(`skipped ${first(contact.contact.name)}`, () => {
      Promise.all([...ids].map((id) => service.skip(id))).catch(() => { showError("couldn't save that."); back(); });
    }, back, {
      // For good: the contact is never suggested or offered for an invite again.
      label: `never suggest ${first(contact.contact.name)}`,
      go: () => {
        const contactId = contact.contact.id;
        setRows((current) => current && current.flatMap((r) => {
          const candidates = r.candidates.filter((c) => c.contact.id !== contactId);
          return candidates.length ? [{ ...r, candidates }] : [];
        }));
        service.setExcluded(contactId, true).catch(() => showError("couldn't save that."));
      },
    });
  };

  // Home leads with one introduction you could make, then the contacts to invite: both kinds, not invites alone.
  const lead = view === "contacts" && leadRow ? [leadRow] : [];
  const count = view === "contacts" ? contacts.length + lead.length : rows.length;

  return (
    <>
      {!forMember && <ListHead id="help" fold={count > SHOWN ? { open: false, toggle: () => navigate("/introduce") } : null}>you can help · {count}{status?.dryRun && <span className="sv-hp-test" title="send intro makes no real introduction on this API">test mode</span>}</ListHead>}
      {(view === "contacts" ? lead : forMember ? rows : rows.slice(0, SHOWN)).map((row) => {
        const open = row.intentId === openId;
        return (
          <div key={row.intentId} className={`sv-hp${open ? " on roomy" : ""}`}>
            <button
              type="button"
              className="sv-hp-line"
              aria-expanded={open}
              onClick={() => { setOpenId(open ? null : row.intentId); setWriting(null); }}
            >
              <span {...profileLink(`/u/${row.member.userId}`, row.member.name)}>
                <UserAvatar id={row.member.userId} name={row.member.name} avatar={row.member.avatar} size={26} />
              </span>
              <span className="sv-hp-t">
                <span className="sv-hp-nm">
                  <b {...(open ? profileLink(`/u/${row.member.userId}`, row.member.name) : {})}>{row.member.name}</b>
                  {open && <span className="sv-hp-ps"> · <span {...act(`skip ${row.member.name}`, () => skipPerson(row))}>skip</span></span>}
                </span>
                {open ? row.intentFull || row.intentText : row.intentText}
              </span>
              <span className="sv-hp-chev" aria-hidden="true">›</span>
            </button>
            {open && (
              <div className="sv-hp-open">
                {row.candidates.map((candidate) => {
                  const draft = writing?.proposalId === candidate.proposalId ? writing : null;
                  const name = candidate.contact.name;
                  return (
                    <div key={candidate.proposalId} className="sv-hp-cand">
                      {candidate.contact.ghostUserId
                        ? <Link to={`/u/${candidate.contact.ghostUserId}`} className="sv-hp-face" title={`open ${name}`}><UserAvatar id={candidate.contact.ghostUserId} name={name} avatar={candidate.contact.avatar} size={26} /></Link>
                        : <UserAvatar id={candidate.contact.id} name={name} avatar={candidate.contact.avatar} size={26} />}
                      <div className="sv-hp-cb">
                        <div className="sv-hp-cn">{candidate.contact.ghostUserId ? <Link to={`/u/${candidate.contact.ghostUserId}`} className="sv-hp-who" title={`open ${name}`}>{name}</Link> : name}<span className="sv-notonindex" title="not on Index" aria-label="not on Index" role="img"> <Ghost size={12} strokeWidth={2} aria-hidden /></span></div>
                        <div className="sv-hp-cl">{candidate.contact.line || candidate.contact.detail}</div>
                        {draft && (
                          <form
                            className="sv-hp-write"
                            onSubmit={(event) => { event.preventDefault(); void introduce(row, candidate, draft.text); }}
                          >
                            <textarea
                              value={draft.text}
                              onChange={(event) => setWriting({ proposalId: candidate.proposalId, text: event.target.value })}
                              rows={3}
                              maxLength={2000}
                              autoFocus
                              placeholder={`why ${first(row.member.name)} and ${first(name)} should talk`}
                              aria-label={`your intro for ${first(row.member.name)} and ${first(name)}`}
                            />
                            <div className="sv-actions">
                              <button type="submit" className="sv-btn go sm" disabled={!draft.text.trim() || sending === candidate.proposalId}>
                                {sending === candidate.proposalId ? "sending…" : "send intro"}
                              </button>
                              <button type="button" className="sv-link sv-hp-skip" onClick={() => setWriting(null)}>cancel</button>
                            </div>
                          </form>
                        )}
                      </div>
                      {candidate.status === "opening" ? (
                        <span className="sv-via">introduced. both agents are talking it over.</span>
                      ) : !draft && (
                        <span className="sv-actions sv-hp-act">
                          <button type="button" className="sv-btn sm" onClick={() => setWriting({ proposalId: candidate.proposalId, text: candidate.draft })}>introduce</button>
                          <button type="button" className="sv-link sv-hp-skip" onClick={() => notThem(row, candidate)}>skip</button>
                          <NeverMenu memberName={row.member.name} contactName={name} onNever={(side) => never(row, candidate, side)} />
                        </span>
                      )}
                    </div>
                  );
                })}
                <SuggestContact
                  forName={first(row.member.name)}
                  search={(q) => service.helpContacts(q, row.intentId)}
                  onPick={(contact) => suggest(row, contact)}
                  onIntroduce={(member, context) => introduceMember(row, member, context)}
                />
              </div>
            )}
          </div>
        );
      })}
      {view === "contacts" && <WantedContacts contacts={contacts.slice(0, SHOWN - lead.length)} senderName={senderName} onInvited={invitedFrom} onSkip={skipFrom} onSkipContact={skipContact} />}
    </>
  );
}

const STARTER_DECLINED = "index:introduce-starter-declined";
/** After "skip" the starter stays away this long, and after this many it stays away for good. */
const STARTER_REST_MS = 7 * 24 * 60 * 60 * 1000;
const STARTER_MAX_DECLINES = 3;

type Declines = { count: number; at: number };

function readDeclines(): Declines {
  try {
    const stored = JSON.parse(localStorage.getItem(STARTER_DECLINED) ?? "null") as Partial<Declines> | null;
    if (stored && Number.isFinite(stored.count) && Number.isFinite(stored.at)) return { count: stored.count!, at: stored.at! };
  } catch { /* unreadable: as if never declined */ }
  return { count: 0, at: 0 };
}

/** Whether the starter is put away: declined within the last week, or declined three times. */
function starterResting({ count, at }: Declines, now: number): boolean {
  return count >= STARTER_MAX_DECLINES || (count > 0 && now - at < STARTER_REST_MS);
}

/**
 * The way into introducing, for someone with no contacts on Index: what it
 * is in a sentence, and one button. Not connected, it opens Google, which
 * sends them to /introduce to read the contacts. Already connected, it
 * reads them here and then opens /introduce. "skip" puts it away on this
 * browser for a week; the third "skip" puts it away for good.
 */
function IntroduceStarter({ service, status }: Pick<HelpState, "service"> & { status: NonNullable<HelpState["status"]> }) {
  const navigate = useNavigate();
  const [hidden, setHidden] = useState(() => starterResting(readDeclines(), Date.now()));
  // `reload` runs only once the contacts are read: Introduce then shows the pairs being made.
  const { importing, error, connect, doImport } = useContactsImport({ service, status, reload: async () => { navigate("/introduce"); }, here: "/introduce" });
  if (hidden) return null;
  const connected = status.google.linked && status.google.contactsScope;
  const hide = () => {
    setHidden(true);
    try {
      localStorage.setItem(STARTER_DECLINED, JSON.stringify({ count: readDeclines().count + 1, at: Date.now() }));
    } catch { /* it just comes back next visit */ }
  };
  return (
    <>
      <ListHead id="help">you can help</ListHead>
      <div className="sv-hp-start">
        <p>
          <b>introduce people you know to people on Index.</b><br />
          connect your Google contacts. when someone here is looking
          for a person you know, you&apos;ll see it and can introduce them. only you can see your contacts.
        </p>
        <span className="sv-actions">
          <button type="button" className="sv-btn go sm" disabled={importing} onClick={() => void (connected ? doImport() : connect())}>
            {importing ? "syncing…" : connected ? "sync contacts ▸" : "connect Google contacts ▸"}
          </button>
          <button type="button" className="sv-link" onClick={hide}>skip</button>
        </span>
        {error && <p className="sv-hp-err">{error}</p>}
      </div>
    </>
  );
}
