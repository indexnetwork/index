import { eq } from 'drizzle-orm';

import { db, stewardRegistrations } from './db';
import { env } from './env';

/** A network's steward, as the API registered it, with its key in the clear. */
export interface Registration {
  networkId: string;
  ownerUserId: string;
  agentId: string;
  apiKey: string;
  conversationId: string;
  /** Last event whose handler finished, or null before the first. */
  lastEventId: string | null;
  createdAt: Date;
}

const IV_BYTES = 12;

let keyPromise: Promise<CryptoKey> | undefined;

/** The AES-GCM key: SHA-256 of STEWARD_KEY_SECRET, imported once. */
function sealingKey(): Promise<CryptoKey> {
  keyPromise ??= crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(env.STEWARD_KEY_SECRET))
    .then((raw) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
  return keyPromise;
}

/**
 * Seal an API key for storage.
 * @returns base64 of `iv (12 bytes) || ciphertext+tag`.
 */
export async function sealApiKey(apiKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealingKey(), new TextEncoder().encode(apiKey));
  const out = new Uint8Array(IV_BYTES + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), IV_BYTES);
  return Buffer.from(out).toString('base64');
}

/** Open a key sealed by {@link sealApiKey}. Throws when the secret changed or the value was tampered with. */
export async function openApiKey(sealed: string): Promise<string> {
  const bytes = Buffer.from(sealed, 'base64');
  const iv = bytes.subarray(0, IV_BYTES);
  const cipher = bytes.subarray(IV_BYTES);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await sealingKey(), cipher);
  return new TextDecoder().decode(plain);
}

type Row = typeof stewardRegistrations.$inferSelect;

async function fromRow(row: Row): Promise<Registration> {
  return {
    networkId: row.networkId,
    ownerUserId: row.ownerUserId,
    agentId: row.agentId,
    apiKey: await openApiKey(row.apiKeyEnc),
    conversationId: row.conversationId,
    lastEventId: row.lastEventId,
    createdAt: row.createdAt,
  };
}

/** Insert or replace a network's registration. A re-registration keeps its event cursor. */
export async function upsertRegistration(input: Omit<Registration, 'createdAt' | 'lastEventId'>): Promise<Registration> {
  const values = {
    networkId: input.networkId,
    ownerUserId: input.ownerUserId,
    agentId: input.agentId,
    apiKeyEnc: await sealApiKey(input.apiKey),
    conversationId: input.conversationId,
  };
  const [row] = await db
    .insert(stewardRegistrations)
    .values(values)
    .onConflictDoUpdate({
      target: stewardRegistrations.networkId,
      set: { ownerUserId: values.ownerUserId, agentId: values.agentId, apiKeyEnc: values.apiKeyEnc, conversationId: values.conversationId },
    })
    .returning();
  return { ...input, lastEventId: row.lastEventId, createdAt: row.createdAt };
}

/** Record that every event up to and including `eventId` was handled. */
export async function setLastEventId(networkId: string, eventId: string): Promise<void> {
  await db.update(stewardRegistrations).set({ lastEventId: eventId }).where(eq(stewardRegistrations.networkId, networkId));
}

/**
 * Every registration. A row whose key no longer opens (STEWARD_KEY_SECRET
 * rotated) is skipped and logged; the API re-registers it on the next enable.
 */
export async function listRegistrations(): Promise<Registration[]> {
  const rows = await db.select().from(stewardRegistrations);
  const out: Registration[] = [];
  for (const row of rows) {
    try {
      out.push(await fromRow(row));
    } catch {
      console.error('[steward] registration key could not be opened; skipped', { networkId: row.networkId });
    }
  }
  return out;
}

/** One network's registration, or null. */
export async function getRegistration(networkId: string): Promise<Registration | null> {
  const [row] = await db.select().from(stewardRegistrations).where(eq(stewardRegistrations.networkId, networkId)).limit(1);
  return row ? fromRow(row) : null;
}

/** Drop a network's registration. */
export async function deleteRegistration(networkId: string): Promise<void> {
  await db.delete(stewardRegistrations).where(eq(stewardRegistrations.networkId, networkId));
}
