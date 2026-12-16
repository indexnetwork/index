import { parseCapabilityParams, type ConnectorCapability } from '@indexnetwork/protocol';

export type CapabilityQuery =
  | { ok: true; capabilities: ConnectorCapability[]; match: 'any' | 'all' }
  | { ok: false; error: string };

/** Read `capability` (repeated or comma-separated) and optional `match=any|all` from a request URL. */
export function capabilityQueryFromRequest(req: Request): CapabilityQuery {
  const url = new URL(req.url);
  const parsed = parseCapabilityParams(url.searchParams.getAll('capability'));
  if (parsed.unknown.length > 0) {
    return { ok: false, error: `Unknown capability: ${parsed.unknown.join(', ')}.` };
  }
  const matchRaw = url.searchParams.get('match');
  if (matchRaw && matchRaw !== 'any' && matchRaw !== 'all') {
    return { ok: false, error: 'match must be any or all.' };
  }
  return { ok: true, capabilities: parsed.capabilities, match: matchRaw === 'all' ? 'all' : 'any' };
}
