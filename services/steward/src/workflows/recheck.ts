import { IndexApiError, IndexClient } from '../index-client';
import { remember } from '../memory';
import type { StewardHandler } from '../intake';
import { getRegistration, type Registration } from '../registrations';

/** Quiet time after the first join or intent before a network is rechecked. */
export const RECHECK_DEBOUNCE_MS = 60_000;
/** Longest one whole recheck run may take; then its signal aborts. */
export const RECHECK_RUN_TIMEOUT_MS = 5 * 60_000;
/** People checked at the same time within one run. */
const CONCURRENCY = 3;

/** Per network: what is waiting to be checked, and whether a run is going. */
interface NetworkState {
  /** Debounce timer, set while a run is waiting to start. */
  timer?: ReturnType<typeof setTimeout>;
  /** Waiting people; `'all'` means every waitlisted person. */
  pending?: Set<string> | 'all';
  /** The run in progress, if any. */
  running?: AbortController;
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
 * now match someone. `applicantIds` limits the check to those people; an empty
 * list checks everyone waitlisted. Blocked people are never considered. Safe to
 * repeat: someone already let in is left alone.
 */
export async function recheckWorkflow(reg: Registration, applicantIds: string[], signal: AbortSignal): Promise<void> {
  const client = new IndexClient(reg.networkId, reg.apiKey);
  const only = applicantIds.length > 0 ? new Set(applicantIds) : null;
  const people = (await client.waitlist(signal)).filter((person) => person.status === 'waitlisted' && (!only || only.has(person.userId)));

  const queue = [...people];
  const worker = async (): Promise<void> => {
    for (let person = queue.shift(); person && !signal.aborted; person = queue.shift()) {
      try {
        await recheckOne(reg, client, person.userId, signal);
      } catch (error: unknown) {
        if (signal.aborted) return;
        console.error('[steward] recheck of one person failed', { networkId: reg.networkId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
}

async function recheckOne(reg: Registration, client: IndexClient, userId: string, signal: AbortSignal): Promise<void> {
  let matches: number;
  try {
    matches = (await client.trialMatch(userId, signal)).matches.length;
  } catch (error: unknown) {
    if (error instanceof IndexApiError && error.status === 503) return; // matching unavailable: skip this person this run
    throw error;
  }
  if (matches === 0 || signal.aborted) return;

  try {
    await client.decide(userId, 'admit', 'A match arrived', signal);
  } catch (error: unknown) {
    if (alreadyActedOn(error)) return; // someone else got there first
    throw error;
  }
  if (signal.aborted) return;
  await remember(reg.networkId, userId, 'Rechecked from the waitlist: let in, a match arrived.', {
    facts: { joined: true, how: 'Let in from the waitlist: a match arrived' },
    signal,
  });
  if (signal.aborted) return;
  await client.postChat('Let in someone from the waitlist: a match arrived.', { kind: 'decision', userId, decision: 'admit' }, signal);
}

/** Start the run now if none is going and something is waiting. */
async function startRun(networkId: string): Promise<void> {
  const state = states.get(networkId);
  if (!state || state.running || !state.pending) return;
  const pending = state.pending;
  state.pending = undefined;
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
    await recheckWorkflow(reg, pending === 'all' ? [] : [...pending], abort.signal);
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
 */
export function scheduleRecheck(networkId: string, applicantId?: string): void {
  const state = stateOf(networkId);
  if (applicantId === undefined || state.pending === 'all') state.pending = 'all';
  else (state.pending instanceof Set ? state.pending : (state.pending = new Set())).add(applicantId);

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
