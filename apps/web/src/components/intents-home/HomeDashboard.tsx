import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import "@/styles/intents-home.css";
import "@/styles/plain.css";
import { PageView, ListHead } from "@/components/intents-home/SplitView";
import QuestionCard from "@/components/intents-home/QuestionCard";
import { useUndo } from "@/components/intents-home/undo";
import { RANK, countPeople, personKey, type Entry, type HomeIntent, type Stage } from "@/components/intents-home/stages";
import { useAgentWindow, type Decision } from "@/components/intents-home/agentWindowContext";
import { usePublishHomeSections } from "@/components/intents-home/homeSectionsContext";
import { focusedGroup, intentsToRefresh } from "@/components/intents-home/personal-questions";
import { usePersonalQuestions } from "@/components/intents-home/usePersonalQuestions";
import UserAvatar from "@/components/UserAvatar";
import { IntroducedLine } from "@/components/intents-home/IntroducedLine";
import { useAuthContext } from "@/contexts/AuthContext";
import { openReview, reviewAfterYes } from "@/services/onboarding";
import { useOptionalConversation } from "@/contexts/ConversationContext";
import { ago, gist, moveWords } from "@/components/intents-home/live-wire";
import type { NegotiationSummary } from "@/services/negotiations";
import { useIntentsData } from "@/contexts/IntentsDataContext";
import { Placeholder } from "@/components/ui/Placeholder";
import { useShowMore } from "@/components/ui/ShowMore";

/** How often to reread an intent right after an answer, and for how long. */
const ANSWER_POLL_MS = 3_000;
const ANSWER_REFRESH_MS = 60_000;
/** Faces in an intent's stack before "+N more". */
const GROUP_SHOWN = 8;
/** The newest agent moves shown under each intent. */
const WIRE_MOVES = 3;
/** How often the "4m" times on the wire move on. */
const WIRE_TICK_MS = 30_000;

/** An intent in full, as you'd read it: its summary, or else what was typed. */
const intentText = (intent: HomeIntent) => intent.summary?.trim() || intent.payload?.trim() || "untitled intent";

/** One agent move on Home's live wire: a conversation's newest turn. */
interface Move {
  person: Person;
  entry: Entry;
  negotiation: NegotiationSummary;
  turn: NonNullable<NegotiationSummary["lastTurn"]>;
}

interface Person {
  key: string;
  userId?: string;
  name: string;
  avatar?: string | null;
  notOnIndex: boolean;
  /** Every intent this person shows up in, best stage first. */
  entries: Entry[];
}

/** The line after the greeting; one is picked per page load. */
const HOME_STATUS_LINES = [
  "good things are taking shape.",
  "the world is rearranging around your intentions.",
  "an opportunity is taking shape.",
  "your next coincidence is in the making.",
  "possibilities are finding their way to you.",
  "your intentions are finding their counterparts.",
];
const HOME_STATUS_LINE = HOME_STATUS_LINES[Math.floor(Math.random() * HOME_STATUS_LINES.length)];

/**
 * Home: come in, answer your agents, see who they found, leave.
 * A plain page on purpose: text, links and native controls.
 */
export default function HomeDashboard() {
  return <HomeDashboardBody data={useIntentsData()} />;
}

export type HomeDashboardData = Pick<ReturnType<typeof useIntentsData>,
  "intents" | "intentsLoaded" | "radar" | "radarFailed" | "entriesByIntent" | "opportunityActionLoading" | "handleOpportunityAction" | "loadRadar">;

/** The same body for personal Home and a network's scoped Home. */
export function HomeDashboardBody({ data, embedded = false, questionIntentIds }: {
  data: HomeDashboardData;
  embedded?: boolean;
  questionIntentIds?: string[];
}) {
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const { intents, intentsLoaded, radar, radarFailed, entriesByIntent, opportunityActionLoading, handleOpportunityAction, loadRadar } = data;
  // The agent has its own window on the desktop (see AppFrame); Home only opens it.
  const { setOpen: toggleAgent, log: openLog, setLog, decisions, decide } = useAgentWindow();
  const later = useUndo();
  // A page in the middle; your agent, or whoever you open, docks on the right (see AppFrame).
  const split = (page: ReactNode) => embedded ? <>{page}</> : (
    <PageView
      title={<>{user?.name ? `hi ${user.name.split(" ")[0].toLowerCase()}.` : "hi."} {HOME_STATUS_LINE}</>}
      actions={<button type="button" className="sv-btn go sm" onClick={() => navigate("/i/new")}>+ new intent</button>}
    >
      {page}
    </PageView>
  );

  const { questions: personalQuestions, all: allQuestions, loaded: personalQuestionsLoaded, answer } = usePersonalQuestions();
  const questions = questionIntentIds === undefined ? personalQuestions : personalQuestions.filter((question) =>
    question.intentIds.some((id) => questionIntentIds.includes(id)));
  const questionsLoaded = personalQuestionsLoaded && (!embedded || intentsLoaded);
  // A /q/<id> link lands here as ?q=<id>: that question's card is selected until answered.
  const [linkParams, setLinkParams] = useSearchParams();
  const linkedQuestion = linkParams.get("q");
  const linkedGroup = focusedGroup(questions, linkedQuestion);
  const staleLink = Boolean(linkedQuestion && questionsLoaded && !linkedGroup);
  useEffect(() => {
    if (linkedGroup) document.getElementById(`q-card-${linkedGroup}`)?.scrollIntoView({ block: "center" });
  }, [linkedGroup]);

  // After an answer my agent goes back to work on that intent, so "in progress"
  // shows as loading until its people change (or a while passes), rereading
  // the intent every few seconds instead of waiting for the slow poll.
  const stagesOf = useCallback(
    (intentId: string) => (entriesByIntent[intentId] ?? []).map((e) => `${e.item.opportunityId}:${e.stage}`).sort().join(","),
    [entriesByIntent],
  );
  const [refreshing, setRefreshing] = useState<Record<string, string>>({});
  const refreshingIds = Object.keys(refreshing).filter((id) => refreshing[id] === stagesOf(id));
  const refreshKey = refreshingIds.join(",");
  useEffect(() => {
    if (!refreshKey) return;
    const ids = refreshKey.split(",");
    const poll = setInterval(() => { for (const id of ids) void loadRadar(id, "skeleton"); }, ANSWER_POLL_MS);
    const stop = setTimeout(() => setRefreshing({}), ANSWER_REFRESH_MS);
    return () => { clearInterval(poll); clearTimeout(stop); };
  }, [refreshKey, loadRadar]);
  const answerAndRefresh = async (intentId: string, questionId: string, text: string) => {
    // One answer reaches every intent in the question's group; each goes back to work.
    const touched = intentsToRefresh(allQuestions, questionId, intentId);
    await answer(intentId, questionId, text);
    if (linkedQuestion) setLinkParams((prev) => { const next = new URLSearchParams(prev); next.delete("q"); return next; }, { replace: true });
    setRefreshing((prev) => ({ ...prev, ...Object.fromEntries(touched.map((id) => [id, stagesOf(id)])) }));
    for (const id of touched) void loadRadar(id, "skeleton");
  };

  // One line per person, across intents; their best stage decides where they sit.
  const byStage = useMemo(() => {
    const groups = new Map<string, Entry[]>();
    for (const entries of Object.values(entriesByIntent)) {
      for (const entry of entries) {
        const key = personKey(entry.item);
        groups.set(key, [...(groups.get(key) ?? []), entry]);
      }
    }
    const out: Record<Stage, Person[]> = { awaiting: [], talks: [], chat: [], closed: [] };
    for (const [key, entries] of groups) {
      const sorted = [...entries].sort((a, b) => RANK[a.stage] - RANK[b.stage]);
      const item = sorted[0].item;
      out[sorted[0].stage].push({
        key,
        userId: item.userId || item.peer?.userId,
        name: item.name || item.peer?.name || "unknown",
        avatar: item.avatar ?? item.peer?.avatar,
        notOnIndex: item.peer?.emailVerified === false,
        entries: sorted,
      });
    }
    return out;
  }, [entriesByIntent]);

  const awaiting = byStage.awaiting;

  // People you accepted stay in their spot until the page reloads, so the chat is one click
  // away. People you pass on leave the list at once (undo brings them back). The decision
  // itself lives with the window on the right (it can be made there too).
  const [pinned, setPinned] = useState<Map<string, { person: Person; at: number } | null>>(() => new Map());
  const waitingRows = useMemo(() => {
    const rows: Array<{ person: Person; decision: Decision | null }> = awaiting
      .filter((person) => decisions[person.key] !== "rejected" && !(decisions[person.key] && pinned.get(person.key)))
      .map((person) => ({ person, decision: null }));
    [...pinned.entries()]
      .flatMap(([key, pin]) => (pin && decisions[key] === "accepted" ? [{ ...pin, decision: decisions[key] }] : []))
      .sort((a, b) => a.at - b.at)
      .forEach(({ person, at, decision }) => rows.splice(Math.min(at, rows.length), 0, { person, decision }));
    return rows;
  }, [awaiting, pinned, decisions]);
  // A new decision pins the person at the row they are on right now. Someone
  // no longer in the list (decided before this page opened) gets no line.
  const unpinned = Object.keys(decisions).filter((key) => !pinned.has(key));
  if (unpinned.length) {
    const next = new Map(pinned);
    for (const key of unpinned) {
      const at = waitingRows.findIndex((row) => row.person.key === key);
      next.set(key, at < 0 ? null : { person: waitingRows[at].person, at });
    }
    setPinned(next);
  }
  // Counted the same way as the sidebar, so the two never disagree.
  const { waiting: waitingCount } = countPeople(entriesByIntent, decisions);

  // The chat with someone you accepted opens beside Home, where their match was.
  const openChat = (person: Person) => {
    const lead = person.entries[0];
    setLog({
      opportunityId: lead.item.opportunityId,
      intentId: lead.intentId,
      personKey: person.key,
      name: person.name,
      userId: person.userId,
      avatar: person.avatar,
      notOnIndex: person.notOnIndex,
      entries: person.entries,
      view: "chat",
    });
  };

  const act = (person: Person, action: Decision) => {
    decide(person.key, action);
    // Someone introduced, not set up yet: the review comes first, once the accept is in.
    const review = action === "accepted" && person.userId && !person.notOnIndex
      ? reviewAfterYes(user, { id: person.userId, name: person.name }, person.entries.find((e) => e.item.introducer)?.item.introducer?.name)
      : null;
    // Accepting opens the chat at once; the accept itself finishes behind it.
    const chatting = !review && action === "accepted" && !!person.userId && !person.notOnIndex;
    if (chatting) openChat(person);
    // A decision applies to every intent where they are waiting on you.
    const pending = person.entries.filter((e) => e.stage === "awaiting" && !opportunityActionLoading[e.item.opportunityId]);
    const send = () => void Promise.all(pending.map((entry) => handleOpportunityAction(entry.item.opportunityId, action, person.userId, {
      notOnIndex: person.notOnIndex,
      scope: entry.intentId.startsWith("opportunity:") ? undefined : { intentId: entry.intentId },
    }).then((ok) => { void loadRadar(entry.intentId); return ok; }))).then((results) => {
      // It didn't go through: the error is already shown, so give the card back.
      if (results.includes(false)) { decide(person.key, null); if (chatting) setLog(null); return; }
      if (review) openReview(navigate, review);
    });
    if (action === "accepted") { send(); return; }
    // Passing on the one that's open moves on to the next person waiting.
    const wasOpen = !!openLog && person.entries.some((e) => e.item.opportunityId === openLog.opportunityId);
    if (wasOpen) {
      const rest = waitingRows.filter((row) => !row.decision && row.person.key !== person.key).map((row) => row.person);
      const at = waitingRows.findIndex((row) => row.person.key === person.key);
      const next = rest.find((p) => waitingRows.findIndex((row) => row.person.key === p.key) > at) ?? rest[0];
      if (next) openMatch(next); else setLog(null);
    }
    later(`passed on ${person.name.split(" ")[0]}`, send, () => decide(person.key, null));
  };

  const loadingPeople = !intentsLoaded || intents.some((intent) => !radar[intent.id] && !radarFailed[intent.id]);
  // Everyone your agent is still talking with, wherever else they sit: someone
  // waiting on you for one intent can be mid-conversation for another.
  const talking = useMemo(
    () => [...byStage.talks, ...byStage.awaiting, ...byStage.chat, ...byStage.closed]
      .filter((person) => person.entries.some((e) => e.stage === "talks")),
    [byStage],
  );
  // At most 3 question cards before "show all ›"; one opened from a /q/ link stays in view past them.
  const questionList = useShowMore(questions, (question) => question.groupId === linkedGroup, 3);
  const waitingList = useShowMore(waitingRows);
  // The agents' newest moves come with the negotiations list (kept fresh by the conversation socket).
  const negotiations = useOptionalConversation()?.negotiations;
  const negotiationByOpportunity = useMemo(
    () => new Map((negotiations ?? []).map((negotiation) => [negotiation.opportunityId, negotiation])),
    [negotiations],
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), WIRE_TICK_MS);
    return () => clearInterval(tick);
  }, []);
  // "In progress" by intent: a person talked with for two intents shows under both.
  const talkingGroups = useMemo(() => {
    const refreshingSet = new Set(refreshKey ? refreshKey.split(",") : []);
    const groups = new Map<string, { id: string; intent?: HomeIntent; label: string; people: { person: Person; entry: Entry }[]; refreshing: boolean; moves: Move[] }>();
    const groupFor = (intentId: string) => {
      let group = groups.get(intentId);
      if (!group) {
        const intent = intents.find((i) => i.id === intentId);
        group = { id: intentId, intent, label: intent ? intentText(intent) : "found outside your intents", people: [], refreshing: refreshingSet.has(intentId), moves: [] };
        groups.set(intentId, group);
      }
      return group;
    };
    for (const person of talking) {
      const talks = person.entries.filter((e) => e.stage === "talks");
      for (const intentId of new Set(talks.map((e) => e.intentId))) {
        const group = groupFor(intentId);
        group.people.push({ person, entry: talks.find((e) => e.intentId === intentId)! });
        // Each conversation's newest turn is one move on this intent's wire.
        for (const entry of talks) {
          if (entry.intentId !== intentId) continue;
          const negotiation = negotiationByOpportunity.get(entry.item.opportunityId);
          if (negotiation?.lastTurn) group.moves.push({ person, entry, negotiation, turn: negotiation.lastTurn });
        }
      }
    }
    for (const group of groups.values()) {
      group.moves = group.moves
        .sort((a, b) => Date.parse(b.turn.createdAt) - Date.parse(a.turn.createdAt))
        .slice(0, WIRE_MOVES);
    }
    for (const id of refreshingSet) groupFor(id);
    // Your intents in their usual order; anything found outside them last.
    const order = (id: string) => { const at = intents.findIndex((i) => i.id === id); return at < 0 ? intents.length : at; };
    return [...groups.values()].sort((a, b) => order(a.id) - order(b.id));
  }, [talking, intents, refreshKey, negotiationByOpportunity]);
  // One per pair and intent: someone talked with for two intents is two conversations.
  const conversations = talking.reduce((sum, person) => sum + person.entries.filter((e) => e.stage === "talks").length, 0);
  // In progress starts folded to one line; it opens into the live wire.
  const [wireOpen, setWireOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const toggleGroup = (id: string) => setOpenGroups((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  usePublishHomeSections(embedded ? [] : [
        { id: "questions", label: "questions", count: questionsLoaded ? questions.length : undefined },
        { id: "waiting", label: "waiting on you", count: loadingPeople ? undefined : waitingCount },
        ...(talking.length || refreshingIds.length ? [{ id: "progress", label: "in progress", count: talking.length, loading: refreshingIds.length > 0 }] : []),
  ]);

  // A card opens its match beside Home; links and buttons inside it keep their own jobs.
  // Opens their pane on one conversation when given it, else on their lead one.
  const openMatch = (person: Person, entry: Entry = person.entries[0]) => {
    const lead = entry;
    setLog({
      opportunityId: lead.item.opportunityId,
      intentId: lead.intentId,
      personKey: person.key,
      name: person.name,
      userId: person.userId,
      avatar: person.avatar,
      notOnIndex: person.notOnIndex,
      entries: person.entries,
    });
  };
  const cardProps = (person: Person, className: string) => {
    const on = !!openLog && person.entries.some((e) => e.item.opportunityId === openLog.opportunityId);
    return {
      className: `${className}${on ? " on" : ""}`,
      "data-sv-item": person.key,
      onClick: (event: React.MouseEvent) => {
        if ((event.target as HTMLElement).closest("a, button, input")) return;
        if (on) setLog(null); else openMatch(person);
      },
    };
  };

  if (!embedded && intentsLoaded && intents.length === 0 && questionsLoaded && questions.length === 0 && radar["opportunity:inbox"]?.length === 0) {
    return split(
      <div className="sv-empty">
        <p className="sv-p"><b>welcome to index.</b></p>
        <p className="sv-p" style={{ margin: "6px 0 12px" }}>tell your agent who you want to meet. it goes looking, talks to other agents, and brings you the people worth meeting.</p>
        <div className="sv-actions">
          <button type="button" className="sv-btn go" onClick={() => toggleAgent(true)}>talk to your agent</button>
          <button type="button" className="sv-btn" onClick={() => navigate("/i/new")}>+ start an intent</button>
        </div>
      </div>,
    );
  }


  return split(
    <>
      <ListHead id="questions" fold={questionList.fold}>agents are asking you · {questionsLoaded ? questions.length : "…"}</ListHead>
      {staleLink && <div className="sv-empty">that question was already answered.</div>}
      {!questionsLoaded ? (
        <div className="sv-empty"><Placeholder.Rows count={2} avatar={false} label="loading questions" /></div>
      ) : questions.length === 0 ? (
        <div className="sv-empty">no questions right now.</div>
      ) : (
        <>
          {questionList.shown.map((question) => (
            <QuestionCard
              key={question.groupId}
              question={question}
              selected={question.groupId === linkedGroup}
              onAnswer={answerAndRefresh}
            />
          ))}
        </>
      )}

      <ListHead id="waiting" fold={waitingList.fold}>agents agreed. your call · {loadingPeople ? "…" : waitingCount}</ListHead>
      {loadingPeople && !waitingRows.length ? (
        <div className="sv-empty"><Placeholder.Rows count={3} label="loading people" /></div>
      ) : waitingRows.length === 0 ? (
        <div className="sv-empty">nobody yet. your agents are still looking.</div>
      ) : (
        <>
          {waitingList.shown.map(({ person, decision }) => {
            const lead = person.entries[0];
            const blurb = lead.item.headline || lead.item.mainText || "";
            const busy = person.entries.some((e) => opportunityActionLoading[e.item.opportunityId]);
            // Once you decide, the card stays as it was; only its buttons change.
            const canChat = decision === "accepted" && !!person.userId && !person.notOnIndex;
            return (
              <div key={person.key} {...cardProps(person, lead.item.introducer ? "sv-card intro" : "sv-card")}>
                {lead.item.introducer && <IntroducedLine introducer={lead.item.introducer} />}
                <UserAvatar id={person.userId ?? person.key} name={person.name} avatar={person.avatar} size={36} />
                <div className="sv-card-body">
                  <div className="sv-mrow">
                    <b>{person.name}</b>
                    {person.notOnIndex && <span className="sv-via"> · not on index</span>}
                    {canChat && <button type="button" className="sv-open" onClick={() => openChat(person)}>open chat ›</button>}
                  </div>
                  {blurb && <div className="sv-blurb">{blurb}</div>}
                  {!decision ? (
                    <div className="sv-actions">
                      <button type="button" className="sv-btn go" data-sv-key="accept" disabled={busy} onClick={() => act(person, "accepted")}>accept</button>
                      <button type="button" className="sv-btn" data-sv-key="pass" disabled={busy} onClick={() => act(person, "rejected")}>pass</button>
                    </div>
                  ) : decision === "accepted" && person.notOnIndex && (
                    <div className="sv-actions">
                      <button type="button" className="sv-btn" onClick={() => navigate(lead.intentId.startsWith("opportunity:") ? `/u/${person.userId}` : `/i/${lead.intentId}`)}>send invite</button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </>
      )}

      {(talking.length > 0 || refreshingIds.length > 0) && (
        <>
          <ListHead id="progress">
            <span className="sv-live"><span className="live-sq" aria-hidden />live · your agent is in {refreshingIds.length > 0 ? "…" : conversations} {conversations === 1 ? "conversation" : "conversations"}</span>
          </ListHead>
          {/* Folded, it's one line: the faces and how many. The whole line opens the wire; "see all ›" stays the keyboard's way in. */}
          <div
            className="sv-strip sv-strip-go"
            onClick={(event) => {
              if ((event.target as HTMLElement).closest("a, button")) return;
              setWireOpen((open) => !open);
            }}
          >
            <span className="sv-stack">
              {talking.slice(0, 5).map((person) => (
                <UserAvatar key={person.key} id={person.userId ?? person.key} name={person.name} avatar={person.avatar} size={22} />
              ))}
            </span>
            <span className="sv-strip-t">
              {refreshingIds.length > 0
                ? <>your agent is talking with <Placeholder.Count label="updating" /> people</>
                : <>your agent is talking with {talking.length} {talking.length === 1 ? "person" : "people"}</>}
            </span>
            <button type="button" className="sv-open" aria-expanded={wireOpen} onClick={() => setWireOpen((open) => !open)}>
              {wireOpen ? "show fewer" : "see all ›"}
            </button>
          </div>
          {/* Open, one channel per intent: what you asked for, in full; your agents' newest moves; who they're talking with. */}
          {wireOpen && talkingGroups.map((group) => {
            const open = openGroups.has(group.id);
            const faces = group.people.slice(0, GROUP_SHOWN);
            const more = group.people.length - faces.length;
            return (
              <div key={group.id} className="sv-ig">
                <div className="sv-ig-h">
                  {group.intent
                    ? <Link className="sv-ig-t" to={`/i/${group.intent.id}`}>{group.label}</Link>
                    : <span className="sv-ig-t">{group.label}</span>}
                  <span className="sv-ig-n">
                    {group.refreshing ? <Placeholder.Count label="updating" /> : `${group.people.length} talking`}
                  </span>
                </div>
                {group.moves.length > 0 && (
                  <div className="sv-wire" aria-label="newest agent moves">
                    {group.moves.map(({ person, entry, negotiation, turn }) => {
                      const own = turn.seatUserId === user?.id;
                      const words = moveWords(turn.action, own);
                      const first = (negotiation.counterparty.name || person.name).split(" ")[0];
                      return (
                        <button
                          // A new turn is a new key, so it slides in.
                          key={`${negotiation.id}:${turn.createdAt}`}
                          type="button"
                          className="sv-ev"
                          onClick={() => openMatch(person, entry)}
                        >
                          <time className="sv-ev-t" dateTime={turn.createdAt}>{ago(turn.createdAt, now)}</time>
                          <span className="sv-ev-x">{words.before}<b>{first}</b>{words.after}: {gist(turn.message)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {group.people.length > 0 && (
                  <div className="sv-ig-f">
                    <span className="sv-stack">
                      {faces.map(({ person, entry }) => (
                        <button key={person.key} type="button" className="sv-stack-b" title={person.name} aria-label={person.name} onClick={() => openMatch(person, entry)}>
                          <UserAvatar id={person.userId ?? person.key} name={person.name} avatar={person.avatar} size={22} />
                        </button>
                      ))}
                    </span>
                    {more > 0 && <span className="sv-ig-more">+{more} more</span>}
                    <button type="button" className="sv-open" aria-expanded={open} onClick={() => toggleGroup(group.id)}>
                      {open ? "show fewer" : "see everyone ›"}
                    </button>
                  </div>
                )}
                {open && (
                  <div className="sv-faces">
                    {group.people.map(({ person, entry }) => {
                      const on = openLog?.opportunityId === entry.item.opportunityId;
                      return (
                        <button
                          key={person.key}
                          type="button"
                          className={`sv-face${on ? " on" : ""}`}
                          data-sv-item={person.key}
                          onClick={() => (on ? setLog(null) : openMatch(person, entry))}
                        >
                          <UserAvatar id={person.userId ?? person.key} name={person.name} avatar={person.avatar} size={20} />
                          <span>{person.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </>,
  );
}

