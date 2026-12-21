import { createHash } from 'node:crypto';

import { listRegistrations } from './registrations';
import { scheduleRecheck } from './workflows/recheck';

/** Hour (UTC) of the daily sweep. */
const SWEEP_HOUR_UTC = 4;
/** Networks are spread over this window after the sweep hour, so their rechecks do not all start at once. */
const SWEEP_SPREAD_MS = 30 * 60_000;

let timer: ReturnType<typeof setTimeout> | undefined;
/** Each network's staggered start, waiting to fire. */
const staggered = new Set<ReturnType<typeof setTimeout>>();
let stopped = true;

/** A network's fixed place in the sweep window: the same offset every day. */
export function sweepOffsetMs(networkId: string): number {
  return createHash('sha256').update(networkId).digest().readUInt32BE(0) % SWEEP_SPREAD_MS;
}

/** The next 04:00 UTC strictly after `now`. */
export function nextSweepAt(now: Date): Date {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SWEEP_HOUR_UTC));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

async function sweep(): Promise<void> {
  try {
    const regs = await listRegistrations();
    for (const reg of regs) {
      const start = setTimeout(() => {
        staggered.delete(start);
        if (!stopped) scheduleRecheck(reg.networkId, undefined, { full: true });
      }, sweepOffsetMs(reg.networkId));
      staggered.add(start);
    }
    console.info('[steward] daily sweep', { networks: regs.length });
  } catch (error: unknown) {
    console.error('[steward] daily sweep failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

function arm(): void {
  if (stopped) return;
  timer = setTimeout(() => {
    void sweep().finally(arm);
  }, nextSweepAt(new Date()).getTime() - Date.now());
}

/** Start the daily sweep: every registered network's waitlist is rechecked in full between 04:00 and 04:30 UTC, each network at its own fixed offset. */
export function startDailySweep(): void {
  if (!stopped) return;
  stopped = false;
  arm();
}

/** Stop the daily sweep. */
export function stopDailySweep(): void {
  stopped = true;
  clearTimeout(timer);
  for (const start of staggered) clearTimeout(start);
  staggered.clear();
}
