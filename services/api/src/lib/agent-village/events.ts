import { createRemoteJWKSet, jwtVerify } from 'jose';

/**
 * Agent Village's events to Index: a Security Event Token (RFC 8417) signed by
 * the account service with the keys it signs sign-in tokens with, in the form it
 * already sends its own deployments (agentvillage-app av-service-events.ts):
 * posted as `application/secevent+jwt`, header `typ` `secevent+jwt`, `iss` the
 * service, `aud` this API's address, a recent `iat`, a `jti`, and `events`
 * holding exactly one event under `<issuer>/events/<kind>`, whose value names
 * the person by `sub` and nothing personal.
 *
 * Kinds: `collective-joined` and `collective-left` (value `{ sub, collective }`),
 * and `account-deleted` (value `{ sub }`): erase the person.
 */
export const EVENT_CONTENT_TYPE = 'application/secevent+jwt';
export const EVENT_TYP = 'secevent+jwt';
export const EVENT_BODY_BYTES = 8 * 1024;
/** An event older than this (its `iat` is the time of the try; the service retries for seven days) is refused. */
export const EVENT_MAX_AGE_SECONDS = 86_400;
/** An event dated further ahead than this is refused. */
export const EVENT_MAX_AHEAD_SECONDS = 300;
const MAX_ID = 256;
export const EVENT_KINDS = ['collective-joined', 'collective-left', 'account-deleted'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type AgentVillageEvent =
  | { jti: string; kind: 'collective-joined' | 'collective-left'; sub: string; collective: string }
  | { jti: string; kind: 'account-deleted'; sub: string };

/** Why an event was refused: one code, logged and nothing more. */
export class EventRefused extends Error {
  constructor(readonly reason: 'body' | 'token' | 'iat' | 'jti' | 'events') {
    super(reason);
  }
}

export const eventAddress = (issuer: string, kind: EventKind) => `${issuer}/events/${kind}`;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID;

export interface EventVerifierOptions {
  issuer: string;
  jwksUrl?: string;
  audience: string;
}

/** A verifier for one issuer: its key set is fetched once and refreshed by jose on an unknown `kid`. */
export function eventVerifier(opts: EventVerifierOptions) {
  const issuer = opts.issuer.replace(/\/+$/, '');
  const keys = createRemoteJWKSet(new URL(opts.jwksUrl || `${issuer}/jwks.json`));

  return async function verify(token: string): Promise<AgentVillageEvent> {
    const claims = await jwtVerify(token, keys, {
      issuer,
      audience: opts.audience,
      algorithms: ['ES256'],
      typ: EVENT_TYP,
    }).then((verified) => verified.payload, () => null);
    if (!claims || typeof claims.aud !== 'string') throw new EventRefused('token');

    const now = Date.now() / 1000;
    if (typeof claims.iat !== 'number' || now - claims.iat > EVENT_MAX_AGE_SECONDS || claims.iat - now > EVENT_MAX_AHEAD_SECONDS) {
      throw new EventRefused('iat');
    }
    if (!isId(claims.jti)) throw new EventRefused('jti');

    const events = (claims as Record<string, unknown>).events;
    if (!isObject(events)) throw new EventRefused('events');
    const members = Object.keys(events);
    if (members.length !== 1) throw new EventRefused('events');
    const kind = EVENT_KINDS.find((k) => eventAddress(issuer, k) === members[0]);
    const value = events[members[0]!];
    if (!kind || !isObject(value) || !isId(value.sub)) throw new EventRefused('events');

    if (kind === 'account-deleted') {
      if (Object.keys(value).join(',') !== 'sub') throw new EventRefused('events');
      return { jti: claims.jti, kind, sub: value.sub };
    }
    if (Object.keys(value).sort().join(',') !== 'collective,sub' || !isId(value.collective)) throw new EventRefused('events');
    return { jti: claims.jti, kind, sub: value.sub, collective: value.collective };
  };
}

/** The request's body, read to at most EVENT_BODY_BYTES, or throws EventRefused('body'). */
export async function readEventBody(request: Request): Promise<string> {
  const length = request.headers.get('content-length');
  if (length !== null && !(/^\d{1,6}$/.test(length) && Number(length) <= EVENT_BODY_BYTES)) throw new EventRefused('body');
  const body = await request.text();
  if (!body || body.length > EVENT_BODY_BYTES) throw new EventRefused('body');
  return body.trim();
}
