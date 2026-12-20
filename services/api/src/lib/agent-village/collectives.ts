/**
 * Agent Village's table of collectives, `GET <issuer>/collectives.json`:
 * `[{ id, name }]`. Ids never change; names can. Read for the names of the
 * networks Index keeps one per collective, and cached for CACHE_MS.
 */
const CACHE_MS = 10 * 60_000;
const FETCH_MS = 5_000;
const MAX_BYTES = 256 * 1024;

let cache: { url: string; at: number; names: Map<string, string> } | null = null;

/**
 * Collective id → name from the table, or null when it cannot be read. A table
 * read within CACHE_MS is reused unless `wanted` names an id it does not hold.
 */
export async function collectiveNames(issuer: string, wanted: string[] = []): Promise<Map<string, string> | null> {
  const url = `${issuer.replace(/\/+$/, '')}/collectives.json`;
  const now = Date.now();
  if (cache && cache.url === url && now - cache.at < CACHE_MS && wanted.every((id) => cache!.names.has(id))) return cache.names;
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(FETCH_MS) });
    if (!response.ok) return cache?.url === url ? cache.names : null;
    const text = await response.text();
    if (text.length > MAX_BYTES) return cache?.url === url ? cache.names : null;
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows)) return cache?.url === url ? cache.names : null;
    const names = new Map<string, string>();
    for (const row of rows) {
      if (row && typeof row === 'object' && typeof row.id === 'string' && typeof row.name === 'string' && row.name.trim()) {
        names.set(row.id, row.name.trim().slice(0, 200));
      }
    }
    cache = { url, at: now, names };
    return names;
  } catch {
    return cache?.url === url ? cache.names : null;
  }
}
