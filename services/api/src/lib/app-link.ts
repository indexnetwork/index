import { createHmac, timingSafeEqual } from 'node:crypto';

import { resolveProtocolBaseUrl } from './protocol-url';

const APP_URL = (process.env.WEB_APP_URL || 'https://index.network').replace(/\/+$/, '');

export type LinkAction = 'accept' | 'decline';

/**
 * Canonical public link for an entity. The Mac app claims these as universal
 * links; the web handoff routes the rest to Hermes, the web page, or /download.
 *
 * @param kind - `u` user, `i` intent, `o` opportunity, `q` a question your agent asked (opens Home).
 * @param id - Entity id.
 * @returns Absolute https URL.
 */
export function appLink(kind: 'u' | 'i' | 'o' | 'q', id: string): string {
  return `${APP_URL}/${kind}/${encodeURIComponent(id)}`;
}

/** Any other page of the web app, by path (e.g. a network's `/<key>`). */
export function webLink(path: string): string {
  return `${APP_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

function secret(): string {
  const value = process.env.BETTER_AUTH_SECRET;
  if (!value) throw new Error('BETTER_AUTH_SECRET is required to sign opportunity links');
  return value;
}

function sign(id: string, viewer: string, action: LinkAction): string {
  return createHmac('sha256', secret()).update(`o:${id}:${viewer}:${action}`).digest('base64url');
}

/** Signed accept or decline link. The surface is appended later and is not signed. */
export function actionLink(opportunityId: string, viewerId: string, action: LinkAction): string {
  const query = new URLSearchParams({ action, viewer: viewerId, sig: sign(opportunityId, viewerId, action) });
  return `${appLink('o', opportunityId)}?${query}`;
}

function signMorningOff(userId: string): string {
  return createHmac('sha256', secret()).update(`morning-off:${userId}`).digest('base64url');
}

/** Signed link that turns the daily brief off. Nothing happens until the page is confirmed. */
export function morningOffLink(userId: string): string {
  const query = new URLSearchParams({ user: userId, sig: signMorningOff(userId) });
  return `${resolveProtocolBaseUrl()}/api/unsubscribe/morning?${query}`;
}

/** True when `sig` was minted for turning this user's daily brief off. */
export function isSignedMorningOff(userId: string, sig: string): boolean {
  const expected = Buffer.from(signMorningOff(userId));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** True when `sig` was minted for this opportunity, viewer, and action. */
export function isSignedAction(opportunityId: string, viewerId: string, action: LinkAction, sig: string): boolean {
  const expected = Buffer.from(sign(opportunityId, viewerId, action));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function signIntroductionsOff(email: string): string {
  return createHmac('sha256', secret()).update(`intro-off:${email.trim().toLowerCase()}`).digest('base64url');
}

/**
 * Signed link that stops all introductions to this address, from any
 * introducer, for good. It never expires: people find old emails.
 * Nothing happens until the page is confirmed or a mail client posts to it.
 */
export function introductionsOffLink(email: string): string {
  const address = email.trim().toLowerCase();
  const query = new URLSearchParams({ email: address, sig: signIntroductionsOff(address) });
  return `${resolveProtocolBaseUrl()}/api/unsubscribe/introductions?${query}`;
}

/** True when `sig` was minted for stopping introductions to this address. */
export function isSignedIntroductionsOff(email: string, sig: string): boolean {
  const expected = Buffer.from(signIntroductionsOff(email));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
