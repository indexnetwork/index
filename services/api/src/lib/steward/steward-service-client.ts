import { log } from '../log';

const logger = log.lib.from('steward-service-client');

/** How long a call to the steward service may take before it counts as failed. */
const STEWARD_SERVICE_TIMEOUT_MS = 10_000;

/**
 * Call the steward service. A missing URL or secret, a timeout, a network
 * error and any non-2xx answer all throw, so a caller can treat every one
 * of them as "the service did not take it". A timeout throws an error named
 * `TimeoutError`, since the service may still have acted on the call.
 * @param method - HTTP method.
 * @param path - Path under `STEWARD_SERVICE_URL`.
 * @param body - JSON body, when there is one.
 */
export async function callStewardService(method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<void> {
  const base = process.env.STEWARD_SERVICE_URL?.trim();
  const secret = process.env.STEWARD_SERVICE_SECRET;
  if (!base) throw new Error('STEWARD_SERVICE_URL is not set');
  if (!secret) throw new Error('STEWARD_SERVICE_SECRET is not set');
  const response = await fetch(`${base.replace(/\/+$/, '')}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-steward-secret': secret },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(STEWARD_SERVICE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Steward service answered ${response.status}`);
}

/**
 * Tell the steward service a network's steward is gone. Best effort and
 * never throws: by the time this runs the steward's key is already revoked,
 * so a registration the service keeps can do nothing.
 * @param networkId - The network.
 */
export async function unregisterSteward(networkId: string): Promise<void> {
  try {
    await callStewardService('DELETE', `/stewards/${encodeURIComponent(networkId)}`);
  } catch (error: unknown) {
    logger.warn('Steward service did not take the switch-off', { networkId, error: error instanceof Error ? error.message : String(error) });
  }
}
