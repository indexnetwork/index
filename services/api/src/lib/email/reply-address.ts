import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Reply addresses let an owner answer emails from Index by replying to them:
 *
 *   reply-<user id as 32 hex>-<day, base 36>-<signature, 16 hex>@<EMAIL_REPLY_DOMAIN>
 *   m-<61 lowercase base36 chars: userId + conversationId + day + 5-byte sig>@<EMAIL_REPLY_DOMAIN>
 *
 * Everything is lowercase, because mail servers may change the case of the
 * part before the @, and fits within RFC 5321's 64-character local-part limit.
 * Off until EMAIL_REPLY_DOMAIN is set; sends then keep the hello@ Reply-To.
 */

/** How long a reply address keeps working after its email went out. */
export const REPLY_ADDRESS_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCAL = /^reply-([0-9a-f]{32})-([0-9a-z]{1,8})-([0-9a-f]{16})$/;
const DM_BYTES = 39; // 16 userId + 16 conversationId + 2 day + 5 sig
const DM_CHARS = 61; // ceil(312 / log2(36)); "m-" + 61 = 63 <= 64
const DM_LOCAL = /^m-([0-9a-z]{61})$/;
const DM_MAX = BigInt(1) << BigInt(DM_BYTES * 8);

/** The domain replies arrive on, or null when replying by email is off. */
export function replyDomain(): string | null {
  const domain = process.env.EMAIL_REPLY_DOMAIN?.trim().toLowerCase();
  return domain || null;
}

function secret(): string {
  const key = process.env.BETTER_AUTH_SECRET;
  if (!key) throw new Error('BETTER_AUTH_SECRET is required to sign reply addresses');
  return key;
}

function sign(hex: string, day: string): string {
  return createHmac('sha256', secret()).update(`email-reply:${hex}:${day}`).digest('hex').slice(0, 16);
}

function signDm(userHex: string, convHex: string, day: number): Buffer {
  return createHmac('sha256', secret()).update(`dm-reply:${userHex}:${convHex}:${day}`).digest().subarray(0, 5);
}

function hexToUuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function decodeBase36(encoded: string): Buffer | null {
  let value = BigInt(0);
  const radix = BigInt(36);
  for (const ch of encoded) {
    const digit = parseInt(ch, 36);
    if (Number.isNaN(digit)) return null;
    value = value * radix + BigInt(digit);
  }
  if (value >= DM_MAX) return null;
  return Buffer.from(value.toString(16).padStart(DM_BYTES * 2, '0'), 'hex');
}

/**
 * The address an owner's reply should go to, so it reaches their personal agent.
 *
 * @param userId - The owner the email is for.
 * @param now - When the email goes out; injectable for tests.
 * @returns The address, or null when replies are off or the id can't be written into one.
 */
export function replyAddress(userId: string, now: Date = new Date()): string | null {
  const domain = replyDomain();
  const id = userId.toLowerCase();
  if (!domain || !UUID.test(id) || !process.env.BETTER_AUTH_SECRET) return null;
  const hex = id.replace(/-/g, '');
  const day = Math.floor(now.getTime() / DAY_MS).toString(36);
  return `reply-${hex}-${day}-${sign(hex, day)}@${domain}`;
}

/**
 * The address a recipient's reply should go to, so it posts into a DM conversation.
 *
 * @param userId - The recipient the email is for.
 * @param conversationId - The DM conversation to post replies into.
 * @param now - When the email goes out; injectable for tests.
 * @returns The address, or null when replies are off or either id can't be encoded.
 */
export function dmReplyAddress(userId: string, conversationId: string, now: Date = new Date()): string | null {
  const domain = replyDomain();
  const uid = userId.toLowerCase();
  const cid = conversationId.toLowerCase();
  const day = Math.floor(now.getTime() / DAY_MS);
  if (!domain || !UUID.test(uid) || !UUID.test(cid) || !process.env.BETTER_AUTH_SECRET || day < 0 || day > 0xffff) return null;
  const userHex = uid.replace(/-/g, '');
  const convHex = cid.replace(/-/g, '');
  const buf = Buffer.allocUnsafe(DM_BYTES);
  Buffer.from(userHex, 'hex').copy(buf, 0);
  Buffer.from(convHex, 'hex').copy(buf, 16);
  buf.writeUInt16BE(day, 32);
  signDm(userHex, convHex, day).copy(buf, 34);
  const token = BigInt(`0x${buf.toString('hex')}`).toString(36).padStart(DM_CHARS, '0');
  return `m-${token}@${domain}`;
}

export type ReadReplyAddress =
  | { ok: true; kind: 'agent'; userId: string }
  | { ok: true; kind: 'dm'; userId: string; conversationId: string }
  | { ok: false; reason: 'not_ours' | 'bad_signature' | 'expired' };

/**
 * Read a reply address back to its owner (and DM conversation, when addressed to one).
 *
 * @param address - One recipient of an inbound email, bare or as `Name <address>`.
 * @param now - When the reply arrived; injectable for tests.
 */
export function readReplyAddress(address: string, now: Date = new Date()): ReadReplyAddress {
  const domain = replyDomain();
  const bare = (address.match(/<([^>]+)>/)?.[1] ?? address).trim().toLowerCase();
  const at = bare.lastIndexOf('@');
  if (!domain || at <= 0 || bare.slice(at + 1) !== domain) return { ok: false, reason: 'not_ours' };
  const local = bare.slice(0, at);

  const agentMatch = local.match(LOCAL);
  if (agentMatch) {
    const [, hex, day, signature] = agentMatch;
    const expected = Buffer.from(sign(hex, day));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'bad_signature' };

    const minted = parseInt(day, 36) * DAY_MS;
    if (!Number.isFinite(minted) || now.getTime() - minted > (REPLY_ADDRESS_DAYS + 1) * DAY_MS) return { ok: false, reason: 'expired' };

    return { ok: true, kind: 'agent', userId: hexToUuid(hex) };
  }

  const dmMatch = local.match(DM_LOCAL);
  if (dmMatch) {
    const buf = decodeBase36(dmMatch[1]);
    if (!buf) return { ok: false, reason: 'bad_signature' };
    const userHex = buf.subarray(0, 16).toString('hex');
    const convHex = buf.subarray(16, 32).toString('hex');
    const day = buf.readUInt16BE(32);
    const given = buf.subarray(34, 39);
    const expected = signDm(userHex, convHex, day);
    if (!timingSafeEqual(expected, given)) return { ok: false, reason: 'bad_signature' };

    const minted = day * DAY_MS;
    if (now.getTime() - minted > (REPLY_ADDRESS_DAYS + 1) * DAY_MS) return { ok: false, reason: 'expired' };

    return { ok: true, kind: 'dm', userId: hexToUuid(userHex), conversationId: hexToUuid(convHex) };
  }

  return { ok: false, reason: 'not_ours' };
}
