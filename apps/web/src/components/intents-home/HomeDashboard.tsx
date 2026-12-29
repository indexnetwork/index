import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

import "@/styles/intents-home.css";
import "@/styles/plain.css";
import { PageView, ListHead } from "@/components/intents-home/SplitView";
import QuestionCard from "@/components/intents-home/QuestionCard";
import { HomeAgentNote } from "@/components/intents-home/ConnectAgent";
import PeopleYouCanHelp from "@/components/intents-home/PeopleYouCanHelp";
import { useHelpRows } from "@/components/intents-home/useHelpRows";
import { useUndo } from "@/components/intents-home/undo";
import { RANK, countPeople, personKey, type Entry, type HomeIntent, type Stage } from "@/components/intents-home/stages";
import { useAgentWindow, type Decision } from "@/components/intents-home/agentWindowContext";
import { usePublishHomeSections } from "@/components/intents-home/homeSectionsContext";
import { focusedGroup, intentsToRefresh } from "@/components/intents-home/personal-questions";
import { usePersonalQuestions } from "@/components/intents-home/usePersonalQuestions";
import UserAvatar from "@/components/UserAvatar";
import { IntroducedLine } from "@/components/intents-home/IntroducedLine";
import { IntroEmailed } from "@/components/intents-home/IntroEmailed";
import TheirAgent from "@/components/intents-home/TheirAgent";
import { useAuthContext } from "@/contexts/AuthContext";
import { openReview, reviewAfterYes } from "@/services/onboarding";
import { useOptionalConversation } from "@/contexts/ConversationContext";
import { ago, gist, moveWords } from "@/components/intents-home/live-wire";
import type { NegotiationSummary } from "@/services/negotiations";
import { useIntentsData } from "@/contexts/IntentsDataContext";
import { Placeholder } from "@/components/ui/Placeholder";
import { useShowMore } from "@/components/ui/ShowMore";
import { useCompact } from "@/hooks/useCompact";

/** How often to reread an intent right after an answer, and for how long. */
const ANSWER_POLL_MS = 3_000;
const ANSWER_REFRESH_MS = 60_000;
/** How often the "4m" times on in progress rows move on. */
const WIRE_TICK_MS = 30_000;

/** An intent in full, as you'd read it: its summary, or else what was typed. */
const intentText = (intent: HomeIntent) => intent.summary?.trim() || intent.payload?.trim() || "untitled intent";

/** Someone's newest agent move: the latest turn across their conversations. */
interface Move {
  entry: Entry;
  negotiation: NegotiationSummary;
  turn: NonNullable<NegotiationSummary["lastTurn"]>;
}
/** How long Home keeps "in progress" open and loading for intents that were just created. */
const LOOKING_MS = 10 * 60_000;

/** Intents created a moment ago (onboarding hands them over); the agent is out looking for them. */
type Looking = Array<{ id: string; text: string }>;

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
export function HomeDashboardBody({ data, embedded = false, questionScope }: {
  data: HomeDashboardData;
  embedded?: boolean;
  /** A network's Home: only questions about its opportunities, or about your intents in it. */
  questionScope?: { intentIds: string[]; opportunityIds: string[] };
}) {
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const { intents, intentsLoaded, radar, radarFailed, entriesByIntent, opportunityActionLoading, handleOpportunityAction, loadRadar } = data;
  // The agent has its own window on the desktop (see AppFrame); Home only opens it.
  const { setOpen: toggleAgent, log: openLog, setLog, decisions, decide } = useAgentWindow();
  const later = useUndo();
  // A phone has no dock beside the page, so the way to the agent sits in the head.
  const compact = useCompact();
  // A page in the middle; your agent, or whoever you open, docks on the right (see AppFrame).
  const split = (page: ReactNode) => embedded ? <>{page}</> : (
    <PageView
      title={<>{user?.name ? `hi ${user.name.split(" ")[0].toLowerCase()}.` : "hi."} {HOME_STATUS_LINE}</>}
      actions={
        <span className="sv-actions">
          {compact && <button type="button" className="sv-btn sm" onClick={() => toggleAgent(true)}>talk to your agent</button>}
          <button type="button" className="sv-btn go sm" onClick={() => navigate("/i/new")}>+ new intent</button>
        </span>
      }
    >
      <HomeAgentNote />
      {page}
    </PageView>
  );

  const { questions: personalQuestions, all: allQuestions, loaded: personalQuestionsLoaded, answer } = usePersonalQuestions();
  // A question about a match belongs where that match was found; one about your intent, wherever the intent is.
  const questions = questionScope === undefined ? personalQuestions : personalQuestions.filter((question) =>
    question.matches?.length
      ? question.matches.some((match) => questionScope.opportunityIds.includes(match.opportunityId))
      : question.intentIds.some((id) => questionScope.intentIds.includes(id)));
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

  // Not on Index and nobody introducing them: "invite" is the yes, and it opens the invite.
  const invites = (person: Person) => person.notOnIndex && !person.entries[0].item.introducer;
  const act = (person: Person, action: Decision) => {
    decide(person.key, action);
    // Someone introduced, not set up yet: the review comes first, once the accept is in.
    const review = action === "accepted" && person.userId && !person.notOnIndex
      ? reviewAfterYes(user, { id: person.userId, name: person.name }, person.entries.find((e) => e.item.introducer)?.item.introducer?.name)
      : null;
    // Accepting opens the chat at once (for someone not on Index, the invite); the accept itself finishes behind it.
    const chatting = !review && action === "accepted" && ((!!person.userId && !person.notOnIndex) || invites(person));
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
    later(`${invites(person) ? "skipped" : "passed on"} ${person.name.split(" ")[0]}`, send, () => decide(person.key, null));
  };

  // Straight from creating intents: "in progress" is open from the start and loading, so the
  // people the agent starts talking with land there as they come. Those intents are reread
  // every few seconds, until someone is ready for each or a while passes.
  const handedOver = (useLocation().state as { looking?: Looking } | null)?.looking;
  const [looking, setLooking] = useState<Looking>(() => (Array.isArray(handedOver) ? handedOver : []));
  // An intent is still being looked into while nobody on it has got past the agents' talks.
  const stillLooking = looking.filter((intent) => (entriesByIntent[intent.id] ?? []).every((entry) => entry.stage === "talks"));
  const lookingKey = stillLooking.map((intent) => intent.id).join(",");
  useEffect(() => {
    if (!lookingKey) return;
    const ids = lookingKey.split(",");
    const poll = setInterval(() => { for (const id of ids) void loadRadar(id, "skeleton"); }, ANSWER_POLL_MS);
    return () => clearInterval(poll);
  }, [lookingKey, loadRadar]);
  useEffect(() => {
    if (!looking.length) return;
    // The handover is spent once shown: a reload opens the ordinary Home.
    navigate(".", { replace: true, state: null });
    const stop = setTimeout(() => setLooking([]), LOOKING_MS);
    return () => clearTimeout(stop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The agent is at work on something this page is watching: an answer just given, or new intents.
  const working = refreshingIds.length > 0 || stillLooking.length > 0;
  const loadingPeople = !intentsLoaded || intents.some((intent) => !radar[intent.id] && !radarFailed[intent.id]);
  // Everyone your agent is still talking with, wherever else they sit: someone
  // waiting on you for one intent can be mid-conversation for another.
  const talking = useMemo(
    () => [...byStage.talks, ...byStage.awaiting, ...byStage.chat, ...byStage.closed]
      .filter((person) => person.entries.some((e) => e.stage === "talks")),
    [byStage],
  );
  // Fresh intents with nobody in talks yet: "in progress" says the agent is out looking.
  const lookingOnly = stillLooking.length > 0 && talking.length === 0;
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
  // Each person's newest agent move, across every conversation with them.
  const lastMove = useMemo(() => {
    const out = new Map<string, Move>();
    for (const person of talking) {
      for (const entry of person.entries) {
        if (entry.stage !== "talks") continue;
        const negotiation = negotiationByOpportunity.get(entry.item.opportunityId);
        const turn = negotiation?.lastTurn;
        if (!negotiation || !turn) continue;
        const best = out.get(person.key);
        if (!best || Date.parse(turn.createdAt) > Date.parse(best.turn.createdAt)) out.set(person.key, { entry, negotiation, turn });
      }
    }
    return out;
  }, [talking, negotiationByOpportunity]);
  // Newest move first; people with no move yet keep their order, last.
  const talkingRows = useMemo(() => {
    const at = (person: Person) => { const move = lastMove.get(person.key); return move ? Date.parse(move.turn.createdAt) : 0; };
    return [...talking].sort((a, b) => at(b) - at(a));
  }, [talking, lastMove]);
  // In progress starts folded to one line; it opens into one row per person.
  const [wireOpen, setWireOpen] = useState(false);
  // The paused talk whose "talk to their agent" is open, by opportunity.
  const [talkTo, setTalkTo] = useState<string | null>(null);
  // People whose intents you could help with; personal Home only.
  const help = useHelpRows(!embedded);
  usePublishHomeSections(embedded ? [] : [
        { id: "questions", label: "questions", count: questionsLoaded ? questions.length : undefined },
        { id: "waiting", label: "waiting on you", count: loadingPeople ? undefined : waitingCount },
        ...(help.rows?.length ? [{ id: "help", label: "you can help", count: help.rows.length }] : []),
        ...(talking.length || working ? [{ id: "progress", label: "in progress", count: talking.length, loading: working }] : []),
  ]);

  // A card opens its match beside Home; links and buttons inside it keep their own jobs.
  // Opens their pane on one conversation when given it, else on their lead one.
  // "log" opens it with that conversation's agent log already unfolded.
  const openMatch = (person: Person, entry: Entry = person.entries[0], view?: "log") => {
    const lead = entry;
    setLog({
      ...(view ? { view } : {}),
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
        if ((event.target as HTMLElement).closest("a, button, input, textarea, .sv-ta")) return;
        if (on) setLog(null); else openMatch(person);
      },
    };
  };

  if (!embedded && intentsLoaded && intents.length === 0 && questionsLoaded && questions.length === 0 && radar["opportunity:inbox"]?.length === 0 && !stillLooking.length && !help.rows?.length) {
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
        <div className="sv-empty">nothing to answer yet. your agent asks here when it needs a call from you.</div>
      ) : (
        <>
          {questionList.shown.map((question) => (
            <QuestionCard
              key={question.groupId}
              question={question}
              entriesByIntent={entriesByIntent}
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
                {/* Name and reason on the left, the decision beside them (below, on a phone). */}
                <div className="sv-card-body sv-side">
                  <div className="sv-side-main">
                    <div className="sv-mrow">
                      <b>{person.name}</b>
                      {person.notOnIndex && <span className="sv-via"> · not on index</span>}
                      {canChat && <button type="button" className="sv-open" onClick={() => openChat(person)}>open chat ›</button>}
                      {decision === "accepted" && invites(person) && <button type="button" className="sv-open" onClick={() => openChat(person)}>invite ›</button>}
                    </div>
                    {blurb && <div className="sv-blurb">{blurb}</div>}
                    {decision === "accepted" && person.notOnIndex && lead.item.introducer && <IntroEmailed name={person.name} />}
                  </div>
                  {!decision && (
                    <div className="sv-actions">
                      <button type="button" className="sv-btn go" data-sv-key="accept" disabled={busy} onClick={() => act(person, "accepted")}>{invites(person) ? "invite" : "accept"}</button>
                      <button type="button" className="sv-btn" data-sv-key="pass" disabled={busy} onClick={() => act(person, "rejected")}>{invites(person) ? "skip" : "pass"}</button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </>
      )}

      {!embedded && <PeopleYouCanHelp {...help} senderName={user?.name} />}

      {(talking.length > 0 || working) && (
        <>
          <ListHead id="progress">
            in progress
          </ListHead>
          {/* Folded, it's one line: the faces and how many. The whole line opens the rows; "see all ›" stays the keyboard's way in. */}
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
              {lookingOnly
                // New intents, nobody in talks yet: say so on the line where they will be counted.
                ? <>your agent is out looking for the right people. the ones it starts talking with show up here.</>
                : refreshingIds.length > 0
                ? <>your agent is talking with <Placeholder.Count label="updating" /> people</>
                : <>your agent is talking with {talking.length} {talking.length === 1 ? "person" : "people"}</>}
            </span>
            {!lookingOnly && (
              <button type="button" className="sv-open" aria-expanded={wireOpen} onClick={() => setWireOpen((open) => !open)}>
                {wireOpen ? "show fewer" : "see all ›"}
              </button>
            )}
          </div>
          {/* Open, one row per person: what the agents said last, in one whole sentence, and the way into its log. */}
          {wireOpen && talkingRows.map((person) => {
            const move = lastMove.get(person.key);
            const entry = move?.entry ?? person.entries.find((e) => e.stage === "talks") ?? person.entries[0];
            const intent = intents.find((i) => i.id === entry.intentId);
            const logOn = openLog?.view === "log" && openLog.opportunityId === entry.item.opportunityId;
            // A pass leaves the talk paused, not over: you can still reach their agent.
            const paused = move?.turn.action === "decline" && move.negotiation.outcome === null;
            const talkOn = !!move && talkTo === move.negotiation.opportunityId;
            const theirFirst = (move?.negotiation.counterparty.name || person.name).split(" ")[0];
            let line: ReactNode;
            if (move) {
              const words = moveWords(move.turn.action, move.turn.seatUserId === user?.id);
              const first = (move.negotiation.counterparty.name || person.name).split(" ")[0];
              line = <>{words.before}{first}{words.after}: {gist(move.turn.message)}</>;
            } else {
              line = intent ? `for ${intentText(intent)}` : entry.item.headline || entry.item.mainText || "";
            }
            return (
              <div key={person.key} {...cardProps(person, "sv-row")}>
                <UserAvatar id={person.userId ?? person.key} name={person.name} avatar={person.avatar} size={36} />
                <div className="sv-row-t">
                  <div className="sv-row-n">
                    {person.name}
                    {move && <time className="sv-row-tm" dateTime={move.turn.createdAt}> · {ago(move.turn.createdAt, now)}</time>}
                  </div>
                  <div className="sv-row-pv sv-row-wrap">{line}</div>
                  {paused && move && (
                    <>
                      <button
                        type="button"
                        className="sv-open sv-ta-go"
                        aria-expanded={talkOn}
                        onClick={() => setTalkTo(talkOn ? null : move.negotiation.opportunityId)}
                      >
                        talk to {theirFirst}&apos;s agent ›
                      </button>
                      {talkOn && <TheirAgent negotiation={move.negotiation} name={move.negotiation.counterparty.name || person.name} introducer={help.service} />}
                    </>
                  )}
                </div>
                <button
                  type="button"
                  className="sv-open sv-row-log"
                  aria-pressed={logOn}
                  onClick={() => (logOn ? setLog(null) : openMatch(person, entry, "log"))}
                >
                  agent log ›
                </button>
              </div>
            );
          })}
        </>
      )}

    </>,
  );
}

