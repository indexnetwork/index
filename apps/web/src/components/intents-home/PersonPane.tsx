import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { Maximize2 } from "lucide-react";
import { Link } from "react-router";

import UserAvatar from "@/components/UserAvatar";
import NegotiationConversation from "@/components/NegotiationConversation";
import { Placeholder } from "@/components/ui/Placeholder";
import { useNetworks, useOpportunities } from "@/contexts/APIContext";
import { useProfile } from "@/components/intents-home/useProfile";
import PeopleYouCanHelp from "@/components/intents-home/PeopleYouCanHelp";
import { useAuthContext } from "@/contexts/AuthContext";
import { useAuthenticatedAPI } from "@/lib/api";
import { createIntroducerService, type HelpRow } from "@/services/introducer";
import { OPPORTUNITY_PAGE } from "@/lib/features";
import { CLOSED_STATUSES, LIVE_STATUSES, PAIR_STATUSES, statusOf } from "@/components/intents-home/opportunityStatus";
import { networkPath } from "@/lib/network-path";
import { resolveSocials } from "@/lib/socials";
import { SOCIAL_ICONS } from "@/components/SocialIcons";
import type { RadarCardItem } from "@/services/opportunities";
import { OpportunityExpiration } from "@/components/intents-home/OpportunityExpiration";
import TheirAgent, { TheirAgentActions, useOpenTalk, type TheirAgentMode } from "@/components/intents-home/TheirAgent";

// Add context / offer to their agent is switched off for now; flip to bring it back.
const THEIR_AGENT_ENABLED = false;
import { useOptionalConversation } from "@/contexts/ConversationContext";

export type PersonTab = "summary" | "chat";

/** The person a pane is about. */
export interface PanePerson {
  name: string;
  userId?: string;
  avatar?: string | null;
  notOnIndex?: boolean;
  /** Used for the avatar's colour when there is no user yet. */
  fallbackId?: string;
}

/**
 * Who a person is, on top of their pane and their profile page: photo, name,
 * @handle. Whatever sits under the name (the tabs) comes as children.
 */
export function PersonHead({ person, handle, linked = true, actions, onClose, children }: {
  person: PanePerson;
  /** "@name", or what to show when there's none yet. */
  handle?: ReactNode;
  /** Photo and name open their profile (off on the profile itself). */
  linked?: boolean;
  /** Beside the name, e.g. your own profile's "edit profile". */
  actions?: ReactNode;
  onClose?: () => void;
  children?: ReactNode;
}) {
  const face = <UserAvatar id={person.userId ?? person.fallbackId} name={person.name} avatar={person.avatar} size={48} />;
  const link = linked && person.userId;
  return (
    <header className="sv-ph">
      {onClose && <button type="button" className="sv-x" aria-label="close (esc)" title="close (esc)" onClick={onClose}>×</button>}
      <div className="sv-pid">
        {link ? <Link to={`/u/${person.userId}`} title={`${person.name}'s profile`} style={{ display: "flex" }}>{face}</Link> : face}
        <div className="who">
          <div className="sv-pn">{link ? <Link to={`/u/${person.userId}`}>{person.name}</Link> : person.name}</div>
          <div className="sv-pu">
            {person.notOnIndex ? <span className="loc">not on index yet</span> : handle}
          </div>
        </div>
        {actions && <div className="sv-pact">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/**
 * One person, the same everywhere (home, an intent, conversations, their
 * profile): who they are on top (photo, name, @handle), then
 * "summary · chat" under the name. The header never moves. Summary is their
 * profile and every opportunity between you two; chat is the conversation in
 * a warm box joined to its composer.
 */
export function PersonPane({ person, tab, onTab, chatOff, chatCount, onClose, linked, summary, actions, foot, chat }: {
  person: PanePerson;
  tab: PersonTab;
  onTab: (tab: PersonTab) => void;
  /** Chat isn't open yet: what the chat tab says instead, above the foot. */
  chatOff?: string;
  /** Messages so far, beside "chat". */
  chatCount?: number;
  onClose?: () => void;
  /** Photo and name open their profile (off on the profile itself). */
  linked?: boolean;
  summary: ReactNode;
  /** Top right, beside the name: accept and pass while it's waiting on you. */
  actions?: ReactNode;
  foot?: ReactNode;
  chat: ReactNode;
}) {
  const profile = useProfile(person.userId);
  const first = person.name.split(" ")[0];
  const showChat = tab === "chat";
  // Once opened, the chat stays mounted behind summary, so a half-typed message survives the switch.
  const [chatOpened, setChatOpened] = useState(showChat);
  if (showChat && !chatOpened) setChatOpened(true);
  // Their agent, reached through your newest open talk with them. Its buttons take the
  // header's action area when nothing is waiting on you there (accept and pass come first).
  const openTalk = useOpenTalk(person.userId, useOptionalConversation()?.negotiations);
  const talk = THEIR_AGENT_ENABLED ? openTalk : null;
  const [talkMode, setTalkMode] = useState<TheirAgentMode | null>(null);
  const headActions = actions ?? (talk ? <TheirAgentActions mode={talkMode} onMode={(mode) => { setTalkMode(mode); if (mode) onTab("summary"); }} /> : undefined);

  return (
    <div className="sv-person" aria-label={`you and ${first}`}>
      <PersonHead person={person} handle={profile?.username ? `@${profile.username}` : null} linked={linked} actions={headActions} onClose={onClose}>
        <div className="sv-tabs" role="tablist" aria-label={`${first}: summary or chat`}>
          <button type="button" role="tab" data-sv-key="tab-summary" aria-current={!showChat} onClick={() => onTab("summary")}>summary</button>
          <button type="button" role="tab" data-sv-key="tab-chat" aria-current={showChat} onClick={() => onTab("chat")}>
            chat{!!chatCount && <span className="n">{chatCount}</span>}
          </button>
        </div>
      </PersonHead>

      {chatOpened && !chatOff && <div className="sv-chat" role="tabpanel" hidden={!showChat}>{chat}</div>}
      {showChat && chatOff && (
        // Not open yet: the same warm box, saying when it opens.
        <div className="sv-chat" role="tabpanel">
          <div className="sv-well"><div className="sv-wait">{chatOff}</div></div>
          {foot && <div className="sv-wellbar">{foot}</div>}
        </div>
      )}
      {!showChat && (
        <>
          <div className="sv-body sv-sum" role="tabpanel">
            {talk && !actions && <TheirAgent key={talk.opportunityId} negotiation={talk} name={talk.counterparty.name || person.name} mode={talkMode} onMode={setTalkMode} />}
            {summary}
          </div>
          {foot && <div className="sv-bar">{foot}</div>}
        </>
      )}
    </div>
  );
}

/** How a status reads, like the profile page, and which square it gets. */
/** Accepted, then waiting on you, then in progress, then closed. */
const STATUS_RANK: Record<string, number> = { live: 0, waiting: 1, talks: 2, paused: 3 };

/** "9 missed · 3 not a fit": what the folded closed rows hold. */
function closedLabel(labels: string[]): string {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${n} ${label}`).join(" · ");
}


/** 444, 1.2k, 3m: how the prototype counts members. */
const compact = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n).toLowerCase();

const shortDate = (iso?: string) => iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }).toLowerCase() : "";

type Introducer = NonNullable<RadarCardItem["introducer"]>;

/** Who introduced you two, as a line of text with their face; their note to both of you sits under it. */
export function IntroducedBy({ introducer, note = true }: { introducer: Introducer; note?: boolean }) {
  return (
    <div className="sv-intro">
      <div className="sv-alh">
        <UserAvatar id={introducer.userId} name={introducer.name} avatar={introducer.avatar} size={16} />
        <span><Link to={`/u/${introducer.userId}`} onClick={(e) => e.stopPropagation()}>{introducer.name.split(" ")[0]}</Link> introduced you</span>
      </div>
      {note && introducer.context && <p className="sv-inote">{introducer.context}</p>}
    </div>
  );
}

/**
 * "you can help", on a person's summary: their line from Home, the intent of
 * theirs someone you know fits best, opening into those contacts with
 * "introduce" and "skip". Renders nothing until it loads, when there is nothing, or when it
 * couldn't load: the summary works without it.
 */
function PersonHelp({ userId }: { userId: string }) {
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createIntroducerService(api), [api]);
  const [help, setHelp] = useState<{ id: string; rows: HelpRow[] } | null>(null);
  useEffect(() => {
    let active = true;
    service.helpFor(userId).then((rows) => { if (active) setHelp({ id: userId, rows }); }).catch(() => {});
    return () => { active = false; };
  }, [userId, service]);
  const rows = help && help.id === userId ? help.rows : null;
  const setRows = useCallback((next: SetStateAction<HelpRow[] | null>) => {
    setHelp((current) => {
      const before = current && current.id === userId ? current.rows : null;
      const value = typeof next === "function" ? next(before) : next;
      return value ? { id: userId, rows: value } : null;
    });
  }, [userId]);
  if (!rows?.length) return null;
  return (
    <>
      <h4 className="sv-h4">you can help</h4>
      <div className="sv-hp-person">
        <PeopleYouCanHelp rows={rows} setRows={setRows} service={service} status={null} forMember={userId} />
      </div>
    </>
  );
}

/**
 * The summary: bio, elsewhere, networks you share, what you can help them
 * with, then every opportunity
 * between you two as a row: status and date, headline, who introduced you.
 * Every row starts closed; opening one adds their note, why your agent found
 * them and the agents' turns. With the opportunity page switched on, an
 * expand icon opens the whole opportunity on its own page.
 */
export function PersonSummary({ userId, notOnIndex, focusId, openId, why, none, fresh, introducer, onAwaiting, help = true }: {
  userId?: string;
  /** Not on Index yet: their opportunities and socials show, a bio and networks don't. */
  notOnIndex?: boolean;
  /** The opportunity this pane is for: it gets `why`, and isn't folded away. */
  focusId?: string;
  /** An opportunity whose agent log starts unfolded, scrolled into view. */
  openId?: string;
  /** Why your agent surfaced them, for the focusId row (or on its own when there's no row). */
  why?: string;
  /** What "opportunities" says when there's nothing between you two yet. */
  none?: ReactNode;
  /** Skip the cached opportunities, e.g. right after pairing. */
  fresh?: boolean;
  /** Who introduced you two, shown on its own when there's no user to list opportunities for. */
  introducer?: Introducer;
  /** Told which opportunities with this person are waiting on you, once they load and whenever that changes. */
  onAwaiting?: (items: RadarCardItem[], userId: string) => void;
  /** Off where the page around it is already for introducing them. */
  help?: boolean;
}) {
  const profileId = notOnIndex ? undefined : userId;
  const viewerId = useAuthContext().user?.id;
  // Ghosts have no bio or networks of their own, but their socials still show.
  const profile = useProfile(userId);
  const networksApi = useNetworks();
  const opportunitiesApi = useOpportunities();
  const [nets, setNets] = useState<{ id: string; list: Array<{ id: string; title: string; key?: string | null; _count: { members: number } }> } | null>(null);
  const [opps, setOpps] = useState<{ id: string; list: RadarCardItem[] } | null>(null);
  /** The row clicked open, if any. */
  const [open, setOpen] = useState<string | null>(openId ?? null);
  // Asked for again (an "agent log" link on Home), it unfolds again.
  const [askedId, setAskedId] = useState(openId);
  if (openId !== askedId) {
    setAskedId(openId);
    if (openId) setOpen(openId);
  }
  // The asked-for log comes into view once its row is on screen.
  const scrolled = useRef<string | null>(null);
  const showAsked = useCallback((node: HTMLDivElement | null) => {
    if (!node || !openId || scrolled.current === openId) return;
    scrolled.current = openId;
    node.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [openId]);
  /** Closed rows folded or not, for whose pane; another person's starts from the default. */
  const [fold, setFold] = useState<{ id: string; open: boolean } | null>(null);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    // Rows come first from stored cards, blank where none is written yet; writing
    // those up takes seconds, so the effect below fills in the ones on screen.
    opportunitiesApi.getRadarView({ peerUserId: userId, statuses: PAIR_STATUSES, noCache: fresh, presentation: "skeleton" })
      .catch(() => opportunitiesApi.getRadarView({ peerUserId: userId, statuses: PAIR_STATUSES, noCache: fresh }))
      .then((res) => { if (active) setOpps({ id: userId, list: res.items }); })
      .catch(() => { if (active) setOpps({ id: userId, list: [] }); });
    return () => { active = false; };
  }, [userId, opportunitiesApi, fresh]);

  useEffect(() => {
    if (!profileId) return;
    let active = true;
    networksApi.getSharedNetworks(profileId).then((list) => { if (active) setNets({ id: profileId, list }); }).catch(() => { if (active) setNets({ id: profileId, list: [] }); });
    return () => { active = false; };
  }, [profileId, networksApi]);

  const shared = nets && nets.id === profileId ? nets.list : null;
  const list = opps && opps.id === userId ? opps.list : null;
  const socials = resolveSocials(profile?.socials ?? []);
  // Live rows first; missed and not-a-fit ones fold under one line, unless the
  // one this pane is for is among them. Sorting is stable, so each group keeps
  // the server's most-recently-changed-first order.
  const rows = (list ?? []).map((item) => ({ item, status: statusOf(item) }))
    .sort((a, b) => STATUS_RANK[a.status.cls] - STATUS_RANK[b.status.cls]);
  // The page around this pane puts accept and pass under the ones waiting on you.
  useEffect(() => {
    if (!list || !userId || !onAwaiting) return;
    onAwaiting(list.filter((item) => statusOf(item).cls === "waiting"), userId);
  }, [list, userId, onAwaiting]);
  const live = rows.filter((row) => row.status.cls !== "paused");
  const closed = rows.filter((row) => row.status.cls === "paused");
  const showClosed = fold && fold.id === userId ? fold.open : closed.some((row) => row.item.opportunityId === focusId);

  // Write up the blank rows on screen: live ones at once, closed ones only once
  // unfolded, so a pair with dozens of missed rows doesn't write them all. Each
  // group is asked for once per person; its cards replace their blanks.
  const blankLive = live.some((row) => row.item.presentationPending);
  const blankClosed = showClosed && closed.some((row) => row.item.presentationPending);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!userId) return;
    const groups = [blankLive && "live", blankClosed && "closed"].filter((g): g is "live" | "closed" => !!g && !asked.current.has(`${userId}:${g}`));
    for (const group of groups) {
      asked.current.add(`${userId}:${group}`);
      opportunitiesApi.getRadarView({ peerUserId: userId, statuses: group === "live" ? LIVE_STATUSES : CLOSED_STATUSES, noCache: fresh })
        .then((res) => {
          const byId = new Map(res.items.map((item) => [item.opportunityId, item]));
          setOpps((prev) => prev && prev.id === userId ? { id: userId, list: prev.list.map((item) => byId.get(item.opportunityId) ?? item) } : prev);
        })
        .catch(() => asked.current.delete(`${userId}:${group}`));
    }
  }, [userId, blankLive, blankClosed, opportunitiesApi, fresh]);

  const renderRow = ({ item, status }: { item: RadarCardItem; status: { label: string; cls: string } }) => {
    const isOpen = open === item.opportunityId;
    const headline = item.headline || item.mainText;
    const reason = item.opportunityId === focusId && why ? why : (item.personalizedSummary || (item.mainText !== headline ? item.mainText : ""));
    return (
      <div key={item.opportunityId} ref={item.opportunityId === openId ? showAsked : undefined} className={`sv-orow${OPPORTUNITY_PAGE ? " has-x" : ""}${isOpen ? " open" : ""}${status.cls === "paused" ? " closed" : ""}`}>
        {/* The whole head toggles; the button is what the keyboard reaches, and a link can't sit inside it. */}
        <div className="sv-orh" onClick={() => setOpen(isOpen ? null : item.opportunityId)}>
          <button type="button" className="sv-otog" aria-expanded={isOpen}>
            <span className="sv-ost">
              <span className={`sv-status ${status.cls}`}>{status.label}</span>
              <time dateTime={item.createdAt}>{shortDate(item.createdAt)}</time>
              <span className="sv-oc" aria-hidden>{isOpen ? "▾" : "›"}</span>
            </span>
            <span className="sv-oh">{headline || (item.presentationPending ? <Placeholder.Text lines={1} label="writing this up" style={{ width: "70%" }} /> : "an opportunity")}</span>
            <OpportunityExpiration item={item} />
          </button>
          {item.introducer && <IntroducedBy introducer={item.introducer} note={isOpen} />}
          {/* The whole opportunity on its own page (behind a switch); outside the toggle, so it doesn't open the row. */}
          {OPPORTUNITY_PAGE && <Link className="sv-oexp" to={`/o/${item.opportunityId}/page`} title="open the whole opportunity" aria-label="open the whole opportunity" onClick={(e) => e.stopPropagation()}>
            <Maximize2 size={13} strokeWidth={1.75} aria-hidden />
          </Link>}
        </div>
        {isOpen && (
          <div className="sv-olog">
            {reason && <p className="sv-owhy">{reason}</p>}
            <NegotiationConversation opportunityId={item.opportunityId} expanded onToggle={() => setOpen(null)} look="turns" />
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {profileId && (
        <>
          <h4 className="sv-h4">bio</h4>
          {profile ? (profile.intro ? <p>{profile.intro}</p> : <p className="sv-dimp">no bio yet.</p>) : <Placeholder.Text lines={2} label="loading bio" />}
        </>
      )}

      {profile?.location && (
        <>
          <h4 className="sv-h4">based in</h4>
          <p>{profile.location}</p>
        </>
      )}

      {socials.length > 0 && (
        <>
          <h4 className="sv-h4">elsewhere</h4>
          <div className="sv-socials">
            {socials.map((s) => (
              <a className="sv-soc" key={s.href} href={s.href} target="_blank" rel="noopener noreferrer" title={s.platform}>{SOCIAL_ICONS[s.platform]}<span>{s.handle}</span></a>
            ))}
          </div>
        </>
      )}

      {shared && shared.length > 0 && (
        <>
          <h4 className="sv-h4">networks</h4>
          <div className="sv-socials">
            {shared.map((n) => <Link key={n.id} className="sv-soc" to={networkPath(n)}>{n.title} · {compact(n._count.members)}</Link>)}
          </div>
        </>
      )}

      {help && profileId && viewerId && viewerId !== profileId && <PersonHelp key={profileId} userId={profileId} />}

      <h4 className="sv-h4">opportunities</h4>
      {!userId && introducer && <IntroducedBy introducer={introducer} />}
      {!userId ? (
        why ? <p>{why}</p> : <p className="sv-dimp">I&apos;m still writing this up.</p>
      ) : !list ? (
        <Placeholder.Rows count={2} avatar={false} label="loading opportunities" />
      ) : list.length === 0 ? (
        why ? <p>{why}</p> : none ?? <p className="sv-dimp">nothing between you two yet.</p>
      ) : (
        <div className="sv-olist">
          {live.map(renderRow)}
          {closed.length > 0 && (
            <button type="button" className="sv-ofold" aria-expanded={showClosed} onClick={() => userId && setFold({ id: userId, open: !showClosed })}>
              {closedLabel(closed.map((row) => row.status.label))} {showClosed ? "▾" : "›"}
            </button>
          )}
          {showClosed && closed.map(renderRow)}
        </div>
      )}
    </>
  );
}
