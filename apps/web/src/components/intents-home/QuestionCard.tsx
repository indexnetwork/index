import { useState } from "react";
import { Link } from "react-router";

import type { PrincipalQuestion } from "@/services/conversation";
import { questionAsker } from "@/components/IntentNegotiatorChat";
import UserAvatar from "@/components/UserAvatar";
import type { Entry } from "@/components/intents-home/stages";
import { MyAgentAvatar } from "@/components/workbench/agent-avatar";
import { useNotifications } from "@/contexts/NotificationContext";
import { useUndo } from "@/components/intents-home/undo";

/** What "skip" sends the agent in place of an answer (there is no skip endpoint). */
export const SKIP_ANSWER = "skip this one. use your best judgement.";

type Question = PrincipalQuestion & { intentId: string; groupId?: string; intentIds?: string[] };

/** "a", "a and b", "a, b and c": several picked answers as one. */
export function joinPicked(picked: string[]): string {
  return picked.length < 2 ? picked.join("") : `${picked.slice(0, -1).join(", ")} and ${picked[picked.length - 1]}`;
}

/** "40 minutes", "3 hours", "2 days": how long two agents have been at it. */
function talkingFor(since: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(since)) / 60000));
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  const days = Math.floor(hours / 24);
  return days < 14 ? plural(days, "day") : plural(Math.floor(days / 7), "week");
}

/**
 * A question from an agent, built like the other cards in a list: who's
 * asking (and for which intent), the question, then its answers as chips.
 * A rounded chip answers in one click; "something else…" is a chip you type
 * in (enter sends); skip lets the agent decide. A question that takes several
 * answers toggles its chips instead, and send sends what's picked. Every
 * answer waits a few seconds behind "undo" before it's sent.
 */
export default function QuestionCard({ question, entriesByIntent, selected, onAnswer, onHide }: {
  question: Question;
  /** The page's own people (a network page has no intents provider on a phone). */
  entriesByIntent: Record<string, Entry[]>;
  selected?: boolean;
  onAnswer: (intentId: string, questionId: string, text: string) => Promise<void>;
  /** Hide the card while its answer waits (and bring it back on undo). */
  onHide?: (hidden: boolean) => void;
}) {
  const later = useUndo();
  const { error: showError } = useNotifications();
  const [own, setOwn] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [gone, setGone] = useState(false);
  const asker = questionAsker(question);
  const options = question.options ?? [];
  const multiple = Boolean(question.multiple) && options.length > 1;
  const toggle = (option: string) => setPicked((current) => current.includes(option) ? current.filter((value) => value !== option) : [...current, option]);
  // In option order, with your own words last.
  const pickedAnswer = () => joinPicked([...options.filter((option) => picked.includes(option)), ...(own.trim() ? [own.trim()] : [])]);

  const send = (text: string, label: string) => {
    const value = text.trim();
    if (!value) return;
    setGone(true);
    onHide?.(true);
    later(label, () => {
      onAnswer(question.intentId, question.id, value).catch(() => {
        showError("couldn't send your answer.");
        setGone(false);
        onHide?.(false);
      });
    }, () => { setGone(false); onHide?.(false); });
  };

  if (gone) return null;
  // Their agent wears their photo; yours wears your photo with your agent's face in the corner.
  const owner = asker.owner as ({ id: string; name: string; avatar?: string | null } | null);
  // Several people waiting on one answer: the first of them stands for the rest.
  const lead = owner ?? (asker.people?.[0] as ({ id: string; name: string; avatar?: string | null } | undefined));
  const face = lead
    ? <Link to={`/u/${lead.id}`} title={`${lead.name}'s profile`} style={{ display: "flex", flex: "none" }}><UserAvatar id={lead.id} name={lead.name} avatar={lead.avatar ?? null} size={36} /></Link>
    : <MyAgentAvatar size={36} />;
  // One answer reaching several intents says so, so it is never a surprise.
  const reach = (question.intentIds?.length ?? 0) > 1 ? `for ${question.intentIds!.length} of your intents` : null;
  const label = owner ? `${owner.name.split(" ")[0]}'s agent` : asker.label;
  // Who it's asking for and what they're after; failing that, how long their agent and yours have been talking.
  const wants = owner ? question.matches?.[0]?.counterparty.wants : undefined;
  const opportunityId = question.matches?.[0]?.opportunityId;
  const since = owner && opportunityId
    ? Object.values(entriesByIntent).flat().find((entry) => entry.item.opportunityId === opportunityId)?.item.createdAt
    : undefined;
  const sent = owner ? `answered. your agent takes it back to ${label}.` : null;

  return (
    <div id={question.groupId ? `q-card-${question.groupId}` : undefined} className={`sv-card sv-static sv-qcard${selected ? " on" : ""}`}>
      {face}
      <div className="sv-card-body">
        <div className="sv-qhead">
          <b>{label}</b>
          {wants
            ? <span className="sv-via"> · looking for {wants}</span>
            : since && <span className="sv-via"> · talking with yours for {talkingFor(since)}</span>}
          {reach && <span className="sv-via"> · {reach}</span>}
          {multiple && <span className="sv-via"> · pick any</span>}
          <span className="sv-via"> · </span>
          <button type="button" className="sv-link" onClick={() => send(SKIP_ANSWER, "question skipped")}>skip</button>
        </div>
        <div className="sv-blurb">{question.question}</div>
        <div className="sv-chips one">
          {options.map((option) => multiple
            ? <button key={option} type="button" className={`sv-chip${picked.includes(option) ? " picked" : ""}`} aria-pressed={picked.includes(option)} onClick={() => toggle(option)}>{option}</button>
            : <button key={option} type="button" className="sv-chip" onClick={() => send(option, sent ?? `answered “${option}”`)}>{option}</button>)}
          <form className="sv-chip ghost sv-chip-own" onSubmit={(event) => {
            event.preventDefault();
            const answer = multiple ? pickedAnswer() : own.trim();
            send(answer, sent ?? `answered “${answer}”`);
          }}>
            <input value={own} onChange={(event) => setOwn(event.target.value)} placeholder={options.length ? (multiple ? "anything else…" : "something else…") : "type your answer…"} aria-label="your answer" size={Math.max(15, own.length + 1)} />
            {(own.trim() || (multiple && picked.length > 0)) && <button type="submit" className="sv-chip-send">send</button>}
          </form>
        </div>
      </div>
    </div>
  );
}
