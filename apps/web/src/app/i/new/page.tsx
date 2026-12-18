import { useEffect, useRef, useState } from "react";
import { Navigate, useNavigate } from "react-router";

import "@/styles/intents-home.css";
import "@/styles/plain.css";
import PageHead from "@/components/intents-home/PageHead";
import { AgentSays, Recovery, YouSaid } from "@/components/intents-home/NewIntentSteps";
import { OpenAgentLines } from "@/components/intents-home/openAgentLines";
import { useAuthContext } from "@/contexts/AuthContext";
import { useRefetchIntents } from "@/contexts/IntentsDataContext";
import { CALIBRATING_LINES } from "@/components/workbench/mac-blocks";
import { MyAgentAvatar } from "@/components/workbench/agent-avatar";
import { Window } from "@/components/workbench/Workbench";
import { createFailureReason, intentService, type IntentSuggestion, type PrepareAnswer, type RecoveryField } from "@/services/intent-prepare";
import { useCompact } from "@/hooks/useCompact";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { awaitsFirstIntent, onboardingService } from "@/services/onboarding";
import { Placeholder } from "@/components/ui/Placeholder";
import { AgentWorking } from "@/components/ui/AgentWorking";
import { useIndexingToast } from "@/components/intents-home/useIndexingToast";
import { PageView } from "@/components/intents-home/SplitView";
import { clearAfterFirstRun } from "@/lib/after-first-run";

const OPENING_PROMPT = "what are you looking for right now?";
const PICKS_PROMPT = "here's where i'd start.";
const PICKS_SUB = "from what i found about you. keep the ones you like and add your own. i'll take them to other agents on index and bring the opportunities back to you.";
const OWN_PLACEHOLDER = "add your own";
const MORE_PROMPT = "i'm on it. anything else you're looking for?";
const OPENING_PLACEHOLDER = "type what you're thinking about or tinkering on…";
const OPENING_OPTIONS = [
  "traveling soon, want to meet cool people in ai",
  "building something, want honest feedback on it",
  "just launched, want cool people to try it",
  "new in town, want to find my people",
  "raising soon, want to meet investors who get it",
  "hiring soon, want to meet great people early",
  "have an idea, want someone to build it with",
];

type Stage = "picks" | "opening" | "recovery" | "summary" | "retry";
type Turn = { id: string; prompt: string; answer: string; at: string };

/** Prepare the draft, asking follow-ups until it's ready, then create it. */
export default function NewIntentPage() {
  const navigate = useNavigate();
  const compact = useCompact();
  useVisualViewport();
  const { isAuthenticated, user, refetchUser, signOut } = useAuthContext();
  // Read once: creating the picks finishes onboarding, but the flow carries on as it started.
  const [onboarding] = useState(() => awaitsFirstIntent(user));
  const showIndexing = useIndexingToast();
  // The app loaded its intent list before these existed: reload it, or home still reads as empty.
  const refetchIntents = useRefetchIntents();
  const { suggestions, examples } = useSuggestions(onboarding);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [chosenStage, setStage] = useState<Stage>(onboarding ? "picks" : "opening");
  // Nothing to suggest: onboarding goes straight to writing one.
  const stage: Stage = chosenStage === "picks" && suggestions !== "loading" && !suggestions.length ? "opening" : chosenStage;
  const [created, setCreatedState] = useState<Array<{ id: string; text: string }>>([]);
  // What this visit has created so far, readable from a handler that started before the last render.
  const createdRef = useRef(created);
  const setCreated = (next: Array<{ id: string; text: string }>) => { createdRef.current = next; setCreatedState(next); };
  const [picksNote, setPicksNote] = useState("");
  // Picks that did not save, so "try again" takes them along with the written one.
  const [unsaved, setUnsaved] = useState<IntentSuggestion[]>([]);
  const [payload, setPayload] = useState("");
  const [recoveryFields, setRecoveryFields] = useState<RecoveryField[]>([]);
  const [preparationReceipt, setPreparationReceipt] = useState("");
  const [feedback, setFeedback] = useState("");
  const [thinking, setThinking] = useState(false);
  const [recoveryUsed, setRecoveryUsed] = useState(false);
  const [creating, setCreating] = useState(false);

  const runPrepare = async (text: string, answers: PrepareAnswer[] = [], turn = 1) => {
    setThinking(true);
    try {
      const result = await intentService.prepare(text, answers, turn);
      setPayload(result.payload);
      if (result.status === "ready") {
        setPreparationReceipt(result.preparationReceipt);
        setThinking(false);
        void create(result.payload, result.preparationReceipt);
        return;
      }
      setPreparationReceipt("");
      setFeedback(result.feedback);
      setRecoveryFields(result.recovery);
      setRecoveryUsed(true);
      setStage(result.recovery.length ? "recovery" : "summary");
      setThinking(false);
    } catch {
      setStage("retry");
      setThinking(false);
    }
  };

  /**
   * Each pick is created as it stands. The agent drafted these broad on purpose, so they go in
   * as a second pass, which is admitted: a first pass would ask to narrow them and save nothing.
   */
  const createPicks = async (picked: IntentSuggestion[]) => {
    if (!picked.length) return [];
    setCreating(true);
    const results = await Promise.allSettled(picked.map(async (s) => {
      const prepared = await intentService.prepare(s.text, [], 2);
      if (prepared.status !== "ready") throw new Error(prepared.feedback);
      return intentService.create(prepared.payload, prepared.preparationReceipt);
    }));
    const saved = picked.flatMap((s, i) => {
      const r = results[i];
      return r.status === "fulfilled" ? [{ id: r.value.intentId, text: s.text }] : [];
    });
    const ids = saved.map((s) => s.id);
    // The first intent after the profile review finishes onboarding, as on the Mac.
    if (ids[0]) void onboardingService.complete(ids[0]).then(() => refetchUser()).catch(() => {});
    if (ids.length) refetchIntents();
    const failed = picked.length - ids.length;
    setPicksNote(failed ? `couldn't save ${failed === 1 ? "one of those" : `${failed} of those`}. write it below if you still want it.` : "");
    setUnsaved(picked.filter((_, i) => results[i].status !== "fulfilled"));
    // A second go adds to what the first one saved.
    const all = [...createdRef.current, ...saved];
    setCreated(all);
    if (all.length) setTurns((current) => [{ id: "picks", prompt: PICKS_PROMPT, answer: all.map((s) => `· ${s.text}`).join("\n"), at: new Date().toISOString() }, ...current.filter((t) => t.id !== "picks")]);
    setCreating(false);
    return saved;
  };

  /** Onboarding's one screen: the picks left ticked are created, then the one written in, if any. */
  const start = async (picked: IntentSuggestion[], own: string) => {
    const saved = await createPicks(picked);
    // Written in: it is checked like any typed intent, and may be asked to narrow down.
    if (own) { setStage("opening"); submitOpening(own, saved.length ? MORE_PROMPT : OPENING_PROMPT); return; }
    // All saved: home. One that did not save is said on the writing step, where it can be typed again.
    if (saved.length && saved.length === picked.length) goHome(saved);
    else setStage("opening");
  };

  const openingPrompt = created.length ? MORE_PROMPT : OPENING_PROMPT;

  const submitOpening = (text: string, prompt = openingPrompt) => {
    const answer = text.trim();
    if (!answer) return;
    setTurns((current) => [...current.filter((t) => t.id !== "intent"), { id: "intent", prompt, answer, at: new Date().toISOString() }]);
    setPayload(answer);
    void runPrepare(answer);
  };

  const create = async (description = payload, receipt = preparationReceipt) => {
    if (creating || !description.trim() || description.length > 65_536 || !receipt) return;
    setCreating(true);
    try {
      const made = await intentService.create(description, receipt);
      refetchIntents();
      // The first intent after the profile review finishes onboarding, as on the Mac.
      if (awaitsFirstIntent(user)) {
        void onboardingService.complete(made.intentId).then(() => refetchUser()).catch(() => {});
      }
      // Onboarding ends on the home page, where the new intents' updates come in.
      if (!onboarding) showIndexing({ id: made.intentId, text: description });
      if (onboarding) goHome([...createdRef.current, { id: made.intentId, text: description }]);
      else navigate(`/i/${made.intentId}`);
    } catch (error) {
      setPreparationReceipt("");
      setFeedback(`that didn't go through. ${createFailureReason(error)}`);
      setStage("summary");
      setCreating(false);
    }
  };

  /** Home, saying what the agent has just gone looking for, if anything was created here. */
  const goHome = (made = createdRef.current) => {
    // First run finishes on Home, including when sign-up began at a network.
    // Discard the saved destination so Home cannot immediately redirect away.
    if (onboarding) clearAfterFirstRun();
    navigate("/", made.length ? { state: { looking: made } } : undefined);
  };

  if (!isAuthenticated) return <Navigate to="/" replace />;

  // Two steps either way: say what you want, then sharpen it if the agent asks.
  const stepIdx = stage === "picks" || stage === "opening" ? 1 : 2;
  const stepCount = 2;
  const settingUp = creating || (thinking && recoveryUsed);

  // First run on a desktop: the last onboarding step, a card on the blue desktop with
  // no rail, no side panel and nowhere to go back to yet.
  const card = onboarding && !compact;
  const rootClass = card ? "pl-new pl-new-first" : "pl-new";
  const signOutLink = card && <button type="button" className="wb-onboarding-out" onClick={() => void signOut()}>sign out</button>;

  if (settingUp) return <div className={rootClass}>{signOutLink}<Calibrating /></div>;

  // The flow itself, the same on every screen: what was said so far, then the step it's on.
  const chat = (
    <>
      {turns.map((turn) => (
        <div key={turn.id} className="pl-ni-turn">
          <AgentSays>{turn.prompt}</AgentSays>
          <YouSaid>{turn.answer}</YouSaid>
        </div>
      ))}
      {thinking ? (
        <AgentSays><span className="pl-dim">reading that</span><Placeholder.Text lines={2} label="reading that" style={{ width: 220, marginTop: 6 }} /></AgentSays>
      ) : stage === "retry" ? (
        <AgentSays>
          couldn&apos;t reach your agent.{unsaved.length > 0 && ` ${unsaved.length === 1 ? "one of the picks" : `${unsaved.length} of the picks`} didn't save either.`}
          <div className="pl-ni-actions"><button type="button" className="go" onClick={() => void (unsaved.length ? start(unsaved, payload) : runPrepare(payload))}>try again</button></div>
        </AgentSays>
      ) : stage === "summary" ? (
        <AgentSays>
          {preparationReceipt ? "here's your intent. change anything you like, then create it." : feedback || "here's your intent."}
          <textarea
            className="pl-ni-text"
            aria-label="Intent description"
            value={payload}
            rows={5}
            maxLength={65_536}
            onChange={(event) => setPayload(event.target.value)}
          />
          <div className="pl-ni-actions">
            {preparationReceipt ? (
              <button type="button" className="go" disabled={!payload.trim() || payload.length > 65_536} onClick={() => void create()}>create this intent</button>
            ) : (
              <button type="button" className="go" disabled={!payload.trim()} onClick={() => void runPrepare(payload)}>check intent</button>
            )}
          </div>
        </AgentSays>
      ) : stage === "recovery" ? (
        <Recovery fields={recoveryFields} feedback={feedback} onSubmit={(answers) => void runPrepare(payload, answers, 2)} />
      ) : stage === "picks" ? (
        <Picks suggestions={suggestions} onCreate={(picked, own) => void start(picked, own)} />
      ) : (
        <Opening
          prompt={openingPrompt}
          note={picksNote}
          examples={examples.length ? examples : OPENING_OPTIONS}
          onSubmit={submitOpening}
          onDone={created.length ? () => goHome() : undefined}
        />
      )}
    </>
  );

  // On a desktop past onboarding: a page like Intents and an intent, the flow in its column and
  // what the agent is picking up docked on the right, where the agent sits on those pages.
  if (!compact && !card) {
    return (
      <div className="sv-ni-wrap">
        <PageView
          title="new intent"
          actions={<button type="button" className="sv-x inline" aria-label="close" title="close" onClick={() => navigate("/")}>×</button>}
          sub={<span className="sv-ni-steps">step {stepIdx} of {stepCount}
            <span className="sv-ni-bar" aria-hidden>
              {Array.from({ length: stepCount }, (_, i) => <span key={i} className={i < stepIdx - 1 ? "done" : i === stepIdx - 1 ? "now" : undefined} />)}
            </span>
          </span>}
        >
          <OpenAgentLines.Provider value>
            <div className="pl sv-ni">{chat}</div>
          </OpenAgentLines.Provider>
        </PageView>
        <section className="ih-agentwin sv sv-ni-warm" aria-label="warming up">
          <div className="sv-ni-warm-head">warming up</div>
          <FieldPreview turns={turns} refining={stepIdx === stepCount} />
        </section>
      </div>
    );
  }

  return (
    // A phone, or the first run's card on the blue desktop: the flow as a chat in the page column.
    <div className={rootClass}>
      {signOutLink}
      <div className="ih-view pl pl-new-page">
        <div className="pl-col">
          <PageHead
            // First run steps back to how-it-works, until an intent exists and onboarding is over.
            back={!card ? { label: "intents", onClick: () => navigate("/intents") }
              : created.length ? undefined
              : { label: "back", onClick: () => navigate("/onboarding", { state: { step: "how" } }) }}
            // First run has no title either: the agent's line is the heading.
            title={onboarding ? null : "new intent"}
            // First run has no counter while picking: a second step only exists if the agent asks to sharpen a written one.
            status={onboarding && stepIdx === 1 ? undefined : <span className="pl-new-steps">step {stepIdx} of {stepCount}
              <span className="pl-new-bar" aria-hidden>
                {Array.from({ length: stepCount }, (_, i) => <span key={i} className={i < stepIdx - 1 ? "done" : i === stepIdx - 1 ? "now" : undefined} />)}
              </span>
            </span>}
          >
            {/* First run can be put off: home opens without an intent, and this step comes back at "new intent". */}
            <button type="button" onClick={() => goHome()}>{card ? "i'll do it later" : "close"}</button>
          </PageHead>
          <OpenAgentLines.Provider value>
          <div className="pl-page pl-new-chat">{chat}</div>
          </OpenAgentLines.Provider>
        </div>
      </div>
    </div>
  );
}

function Opening({ prompt, note, examples, onSubmit, onDone }: {
  prompt: string;
  note: string;
  examples: string[];
  onSubmit: (text: string) => void;
  /** After the picks: leave without writing another. */
  onDone?: () => void;
}) {
  const [draft, setDraft] = useState("");
  return (
    // The first question, open on the page: who's asking, the question in bold, a box to
    // write in with send inside it, then the starters stacked as plain boxes.
    <div className="pl-open">
      <MyAgentAvatar size={36} />
      <div className="pl-open-body">
        <div className="pl-open-who">your agent</div>
        <div className="pl-open-q">{prompt}</div>
        {note && <div className="pl-dim pl-small pl-new-note">{note}</div>}
        <form className="pl-open-box" onSubmit={(event) => { event.preventDefault(); onSubmit(draft); }}>
          <textarea
            autoFocus
            value={draft}
            maxLength={65_536}
            rows={3}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onSubmit(draft);
              }
            }}
            placeholder={OPENING_PLACEHOLDER}
            aria-label="What you're looking for"
          />
          <button type="submit" className="go" disabled={!draft.trim()}>send →</button>
        </form>
        <div className="pl-open-options">
          {examples.map((option) => (
            <button key={option} type="button" onClick={() => onSubmit(option)}>{option}</button>
          ))}
        </div>
        {onDone && <div className="pl-open-done"><button type="button" onClick={onDone}>that&apos;s all for now</button></div>}
      </div>
    </div>
  );
}

/** Onboarding: the agent's drafts from the profile, ticked to begin with, and a box to add your own. */
function Picks({ suggestions, onCreate }: {
  suggestions: IntentSuggestion[] | "loading";
  onCreate: (picked: IntentSuggestion[], own: string) => void;
}) {
  // Tracked as what was unticked, so every draft starts ticked however late they load.
  const [dropped, setDropped] = useState<number[]>([]);
  const [own, setOwn] = useState("");
  if (suggestions === "loading") {
    return <AgentWorking kind="look" size={150}>reading what i found about you</AgentWorking>;
  }
  const toggle = (i: number) => setDropped((current) => current.includes(i) ? current.filter((x) => x !== i) : [...current, i]);
  const picked = suggestions.filter((_, i) => !dropped.includes(i));
  const written = own.trim();
  const count = picked.length + (written ? 1 : 0);
  return (
    // Laid out like the first question on the writing step: who's asking, the line in bold,
    // then a box per draft, and a box for the one you write yourself.
    <div className="pl-open">
      <MyAgentAvatar size={36} />
      <div className="pl-open-body">
        <div className="pl-open-who">your agent</div>
        <div className="pl-open-q">{PICKS_PROMPT}</div>
        <div className="pl-picks-sub">{PICKS_SUB}</div>
        <div className="pl-picks">
          {suggestions.map((s, i) => (
            <label key={s.text}>
              <input type="checkbox" checked={!dropped.includes(i)} onChange={() => toggle(i)} />
              <span>{s.text}</span>
            </label>
          ))}
        </div>
        {/* One more, written in, in its own box under the drafts: it counts as soon as there is something in it. */}
        <div className="pl-open-box pl-picks-own">
          <textarea
            aria-label="Your own intent"
            value={own}
            rows={3}
            maxLength={65_536}
            placeholder={OWN_PLACEHOLDER}
            onChange={(event) => setOwn(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (count) onCreate(picked, written);
              }
            }}
          />
        </div>
        <div className="pl-picks-foot">
          <button type="button" className="go" disabled={!count} onClick={() => onCreate(picked, written)}>
            {count > 1 ? `create these ${count}` : "create this"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Onboarding only: the agent's drafts and example starters from the profile. Empty when there are none. */
function useSuggestions(enabled: boolean): { suggestions: IntentSuggestion[] | "loading"; examples: string[] } {
  const [result, setResult] = useState<{ suggestions: IntentSuggestion[] | "loading"; examples: string[] }>(
    { suggestions: enabled ? "loading" : [], examples: [] },
  );
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    intentService.suggestions()
      .then((res) => ({ suggestions: res.suggestions, examples: res.examples ?? [] }))
      .catch(() => ({ suggestions: [], examples: [] }))
      .then((next) => { if (!cancelled) setResult(next); });
    return () => { cancelled = true; };
  }, [enabled]);
  return result;
}

function FieldPreview({ turns, refining }: { turns: Turn[]; refining: boolean }) {
  const latest = turns.at(-1);
  const lines = [
    "getting a read on what you need…",
    latest ? `you're after: "${truncate(latest.answer.replace(/^· /, ""), 40)}"` : null,
    refining ? "sharpening the edges…" : null,
  ].filter((line): line is string => Boolean(line));

  return (
    <div style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 8, overflow: "hidden", flex: 1, minHeight: 0 }}>
      <div className="mac-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", fontFamily: "var(--wb-code)", fontSize: 12, color: "var(--ink-2)", lineHeight: 1.7, display: "grid", gap: 6, alignContent: "start" }}>
        {lines.map((line, i) => (
          <div key={line} className="fade-up" style={{ animationDelay: `${i * 60}ms`, display: "flex", gap: 8, alignItems: "baseline" }}>
            <span style={{ color: "var(--ink-3)" }}>·</span>
            <span style={{ color: i === lines.length - 1 ? "var(--ink)" : undefined }}>{line}</span>
          </div>
        ))}
        {turns.length > 0 && <FieldGlyph />}
      </div>
    </div>
  );
}

function truncate(value: string, n: number) {
  return value.length > n ? `${value.slice(0, n - 1)}…` : value;
}

/** The agent reading what you said: the hand-drawn eye. */
function FieldGlyph() {
  return <AgentWorking kind="look" size={150} style={{ marginTop: 12 }} />;
}

function Calibrating() {
  return (
    // No frame, title or name: just the leaf and the lines.
    <div className="pl-calibrating" style={{ position: "absolute", inset: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", placeItems: "center" }}>
      <Window title="calibrating" style={{ width: 420, maxWidth: "calc(100% - 32px)", height: "auto", flex: "none", border: "none" }}>
        <div style={{ padding: "26px 28px 24px", textAlign: "center" }}>
          <AgentWorking kind="grow" size={120} style={{ padding: "0 0 14px" }} />
          {CALIBRATING_LINES.map((line, i) => (
            <div key={line} className="fade-up" style={{
              animationDelay: `${i * 350}ms`, fontFamily: "var(--mac-sans)", fontSize: 15,
              color: i === CALIBRATING_LINES.length - 1 ? "#000" : "var(--ink-2)",
              letterSpacing: 0.2, padding: "4px 0",
              fontWeight: i === CALIBRATING_LINES.length - 1 ? 700 : 400,
            }}>
              <span style={{ marginRight: 8, fontFamily: "var(--mac-mono)" }}>›</span>{line}
            </div>
          ))}
        </div>
      </Window>
    </div>
  );
}

export const Component = NewIntentPage;
