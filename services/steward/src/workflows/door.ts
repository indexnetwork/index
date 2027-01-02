import { IndexApiError, IndexClient, type TrialMatchResult } from '../index-client';
import { recordChecked, remember } from '../memory';
import type { StewardHandler } from '../intake';
import type { Registration } from '../registrations';
import { spamCheck } from '../spam';

/** What the door decided; the chat line's `metadata.decision`. */
export type DoorDecision = 'admit' | 'waitlist' | 'block';

function matchesLine(count: number): string {
  return `would match ${count} ${count === 1 ? 'person' : 'people'} here`;
}

/** Matches shown on a chat line: ids only; the API puts names and words to them when the chat is read. */
export const CHAT_MATCHES = 3;

export function matchRefs(matches: TrialMatchResult['matches']): Array<{ intentId: string; counterpartUserId: string; counterpartIntentId: string }> {
  return matches.slice(0, CHAT_MATCHES).map(({ intentId, counterpartUserId, counterpartIntentId }) => ({ intentId, counterpartUserId, counterpartIntentId }));
}

/**
 * Decide one pending join request: let in, waitlist, or quietly block.
 * Someone with no intro is waitlisted without a trial match.
 * A plain async function rather than a Mastra workflow: the steward's API key
 * and the handler's abort signal would otherwise travel through workflow
 * state, which Mastra persists. Replays are harmless: a request that is no
 * longer pending is left alone, and a decide someone else got to first is done.
 * A trial match that fails in any way (timeout, 5xx, network) waitlists with
 * "No match yet", so no request stays pending.
 */
export async function door(reg: Registration, applicantId: string, signal: AbortSignal): Promise<void> {
  const client = new IndexClient(reg.networkId, reg.apiKey);
  const applicant = (await client.joinRequests('pending', signal)).find((request) => request.userId === applicantId);
  if (!applicant) return; // already decided

  let decision: DoorDecision;
  let reason: string;
  let line: string;
  /** What the steward keeps: the decision and its reason, never the applicant's words. */
  let how: string;
  /** When the trial match ran, if it did: the next recheck screens only counterparts linked after it. */
  let trialCheckedAt: string | undefined;
  /** The trial match, when one ran. */
  let trial: TrialMatchResult | null = null;

  const verdict = await spamCheck(applicant, signal);
  if (verdict.spam) {
    decision = 'block';
    reason = verdict.why;
    line = 'Kept someone out: looked like spam.';
    how = 'Quietly blocked at the door: looked like spam';
  } else if (!applicant.bio?.trim()) {
    // Other people's agents read the intro to decide whether meeting makes sense: none, no way in yet.
    decision = 'waitlist';
    reason = 'No intro yet';
    line = 'Waitlisted someone: no intro yet.';
    how = 'Waitlisted at the door: no intro yet';
  } else {
    try {
      trial = await client.trialMatch(applicantId, {}, signal);
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      // Fail closed: no trial, no match. The waitlist rechecks them later.
      console.error('[steward] trial match failed at the door; waitlisting', { networkId: reg.networkId, error: error instanceof Error ? error.message : String(error) });
    }
    trialCheckedAt = trial?.checkedAt;
    const count = trial?.matches.length ?? 0;
    if (count > 0) {
      decision = 'admit';
      reason = `Would match ${count} ${count === 1 ? 'person' : 'people'} here`;
      line = `Let in a new member: ${matchesLine(count)}.`;
      how = `Let in at the door: ${matchesLine(count)}`;
    } else if (trial?.notFit) {
      decision = 'waitlist';
      reason = trial.notFit;
      line = `Waitlisted someone: ${trial.notFit.charAt(0).toLowerCase()}${trial.notFit.slice(1)}.`;
      how = `Waitlisted at the door: ${trial.notFit.toLowerCase()}`;
    } else if (trial && trial.intentCount === 0) {
      decision = 'waitlist';
      reason = 'No intents yet';
      line = 'Waitlisted someone: no intents yet.';
      how = 'Waitlisted at the door: no intents yet';
    } else {
      decision = 'waitlist';
      reason = 'No match yet';
      line = 'Waitlisted someone: no match yet.';
      how = 'Waitlisted at the door: no match yet';
    }
  }

  if (signal.aborted) return;
  // Decided meanwhile (by an owner, or a recheck running the door): leave it.
  if (!(await client.joinRequests('pending', signal)).some((request) => request.userId === applicantId)) return;
  if (signal.aborted) return;
  try {
    await client.decide(applicantId, decision, reason, signal);
  } catch (error: unknown) {
    if (error instanceof IndexApiError && error.status === 409) return; // already decided: done
    throw error;
  }
  if (signal.aborted) return;
  if (trialCheckedAt) await recordChecked(reg.networkId, applicantId, trialCheckedAt, signal);
  if (signal.aborted) return;
  await remember(reg.networkId, applicantId, `Door: ${decision}. ${how}.`, { facts: { joined: decision === 'admit', how }, signal });
  if (signal.aborted) return;
  await client.postChat(line, { kind: 'decision', userId: applicantId, decision, reason, matches: matchRefs(trial?.matches ?? []) }, signal);
}

/** Handler for `network.join_requested`. */
export const onJoinRequested: StewardHandler = async (reg, e, signal) => {
  const userId = e.data.userId;
  if (typeof userId !== 'string' || !userId) return;
  await door(reg, userId, signal);
};
