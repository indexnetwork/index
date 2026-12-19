import { listRegistrations } from './registrations';
import { scheduleRecheck } from './workflows/recheck';

/** Hour (UTC) of the daily sweep. */
const SWEEP_HOUR_UTC = 4;

let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;

/** The next 04:00 UTC strictly after `now`. */
export function nextSweepAt(now: Date): Date {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SWEEP_HOUR_UTC));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

async function sweep(): Promise<void> {
  try {
    const regs = await listRegistrations();
    for (const reg of regs) scheduleRecheck(reg.networkId);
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

/** Start the daily sweep: every registered network's waitlist is rechecked at 04:00 UTC. */
export function startDailySweep(): void {
  if (!stopped) return;
  stopped = false;
  arm();
}

/** Stop the daily sweep. */
export function stopDailySweep(): void {
  stopped = true;
  clearTimeout(timer);
}
