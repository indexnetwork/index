/**
 * Native Google Calendar OAuth (authorization code, offline access) and
 * on-demand freebusy.query. Access tokens live only for the current request.
 * Free/busy payloads are never logged or stored.
 */
import { createHash, randomBytes } from 'node:crypto';

import { API_URL } from '../betterauth/betterauth';

export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';
export const GOOGLE_CALENDAR_ENDPOINT = 'https://www.googleapis.com/calendar/v3';
export const GOOGLE_AUTH_HEADER = 'oauth_refresh';

export function googleCalendarConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() && process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim());
}

export function googleCalendarRedirectUri(): string {
  const base = (process.env.API_URL || API_URL).replace(/\/+$/, '');
  return `${base}/api/availability/google/callback`;
}

export function googleCalendarClientId(): string {
  return process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() || '';
}

function googleCalendarClientSecret(): string {
  return process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() || '';
}

export function newOAuthState(): string {
  return randomBytes(24).toString('base64url');
}

export function newCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function buildGoogleAuthorizeUrl(state: string, verifier: string): string {
  if (!googleCalendarConfigured()) throw new Error('Google Calendar is not configured.');
  const params = new URLSearchParams({
    client_id: googleCalendarClientId(),
    redirect_uri: googleCalendarRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_CALENDAR_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: codeChallenge(verifier),
    code_challenge_method: 'S256',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

async function postForm(url: string, body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(12_000),
  });
  return (await res.json()) as TokenResponse;
}

export async function exchangeAuthorizationCode(code: string, verifier: string): Promise<{ refreshToken: string }> {
  const data = await postForm('https://oauth2.googleapis.com/token', {
    grant_type: 'authorization_code',
    code,
    client_id: googleCalendarClientId(),
    client_secret: googleCalendarClientSecret(),
    redirect_uri: googleCalendarRedirectUri(),
    code_verifier: verifier,
  });
  if (!data.refresh_token) {
    throw new Error(data.error_description || data.error || 'Google did not return a refresh token.');
  }
  return { refreshToken: data.refresh_token };
}

/** Exchange a refresh token for a short-lived access token. Not cached. */
export async function accessTokenFromRefresh(refreshToken: string): Promise<string> {
  const data = await postForm('https://oauth2.googleapis.com/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: googleCalendarClientId(),
    client_secret: googleCalendarClientSecret(),
  });
  if (!data.access_token) {
    throw new Error(data.error_description || data.error || 'Could not refresh the Google access token.');
  }
  return data.access_token;
}

export interface GoogleFreeBusy {
  busy: { start: string; end: string }[];
  timeZone?: string;
}

/**
 * Query free/busy for the primary calendar over the given window.
 * The response is returned to the caller only; do not log or persist it.
 */
export async function queryPrimaryFreeBusy(
  accessToken: string,
  window: { start: string; end: string },
): Promise<GoogleFreeBusy> {
  const res = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      timeMin: window.start,
      timeMax: window.end,
      items: [{ id: 'primary' }],
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error('Google free/busy query failed.');
  }
  const data = (await res.json()) as {
    timeZone?: string;
    calendars?: Record<string, { busy?: { start?: string; end?: string }[]; errors?: unknown }>;
  };
  const calendar = data.calendars?.primary;
  if (calendar?.errors) {
    throw new Error('Google free/busy query failed.');
  }
  const busy = (calendar?.busy ?? [])
    .filter((item): item is { start: string; end: string } => typeof item.start === 'string' && typeof item.end === 'string')
    .map((item) => ({ start: item.start, end: item.end }));
  return { busy, timeZone: data.timeZone };
}

export async function revokeGoogleToken(token: string): Promise<void> {
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
    signal: AbortSignal.timeout(12_000),
  }).catch(() => undefined);
}
