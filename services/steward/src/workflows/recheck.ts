import { IndexApiError, IndexClient, type TrialMatchResult } from '../index-client';
import { lastCheckedAt, recordChecked, remember } from '../memory';
import type { StewardHandler } from '../intake';
import { getRegistration, type Registration } from '../registrations';
import { door, matchRefs } from './door';
import { spamCheck } from '../spam';
import type { JoinRequest } from '../index-client';

/** Quiet time after the first join or intent before a network is rechecked. */
export const RECHECK_DEBOUNCE_MS = 60_000;
/** Longest one whole recheck run may take; then its signal aborts. */
export const RECHECK_RUN_TIMEOUT_MS = 5 * 60_000;
/** People checked at the same time within one run. */
const CONCURRENCY = 3;

/** A pending request older than this is run through the door by a recheck: its own door run failed or never came. */
export const STUCK_PENDING_MS = 5 * 60_000;

/** Per network: what is waiting to be checked, and whether a run is going. */
interface NetworkState {
  /** Debounce timer, set while a run is waiting to start. */
  timer?: ReturnType<typeof setTimeout>;
  /** Waiting people; `'all'` means every waitlisted person. */
  pending?: Set<string> | 'all';
  /** People to check against everyone (their own intents changed); `'all'` for a full check of everyone. */
  full?: Set<string> | 'all';
  /** Run the door for every pending request, however new (a backlog at enable). */
  freshPending?: boolean;
  /** The run in progress, if any. */
  running?: AbortController;
}

/** What one recheck run covers. */
export interface RecheckScope {
  /** Only these people; empty means everyone waiting. */
  applicantIds: string[];
  /** Who is checked against every counterpart; the rest only against counterparts linked since their last check. */
  full: Set<string> | 'all';
  /** Pending requests of any age go through the door, not only those older than {@link STUCK_PENDING_MS}. */
  freshPending: boolean;
}

const states = new Map<string, NetworkState>();

function stateOf(networkId: string): NetworkState {
  let state = states.get(networkId);
  if (!state) states.set(networkId, (state = {}));
  return state;
}

/** True when decide says someone else already acted on this person. */
function alreadyActedOn(error: unknown): boolean {
  return error instanceof IndexApiError && (error.status === 409 || /not waitlisted/i.test(error.message));
}

/**
 * Check waitlisted people against the network again; let in anyone who would
 * now match someone. Each person is screened only against counterparts linked
 * since their last check, unless `scope.full` names them (or is `'all'`).
 * Pending requests older than {@link STUCK_PENDING_MS} (any age with
 * `scope.freshPending`) go through the door, so none stays stuck. Blocked
 * people are never considered. Safe to repeat: someone already let in is left alone.
 */
export async function recheckWorkflow(reg: Registration, scope: RecheckScope, signal: AbortSignal): Promise<void> {
  const client = new IndexClient(reg.networkId, reg.apiKey);
  const only = scope.applicantIds.length > 0 ? new Set(scope.applicantIds) : null;
  const now = Date.now();
  const requests = (await client.joinRequests(undefined, signal)).filter((person) => !only || only.has(person.userId));
  const stuck = requests.filter((person) => person.status === 'pending'
    && (scope.freshPending || now - new Date(person.createdAt).getTime() >= STUCK_PENDING_MS));
  const waiting = requests.filter((person) => person.status === 'waitlisted');

  const queue: Array<() => Promise<void>> = [
    ...stuck.map((person) => () => door(reg, person.userId, signal)),
    ...waiting.map((person) => () => recheckOne(reg, client, person, scope.full === 'all' || scope.full.has(person.userId), signal)),
  ];
  const worker = async (): Promise<void> => {
    for (let job = queue.shift(); job && !signal.aborted; job = queue.shift()) {
      try {
        await job();
      } catch (error: unknown) {
        if (signal.aborted) return;
        console.error('[steward] recheck of one person failed', { networkId: reg.networkId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
}

async function recheckOne(reg: Registration, client: IndexClient, person: JoinRequest, full: boolean, signal: AbortSignal): Promise<void> {
  const userId = person.userId;
  // No intro yet: not let in. Left unmarked, so the people who join meanwhile are screened once they write one.
  if (!person.bio?.trim()) return;
  const since = full ? undefined : await lastCheckedAt(reg.networkId, userId);
  let trial: TrialMatchResult;
  try {
    trial = await client.trialMatch(userId, since ? { since } : {}, signal);
  } catch (error: unknown) {
    if (error instanceof IndexApiError && error.status === 503) return; // matching unavailable: skip this person this run
    throw error;
  }
  if (signal.aborted) return;
  if (trial.matches.length === 0) {
    await recordChecked(reg.networkId, userId, trial.checkedAt, signal);
    return;
  }
  // Waitlisted before they wrote anything, they never had their words judged at the door: judge them now.
  if ((await spamCheck(person, signal)).spam) {
    await recordChecked(reg.networkId, userId, trial.checkedAt, signal);
    return;
  }

  try {
    await client.decide(userId, 'admit', 'A match arrived', signal);
  } catch (error: unknown) {
    if (alreadyActedOn(error)) return; // someone else got there first
    throw error;
  }
  if (signal.aborted) return;
  await recordChecked(reg.networkId, userId, trial.checkedAt, signal);
  if (signal.aborted) return;
  await remember(reg.networkId, userId, 'Rechecked from the waitlist: let in, a match arrived.', {
    facts: { joined: true, how: 'Let in from the waitlist: a match arrived' },
    signal,
  });
  if (signal.aborted) return;
  await client.postChat('Let in someone from the waitlist: a match arrived.', { kind: 'decision', userId, decision: 'admit', reason: 'A match arrived', matches: matchRefs(trial.matches) }, signal);
}

/** Start the run now if none is going and something is waiting. */
async function startRun(networkId: string): Promise<void> {
  const state = states.get(networkId);
  if (!state || state.running || !state.pending) return;
  const pending = state.pending;
  const full = state.full ?? new Set<string>();
  const freshPending = state.freshPending === true;
  state.pending = undefined;
  state.full = undefined;
  state.freshPending = undefined;
  state.timer = undefined;

  const reg = await getRegistration(networkId).catch((error: unknown) => {
    console.error('[steward] recheck could not load the registration', { networkId, error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  // Stopped or deleted while waiting: nothing to check.
  if (!reg || states.get(networkId) !== state) return;
  if (state.running) return;

  const abort = new AbortController();
  state.running = abort;
  const deadline = setTimeout(() => abort.abort(new Error('recheck timed out')), RECHECK_RUN_TIMEOUT_MS);
  try {
    await recheckWorkflow(reg, { applicantIds: pending === 'all' ? [] : [...pending], full, freshPending }, abort.signal);
  } catch (error: unknown) {
    if (!abort.signal.aborted) console.error('[steward] recheck failed', { networkId, error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(deadline);
    if (states.get(networkId) === state) {
      state.running = undefined;
      // Joins that came in during the run get one follow-up run.
      if (state.pending && !state.timer) void startRun(networkId);
      else if (!state.pending && !state.timer) states.delete(networkId);
    }
  }
}

/**
 * Recheck a network's waitlist soon. Calls within {@link RECHECK_DEBOUNCE_MS} of
 * the first one share a single run; with `applicantId` only that person is
 * rechecked, unless another call in the window asked for everyone. One run per
 * network at a time: calls that land during a run queue one follow-up.
 *
 * Without `full`, a waitlisted person is screened only against counterparts
 * linked since their last check. A named `applicantId` is always checked in
 * full (their own intents changed). `full` checks everyone in full (the daily
 * sweep, a new registration); `freshPending` also runs the door for pending
 * requests of any age (a backlog when the steward is switched on).
 */
export function scheduleRecheck(networkId: string, applicantId?: string, options: { full?: boolean; freshPending?: boolean } = {}): void {
  const state = stateOf(networkId);
  if (applicantId === undefined || state.pending === 'all') state.pending = 'all';
  else (state.pending instanceof Set ? state.pending : (state.pending = new Set())).add(applicantId);
  if (options.full || state.full === 'all') state.full = 'all';
  else if (applicantId !== undefined) (state.full instanceof Set ? state.full : (state.full = new Set())).add(applicantId);
  if (options.freshPending) state.freshPending = true;

  if (state.timer || state.running) return; // a run is already coming, or the follow-up starts when this one ends
  state.timer = setTimeout(() => void startRun(networkId), RECHECK_DEBOUNCE_MS);
}

/** Drop what is waiting for a network and abort its run: its registration stopped or was deleted. */
export function cancelRecheck(networkId: string): void {
  const state = states.get(networkId);
  if (!state) return;
  states.delete(networkId);
  clearTimeout(state.timer);
  state.running?.abort(new Error('steward stopped'));
}

/** Cancel every network's recheck: the process is shutting down. */
export function cancelAllRechecks(): void {
  for (const networkId of [...states.keys()]) cancelRecheck(networkId);
}

/** Handler for `network.member_joined` and `network.intent_added`. */
export const onWaitlistChanged: StewardHandler = async (reg, e) => {
  const applicantId = e.type === 'network.intent_added' ? e.data.applicantId : undefined;
  scheduleRecheck(reg.networkId, typeof applicantId === 'string' && applicantId ? applicantId : undefined);
};
