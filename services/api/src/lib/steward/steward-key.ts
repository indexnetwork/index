import { log } from '../log';

// Database and auth modules load lazily, as in the auth guard that imports
// this file, so reading a key's scope never opens a connection.
const logger = log.lib.from('steward-key');

/** Key name prefix that marks a steward key, followed by its network id. */
export const STEWARD_KEY_NAME_PREFIX = 'steward:';

/**
 * Mint the API key a network's steward acts with. It names the owner, like
 * any key, and carries `permissions: { steward: [networkId] }`, which the
 * auth guard reads to keep it inside that one network's steward routes.
 * Created server-side, the only way the apiKey plugin accepts `permissions`.
 * @param ownerUserId - The owner the steward acts for.
 * @param networkId - The one network the key is good for.
 * @returns The raw key, shown only now, and its id.
 */
export async function createStewardKey(ownerUserId: string, networkId: string): Promise<{ key: string; id: string }> {
  const { auth } = await import('../betterauth/auth.instance');
  const created = await auth.api.createApiKey({
    body: {
      userId: ownerUserId,
      name: `${STEWARD_KEY_NAME_PREFIX}${networkId}`,
      permissions: { steward: [networkId] },
    },
  });
  return { key: created.key, id: created.id };
}

/**
 * Delete a steward key. Every later request with it fails as an unknown key.
 * Keys live only in Postgres (the plugin's default `database` storage), so
 * deleting the row is the whole revocation.
 * @param apiKeyId - The key's id.
 */
export async function revokeStewardKey(apiKeyId: string): Promise<void> {
  const db = (await import('../drizzle/drizzle')).default;
  const { eq } = await import('drizzle-orm');
  const { apikeys } = await import('../../schemas/database.schema');
  await db.delete(apikeys).where(eq(apikeys.id, apiKeyId));
  logger.info('Steward key revoked', { apiKeyId });
}

/**
 * Delete every key minted for a network's steward, found by its
 * `steward:<networkId>` name, so a key left behind by an interrupted or
 * concurrent enable dies with the stored one.
 * @param networkId - The network.
 */
export async function revokeStewardKeysForNetwork(networkId: string): Promise<void> {
  const db = (await import('../drizzle/drizzle')).default;
  const { eq } = await import('drizzle-orm');
  const { apikeys } = await import('../../schemas/database.schema');
  const deleted = await db
    .delete(apikeys)
    .where(eq(apikeys.name, `${STEWARD_KEY_NAME_PREFIX}${networkId}`))
    .returning({ id: apikeys.id });
  logger.info('Steward keys revoked for network', { networkId, count: deleted.length });
}

/**
 * Whether a key is a steward key, by its id. The owner's own key routes hide
 * and refuse these: only enabling and disabling the steward manage them.
 * @param keyId - The key's id.
 * @returns True when the key exists and is named `steward:…`.
 */
export async function isStewardKeyId(keyId: string): Promise<boolean> {
  const db = (await import('../drizzle/drizzle')).default;
  const { eq } = await import('drizzle-orm');
  const { apikeys } = await import('../../schemas/database.schema');
  const [row] = await db.select({ name: apikeys.name }).from(apikeys).where(eq(apikeys.id, keyId)).limit(1);
  return typeof row?.name === 'string' && row.name.startsWith(STEWARD_KEY_NAME_PREFIX);
}

/** What a verified key says about stewardship. */
export type StewardKeyScope =
  | { kind: 'none' }
  | { kind: 'steward'; networkId: string }
  | { kind: 'invalid' };

/**
 * Read a verified key's steward scope. A key that looks like a steward key
 * by name or permissions but does not name exactly one network is invalid,
 * so a malformed key is refused rather than treated as a full user key.
 * @param key - The verified key's `name` and parsed `permissions`.
 * @returns Its scope.
 */
export function stewardKeyScope(key: { name?: string | null; permissions?: unknown }): StewardKeyScope {
  const permissions = key.permissions && typeof key.permissions === 'object'
    ? key.permissions as Record<string, unknown>
    : null;
  const named = typeof key.name === 'string' && key.name.startsWith(STEWARD_KEY_NAME_PREFIX);
  if (!permissions || !('steward' in permissions)) {
    return named ? { kind: 'invalid' } : { kind: 'none' };
  }
  const networks = permissions.steward;
  if (!Array.isArray(networks) || networks.length !== 1 || typeof networks[0] !== 'string' || !networks[0]) {
    return { kind: 'invalid' };
  }
  return { kind: 'steward', networkId: networks[0] };
}

/**
 * Whether a frame on the owner's stream is one a network's steward may see:
 * a `network.*` event or `user.deleted`, about that network.
 * @param frame - The parsed frame.
 * @param networkId - The steward's network.
 */
export function isStewardFrame(frame: unknown, networkId: string): boolean {
  if (!frame || typeof frame !== 'object') return false;
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (typeof type !== 'string') return false;
  if (!type.startsWith('network.') && type !== 'user.deleted') return false;
  if (!data || typeof data !== 'object') return false;
  return (data as { networkId?: unknown }).networkId === networkId;
}

/**
 * {@link isStewardFrame} for a raw stream entry.
 * @param raw - The entry's JSON.
 * @param networkId - The steward's network.
 */
export function isStewardRawFrame(raw: string, networkId: string): boolean {
  try {
    return isStewardFrame(JSON.parse(raw), networkId);
  } catch {
    return false;
  }
}
