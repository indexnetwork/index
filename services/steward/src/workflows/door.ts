import { IndexApiError, IndexClient } from '../index-client';
import { remember } from '../memory';
import type { StewardHandler } from '../intake';
import type { Registration } from '../registrations';
import { spamCheck } from '../spam';

/** What the door decided; the chat line's `metadata.decision`. */
export type DoorDecision = 'admit' | 'waitlist' | 'block';

function matchesLine(count: number): string {
  return `would match ${count} ${count === 1 ? 'person' : 'people'} here`;
}

/**
 * Decide one pending join request: let in, waitlist, or quietly block.
 * A plain async function rather than a Mastra workflow: the steward's API key
 * and the handler's abort signal would otherwise travel through workflow
 * state, which Mastra persists. Replays are harmless: a request that is no
 * longer pending is left alone.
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

  const verdict = await spamCheck(applicant, signal);
  if (verdict.spam) {
    decision = 'block';
    reason = verdict.why;
    line = 'Waitlisted someone: looked like spam.';
    how = 'Quietly blocked at the door: looked like spam';
  } else {
    let trial: Awaited<ReturnType<IndexClient['trialMatch']>> | null = null;
    try {
      trial = await client.trialMatch(applicantId, signal);
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      if (!(error instanceof IndexApiError && error.status === 503)) throw error;
    }
    const count = trial?.matches.length ?? 0;
    if (count > 0) {
      decision = 'admit';
      reason = `Would match ${count} ${count === 1 ? 'person' : 'people'} here`;
      line = `Let in a new member: ${matchesLine(count)}.`;
      how = `Let in at the door: ${matchesLine(count)}`;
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
  await client.decide(applicantId, decision, reason, signal);
  if (signal.aborted) return;
  await remember(reg.networkId, applicantId, `Door: ${decision}. ${how}.`, { facts: { joined: decision === 'admit', how }, signal });
  if (signal.aborted) return;
  await client.postChat(line, { kind: 'decision', userId: applicantId, decision }, signal);
}

/** Handler for `network.join_requested`. */
export const onJoinRequested: StewardHandler = async (reg, e, signal) => {
  const userId = e.data.userId;
  if (typeof userId !== 'string' || !userId) return;
  await door(reg, userId, signal);
};
