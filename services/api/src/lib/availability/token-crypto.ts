import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Key for calendar refresh tokens. Prefers CALENDAR_TOKEN_ENCRYPTION_KEY.
 * In development/test only, falls back to a hash of BETTER_AUTH_SECRET so
 * local servers boot without an extra secret. Staging and production must set
 * the dedicated key — there is no fallback there.
 */
function key(): Buffer {
  const dedicated = process.env.CALENDAR_TOKEN_ENCRYPTION_KEY?.trim();
  if (dedicated) {
    return createHash('sha256').update(`index-calendar-token:${dedicated}`).digest();
  }
  if (isProduction()) {
    throw new Error('CALENDAR_TOKEN_ENCRYPTION_KEY is required to store Google refresh tokens.');
  }
  const fallback = process.env.BETTER_AUTH_SECRET?.trim();
  if (!fallback) {
    throw new Error('Set CALENDAR_TOKEN_ENCRYPTION_KEY (or BETTER_AUTH_SECRET for a local dev fallback) to store Google refresh tokens.');
  }
  return createHash('sha256').update(`index-dev-calendar-token-fallback:${fallback}`).digest();
}

/** Encrypt a secret for storage. The ciphertext is not logged or returned to clients. */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${Buffer.concat([iv, tag, enc]).toString('base64url')}`;
}

export function decryptSecret(packed: string): string {
  if (!packed.startsWith('v1:')) throw new Error('Unknown token format');
  const buf = Buffer.from(packed.slice(3), 'base64url');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
