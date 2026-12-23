/**
 * Wake the introducer's steps from any process.
 *
 * The steps run in whichever API replica owns the durable store, but the
 * events that wake them happen everywhere: an intent written in a chat, an
 * agent agreeing in the hosted-agents worker. A kick is a step name pushed
 * to a Redis list; the owner pops it and wakes the step. A kick lost in a
 * handover costs nothing: a new owner runs every step once when it starts.
 */
import { createRedisClient, getRedisClient } from '../adapters/cache.adapter';

import { log } from './log';

const logger = log.lib.from('introducer-kicks');

/**
 * - match: score and match public intents (an intent was written).
 * - research: research the contacts of new checking pairs (pairs were made).
 * - emails: the emails that follow a yes (an opportunity moved).
 */
export type IntroducerStep = 'match' | 'research' | 'emails';

const KEY = `introducer-kicks:${process.env.RAILWAY_ENVIRONMENT_NAME || 'local'}`;
/** Kicks waiting while nobody owns the store collapse to their names, so this only bounds a stuck list. */
const MAX_WAITING = 1000;
const BLOCK_SEC = 5;

/**
 * Wake an introducer step, best effort.
 *
 * @param delayMs - Wait this long first, for a caller whose transaction has not committed yet.
 */
export function kickIntroducer(step: IntroducerStep, delayMs = 0): void {
  const push = () => {
    getRedisClient().multi().rpush(KEY, step).ltrim(KEY, -MAX_WAITING, -1).exec()
      .catch((error: unknown) => { logger.warn('Kicking an introducer step failed', { step, error: String(error) }); });
  };
  if (delayMs > 0) setTimeout(push, delayMs).unref?.();
  else push();
}

/**
 * In the owning process: wake each kicked step, a batch of kicks at a time
 * and each name once.
 *
 * @param wake - Wakes one step.
 */
export function followIntroducerKicks(wake: (step: string) => Promise<void>): { stop: () => void } {
  const reader = createRedisClient();
  let running = true;
  void (async () => {
    while (running) {
      try {
        const first = await reader.blpop(KEY, BLOCK_SEC);
        if (!first) continue;
        const rest = (await reader.lpop(KEY, MAX_WAITING)) ?? [];
        for (const step of new Set([first[1], ...rest])) {
          await wake(step).catch((error: unknown) => { logger.error('Waking an introducer step failed', { step, error: String(error) }); });
        }
      } catch (error) {
        if (!running) return;
        logger.error('Reading introducer kicks failed', { error: String(error) });
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  })();
  return {
    stop() {
      running = false;
      reader.disconnect();
    },
  };
}
