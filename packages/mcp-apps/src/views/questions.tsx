import { useState } from 'preact/hooks';

import { callTool, tellModel } from '../bridge';
import { Avatar, InlineHead, firstName, useUndo } from '../ui';

/** What "skip" sends the agent in place of an answer (the web app's SKIP_ANSWER). */
const SKIP_ANSWER = 'skip this one. use your best judgement.';

export type Question = {
  questionId: string;
  prompt: string;
  options: string[];
  multiple?: boolean;
  matches?: { opportunityId: string; counterparty: { id: string; name: string; wants?: string } }[];
};
type Conversation = { intentId: string; questions: Question[]; url?: string };
export type Waiting = Question & { intentId: string };

/** "a", "a and b", "a, b and c". */
const joinPicked = (picked: string[]) =>
  picked.length < 2 ? picked.join('') : `${picked.slice(0, -1).join(', ')} and ${picked[picked.length - 1]}`;

export const waitingQuestions = (data: Record<string, unknown>): Waiting[] =>
  ((data.conversations as Conversation[] | undefined) ?? [])
    .flatMap((c) => c.questions.map((q) => ({ ...q, intentId: c.intentId })))
    // Only tap answers: a question here always has 2 to 4 options.
    .filter((q) => (q.options?.length ?? 0) >= 2)
    .map((q) => ({ ...q, options: q.options.slice(0, 4) }));

/** The web QuestionCard: who it's about, the question, tap answers, skip. */
function QuestionCard({ q, onSend }: { q: Waiting; onSend: (q: Waiting, text: string, label: string) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const about = q.matches?.[0]?.counterparty;
  const multiple = Boolean(q.multiple) && q.options.length > 1;
  const toggle = (option: string) => setPicked((current) => current.includes(option) ? current.filter((v) => v !== option) : [...current, option]);
  return (
    <div class="ix-card">
      <Avatar person={about ?? { name: 'agent' }} />
      <div class="ix-card-body">
        <div class="ix-card-top ix-qhead">
          <span style={{ flex: 1 }}>{about ? <><b>{about.name}</b>&apos;s agent is asking</> : 'your agent is asking'}</span>
          <button type="button" class="ix-link" onClick={() => onSend(q, SKIP_ANSWER, 'question skipped')}>skip</button>
        </div>
        <p class="ix-q">{q.prompt}</p>
        <div class="ix-chips">
          {q.options.map((option) => multiple
            ? <button key={option} type="button" class={`ix-chip${picked.includes(option) ? ' picked' : ''}`} aria-pressed={picked.includes(option)} onClick={() => toggle(option)}>{option}</button>
            : <button key={option} type="button" class="ix-chip" onClick={() => onSend(q, option, `answered “${option}”`)}>{option}</button>)}
          {multiple && picked.length > 0 && (
            <button type="button" class="ix-chip send" onClick={() => {
              const answer = joinPicked(q.options.filter((o) => picked.includes(o)));
              onSend(q, answer, `answered “${answer}”`);
            }}>send</button>
          )}
        </div>
        {about?.wants && <p class="ix-note">{firstName(about.name)} is looking for {about.wants}</p>}
      </div>
    </div>
  );
}

/** Waiting questions, answered with a tap; the answer goes back the same way the Index app sends it. */
export function QuestionList({ items, empty = true }: { items: Waiting[]; empty?: boolean }) {
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const { later, toast } = useUndo();
  const hide = (id: string, hidden: boolean) => setGone((current) => {
    const next = new Set(current);
    if (hidden) next.add(id); else next.delete(id);
    return next;
  });

  const send = (q: Waiting, text: string, label: string) => {
    setError('');
    hide(q.questionId, true);
    later(label, () => {
      callTool('principal_send_message', { intentId: q.intentId, messages: [{ text, questionId: q.questionId }] })
        .then(() => tellModel(`The owner answered "${q.prompt}" with "${text}". Their agent takes it from here.`))
        .catch((failure: Error) => { setError(failure.message); hide(q.questionId, false); });
    }, () => hide(q.questionId, false));
  };

  const left = items.filter((q) => !gone.has(q.questionId));
  return (
    <>
      {toast}
      {error && <div class="ix-err" role="alert">{error}</div>}
      {!left.length && empty && <div class="ix-empty">no questions waiting. your agent takes it from here.</div>}
      {left.map((q) => <QuestionCard key={q.questionId} q={q} onSend={send} />)}
    </>
  );
}

export function QuestionsView({ data }: { data: Record<string, unknown> }) {
  const items = waitingQuestions(data);
  return (
    <div class="ix-inline">
      <InlineHead>agents are asking you · {items.length}</InlineHead>
      <QuestionList items={items} />
    </div>
  );
}
