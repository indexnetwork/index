/**
 * Store every model call this process makes, with what it cost, in
 * `llm_calls`. Both model layers report here: `@indexnetwork/agent` (hosted
 * agents, personal agent, introducer) and `@indexnetwork/protocol` (intents,
 * networks, opportunities).
 *
 * Rows are written in batches off the call path. A batch that fails is
 * dropped and logged: losing a cost row never fails or slows a model call.
 */
import { onModelCall as onAgentCall, type ModelCall } from '@indexnetwork/agent';
import { onModelCall as onProtocolCall } from '@indexnetwork/protocol';
import { lt } from 'drizzle-orm';

import db from './drizzle/drizzle';
import { log } from './log';
import { llmCalls } from '../schemas/database.schema';

const logger = log.lib.from('llm-calls');

const FLUSH_MS = 5_000;
const BATCH = 200;
/** A write that takes longer is given up on, so one stuck write never holds up every later batch. */
const WRITE_TIMEOUT_MS = 30_000;
/** Past this many unwritten rows (the database is down), new ones are dropped. */
const MAX_PENDING = 5_000;
/** How long rows are kept. */
const KEEP_DAYS = 90;

const pending: (typeof llmCalls.$inferInsert)[] = [];
let timer: ReturnType<typeof setInterval> | undefined;
let flushing: Promise<void> | undefined;
/** Whether the first call was heard and the first batch stored: each is logged once, so a silent gap shows. */
let heard = false;
let stored = false;

const count = (value: number | undefined) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null);

function take(call: ModelCall): void {
  if (!heard) {
    heard = true;
    logger.info('First model call heard', { caller: call.caller });
  }
  if (pending.length >= MAX_PENDING) return;
  pending.push({
    caller: call.caller.slice(0, 200),
    userId: call.user ?? null,
    intentId: call.intent ?? null,
    op: call.op ?? null,
    model: call.model ?? null,
    inputTokens: count(call.in),
    cachedTokens: count(call.cached),
    outputTokens: count(call.out),
    costUsd: typeof call.cost === 'number' && Number.isFinite(call.cost) ? call.cost : null,
    durationMs: count(call.ms) ?? 0,
    error: call.error ?? null,
  });
}

/** Write what is waiting, a batch at a time. One flush runs at once; a call during it shares it. */
export function flushModelCalls(): Promise<void> {
  // Cleared in `.finally`, which runs after this assignment even when there is nothing to write:
  // clearing it inside the writer ran first then, and left a settled flush in place for good.
  flushing ??= writeWaiting().finally(() => { flushing = undefined; });
  return flushing;
}

async function writeWaiting(): Promise<void> {
  while (pending.length) {
    const rows = pending.splice(0, BATCH);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        db.insert(llmCalls).values(rows),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`no answer in ${WRITE_TIMEOUT_MS / 1000}s`)), WRITE_TIMEOUT_MS); }),
      ]);
      if (!stored) {
        stored = true;
        logger.info('First model calls stored', { rows: rows.length });
      }
    } catch (error) {
      logger.warn('Storing model calls failed', { rows: rows.length, error: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Start storing this process's model calls.
 *
 * @returns A stop that writes what is left.
 */
export function recordModelCalls(): () => Promise<void> {
  if (timer) return flushModelCalls;
  const stops = [onAgentCall(take), onProtocolCall(take)];
  logger.info('Recording model calls');
  timer = setInterval(() => { void flushModelCalls(); }, FLUSH_MS);
  timer.unref();
  return async () => {
    for (const stop of stops) stop();
    clearInterval(timer);
    timer = undefined;
    await flushModelCalls();
  };
}

/** Delete rows past their keep. @returns How many went. */
export async function pruneModelCalls(): Promise<number> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 3600_000);
  const deleted = await db.delete(llmCalls).where(lt(llmCalls.createdAt, cutoff)).returning({ id: llmCalls.id });
  return deleted.length;
}
