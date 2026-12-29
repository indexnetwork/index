import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import ChatView from "@/components/chat/ChatView";
import { InAppFrameContext } from "@/components/intents-home/appFrameContext";
import { useAgentWindow } from "@/components/intents-home/agentWindowContext";
import { IntroEmailed } from "@/components/intents-home/IntroEmailed";
import { InviteStep } from "@/components/intents-home/InviteStep";
import { PersonPane, PersonSummary, type PersonTab } from "@/components/intents-home/PersonPane";
import { personKey, type Entry } from "@/components/intents-home/stages";
import { useUndo } from "@/components/intents-home/undo";
import { useOpportunities } from "@/contexts/APIContext";
import { useConversation } from "@/contexts/ConversationContext";
import { useIntentsData } from "@/contexts/IntentsDataContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { openReview, reviewAfterYes } from "@/services/onboarding";
import type { OpportunityDetailResponse } from "@/services/opportunities";

/**
 * One match on the right of a list: the person on top, then "summary · chat".
 * Summary is who they are and every opportunity between you two (this one
 * open: why your agent found them and the agents' turns); chat is the
 * conversation, once you both said yes. Accept and pass sit top right
 * while it's waiting on you; a pass waits a few seconds behind "undo".
 */
export default function MatchWindow() {
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const { log: match, setLog, decisions, decide } = useAgentWindow();
  const { intents, entriesByIntent, opportunityActionLoading, handleOpportunityAction, loadRadar } = useIntentsData();
  const opportunities = useOpportunities();
  const { conversations } = useConversation();
  const later = useUndo();
  const [chatCount, setChatCount] = useState(0);
  const [detailFor, setDetailFor] = useState<{ id: string; detail: OpportunityDetailResponse } | null>(null);

  // The card's entries, refreshed from the live list so a decision shows here at once.
  const entries: Entry[] = useMemo(() => {
    if (!match) return [];
    const base = match.entries?.length ? match.entries : [];
    return base
      .map((entry) => (entriesByIntent[entry.intentId] ?? []).find((live) => live.item.opportunityId === entry.item.opportunityId) ?? entry)
      .sort((a, b) => (a.stage === b.stage ? 0 : a.stage === "awaiting" ? -1 : b.stage === "awaiting" ? 1 : 0));
  }, [match, entriesByIntent]);
  const lead = entries.find((entry) => entry.item.opportunityId === match?.opportunityId) ?? entries[0];
  const stage = lead?.stage ?? "talks";

  useEffect(() => {
    if (!match) return;
    const id = match.opportunityId;
    let active = true;
    opportunities.getOpportunity(id).then((res) => { if (active) setDetailFor({ id, detail: res }); }).catch(() => {});
    return () => { active = false; };
  }, [match, opportunities]);
  const detail = detailFor && detailFor.id === match?.opportunityId ? detailFor.detail : null;

  if (!match) return null;
  const first = match.name.split(" ")[0];
  const item = lead?.item;
  const key = match.personKey ?? (lead ? personKey(lead.item) : null);

  // The longest account of why this match, falling back to the card's short one.
  const headline = item?.headline || detail?.presentation?.title || "";
  const why = [item?.personalizedSummary, detail?.presentation?.description, item?.mainText]
    .map((text) => text?.trim())
    .filter((text): text is string => !!text && text !== headline)
    .filter((text, index, all) => all.indexOf(text) === index);
  const surfaced = why[0] || headline;
  const busy = entries.some((entry) => opportunityActionLoading[entry.item.opportunityId]);

  // Chat opens once you've said yes (or the chat already exists); before that the tab says why not.
  const chatExists = !!match.userId && conversations.some((conv) => (conv.participants ?? [])
    .some((p) => p.participantType === "user" && p.participantId === match.userId));
  const saidYes = key ? decisions[key] === "accepted" : false;
  const accepted = stage === "chat" || chatExists || saidYes;
  // Not on Index and nobody introducing them: the chat tab is the invite, and inviting is the yes.
  const inviting = !!match.notOnIndex && !item?.introducer && stage !== "closed";
  const chatOff = inviting || (accepted && match.userId && !match.notOnIndex) ? undefined
    : stage === "awaiting" ? `accept and your chat with ${first} starts right here.`
    : match.notOnIndex || !match.userId ? `${first} isn't on index yet. the chat opens here once they join.`
    : stage === "closed" ? "this one is closed."
    : "opens here once you both accept.";
  const tab: PersonTab = match.view === "chat" ? "chat" : "summary";
  const setTab = (next: PersonTab) => setLog({ ...match, view: next === "chat" ? "chat" : undefined });
  const close = () => setLog(null);
  const intentFor = (id?: string) => {
    const intent = id ? intents.find((i) => i.id === id) : undefined;
    return intent?.summary?.trim() || intent?.payload?.trim() || undefined;
  };

  const act = (action: "accepted" | "rejected") => {
    // The list leaves a line where they were, whichever side the decision came from.
    if (key) decide(key, action);
    // Someone introduced, not set up yet: the review comes first, once the accept is in.
    const review = action === "accepted" && match.userId && !match.notOnIndex
      ? reviewAfterYes(user, { id: match.userId, name: match.name }, item?.introducer?.name)
      : null;
    // Accepting opens the chat (or the invite) at once; the accept finishes behind it.
    const chatting = !review && action === "accepted" && ((!!match.userId && !match.notOnIndex) || inviting);
    if (chatting) setLog({ ...match, view: "chat" });
    const pending = entries.filter((e) => e.stage === "awaiting" && !opportunityActionLoading[e.item.opportunityId]);
    const send = () => void Promise.all(pending.map((entry) => handleOpportunityAction(entry.item.opportunityId, action, match.userId, {
      notOnIndex: match.notOnIndex,
      scope: entry.intentId.startsWith("opportunity:") ? undefined : { intentId: entry.intentId },
    }).then((ok) => { void loadRadar(entry.intentId); return ok; }))).then((results) => {
      // It didn't go through: back to the summary, with the error already shown.
      if (results.includes(false)) { if (key) decide(key, null); if (chatting) setLog(match); return; }
      if (review) { setLog(null); openReview(navigate, review); }
    });
    if (action === "accepted") { send(); return; }
    setLog(null);
    later(`${inviting ? "skipped" : "passed on"} ${first}`, send, () => { if (key) decide(key, null); setLog(match); });
  };

  // An existing chat opens the tab but answers nothing: the agreement still waits on you.
  const actions = stage === "awaiting" && !saidYes ? (
    <>
      <button aria-busy={busy} type="button" className="sv-btn go" data-sv-key="accept" disabled={busy} onClick={() => act("accepted")}>{inviting ? "invite" : busy ? "accepting" : "accept"}</button>
      <button type="button" className="sv-btn" data-sv-key="pass" disabled={busy} onClick={() => act("rejected")}>{inviting ? "skip" : "pass"}</button>
    </>
  ) : undefined;
  const foot = stage === "chat" && match.notOnIndex && lead && lead.item.introducer ? (
    <IntroEmailed name={match.name} className="note" />
  ) : stage === "closed" ? (
    <span className="note">this one is closed.</span>
  ) : undefined;

  return (
    <PersonPane
      key={match.opportunityId}
      person={{ name: match.name, userId: match.userId, avatar: match.avatar, notOnIndex: match.notOnIndex, fallbackId: match.opportunityId }}
      tab={tab}
      onTab={setTab}
      chatOff={chatOff}
      chatCount={chatOff ? undefined : chatCount}
      onClose={close}
      actions={actions}
      foot={foot}
      summary={<PersonSummary userId={match.userId} notOnIndex={match.notOnIndex} focusId={match.opportunityId} openId={match.view === "log" ? match.opportunityId : undefined} why={surfaced} introducer={item?.introducer} />}
      chat={inviting ? (
        <InviteStep
          name={match.name}
          userId={match.userId}
          intent={intentFor(lead?.intentId)}
          senderName={user?.name}
          // Sending from here while it still waits on you is the yes.
          onSend={() => { if (stage === "awaiting" && !accepted && !busy) act("accepted"); }}
        />
      ) : match.userId && (
        <InAppFrameContext.Provider value>
          <ChatView key={match.userId} userId={match.userId} userName={match.name} userAvatar={match.avatar ?? undefined} onClose={close} bare onCount={setChatCount} />
        </InAppFrameContext.Provider>
      )}
    />
  );
}
