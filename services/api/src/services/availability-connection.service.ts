import { randomUUID } from 'node:crypto';

import { and, db, eq, schema } from '../adapters/database.shared';
import { accessTokenFromRefresh, buildGoogleAuthorizeUrl, exchangeAuthorizationCode, GOOGLE_AUTH_HEADER, GOOGLE_CALENDAR_ENDPOINT, googleCalendarConfigured, newCodeVerifier, newOAuthState, queryPrimaryFreeBusy, revokeGoogleToken } from '../lib/availability/google-oauth';
import { callMcpTool, listMcpTools, pickAvailabilityTool, type McpTool } from '../lib/availability/mcp-client';
import { slotsFromAvailability, suggestedTimesText, type AvailabilitySlot } from '../lib/availability/slots';
import { decryptSecret, encryptSecret } from '../lib/availability/token-crypto';
import { log } from '../lib/log';
import type { AvailabilityConnectionKind, AvailabilityConnectionProvider, AvailabilityConnectionStatus } from '../schemas/database.schema';

const logger = log.service.from('AvailabilityConnection');

const DEFAULT_CONSENT_SCOPE = 'read_freebusy';

/** Persist only a generic connection-health phrase, never a calendar payload. */
function sanitizedConnectionError(_err: unknown): string {
  return 'The calendar could not be reached or tested.';
}

function isGoogleOAuth(row: { provider: string; kind: string }): boolean {
  return row.provider === 'google' && row.kind === 'oauth';
}

function availabilityWindow(window?: { start?: string; end?: string }): { start: string; end: string } {
  const args = defaultAvailabilityArgs(window);
  return { start: String(args.start), end: String(args.end) };
}

const GOOGLE_STATE_PREFIX = 'gcal-oauth:';
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;

async function keepGoogleOAuthState(state: string, value: { userId: string; verifier: string }): Promise<void> {
  await db.insert(schema.verifications).values({
    id: randomUUID(),
    identifier: `${GOOGLE_STATE_PREFIX}${state}`,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + GOOGLE_STATE_TTL_MS),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function consumeGoogleOAuthState(state: string): Promise<{ userId: string; verifier: string } | null> {
  const identifier = `${GOOGLE_STATE_PREFIX}${state}`;
  const [row] = await db.select().from(schema.verifications).where(eq(schema.verifications.identifier, identifier)).limit(1);
  await db.delete(schema.verifications).where(eq(schema.verifications.identifier, identifier));
  if (!row || row.expiresAt <= new Date()) return null;
  try {
    const parsed = JSON.parse(row.value) as { userId?: unknown; verifier?: unknown };
    if (typeof parsed.userId !== 'string' || typeof parsed.verifier !== 'string') return null;
    return { userId: parsed.userId, verifier: parsed.verifier };
  } catch {
    return null;
  }
}


export class AvailabilityConnectionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'AvailabilityConnectionError';
  }
}

export interface AvailabilityConnectionPublic {
  id: string;
  userId: string;
  name: string;
  kind: AvailabilityConnectionKind;
  provider: AvailabilityConnectionProvider;
  status: AvailabilityConnectionStatus;
  consentScope: string;
  consentGrantedAt: string | null;
  endpointUrl: string;
  authHeader: string | null;
  hasAuthToken: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAvailabilityConnectionInput {
  name?: string;
  kind?: AvailabilityConnectionKind;
  provider?: AvailabilityConnectionProvider;
  endpointUrl: string;
  authHeader?: string | null;
  authToken?: string | null;
  consentScope?: string;
  consent: boolean;
}

export interface TestAvailabilityConnectionInput {
  tool?: string;
  arguments?: Record<string, unknown>;
}

function toPublic(row: typeof schema.availabilityConnections.$inferSelect): AvailabilityConnectionPublic {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    kind: row.kind,
    provider: row.provider,
    status: row.status,
    consentScope: row.consentScope,
    consentGrantedAt: row.consentGrantedAt?.toISOString() ?? null,
    endpointUrl: row.endpointUrl,
    authHeader: row.authHeader,
    hasAuthToken: !!row.authToken,
    lastError: row.lastError,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AvailabilityConnectionError('endpointUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AvailabilityConnectionError('endpointUrl must be http or https');
  }
  return parsed.toString().replace(/\/$/, '') === value.trim().replace(/\/$/, '')
    ? value.trim()
    : parsed.toString();
}

export const availabilityConnectionService = {
  async list(userId: string): Promise<AvailabilityConnectionPublic[]> {
    const rows = await db
      .select()
      .from(schema.availabilityConnections)
      .where(eq(schema.availabilityConnections.userId, userId));
    return rows
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map(toPublic);
  },

  async create(userId: string, input: CreateAvailabilityConnectionInput): Promise<AvailabilityConnectionPublic> {
    if (input.consent !== true) {
      throw new AvailabilityConnectionError('Consent is required to delegate availability access.');
    }
    const endpointUrl = assertUrl(input.endpointUrl);
    const kind = input.kind ?? 'readable_calendar';
    const provider = input.provider ?? 'mcp';
    const consentScope = (input.consentScope?.trim() || DEFAULT_CONSENT_SCOPE);
    const name = (input.name?.trim() || `${provider} availability`);
    const now = new Date();
    const [row] = await db
      .insert(schema.availabilityConnections)
      .values({
        userId,
        name,
        kind,
        provider,
        status: 'pending',
        consentScope,
        consentGrantedAt: now,
        endpointUrl,
        authHeader: input.authHeader?.trim() || null,
        authToken: input.authToken?.trim() || null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not create connection', 500);
    logger.info('Created availability connection', { userId, id: row.id, provider, kind });
    return toPublic(row);
  },

  async getOwned(userId: string, id: string) {
    const [row] = await db
      .select()
      .from(schema.availabilityConnections)
      .where(and(eq(schema.availabilityConnections.id, id), eq(schema.availabilityConnections.userId, userId)))
      .limit(1);
    if (!row) throw new AvailabilityConnectionError('Connection not found', 404);
    return row;
  },

  async remove(userId: string, id: string): Promise<void> {
    const row = await this.getOwned(userId, id);
    if (isGoogleOAuth(row) && row.authToken) {
      try {
        await revokeGoogleToken(decryptSecret(row.authToken));
      } catch {
        // Still delete the local row if Google revoke fails or the token cannot be read.
      }
    }
    await db
      .delete(schema.availabilityConnections)
      .where(and(eq(schema.availabilityConnections.id, id), eq(schema.availabilityConnections.userId, userId)));
    logger.info('Deleted availability connection', { userId, id });
  },

  async completeGoogleOAuth(userId: string, refreshToken: string): Promise<AvailabilityConnectionPublic> {
    const now = new Date();
    const authToken = encryptSecret(refreshToken);
    const [existing] = await db
      .select()
      .from(schema.availabilityConnections)
      .where(and(
        eq(schema.availabilityConnections.userId, userId),
        eq(schema.availabilityConnections.provider, 'google'),
        eq(schema.availabilityConnections.kind, 'oauth'),
      ))
      .limit(1);
    if (existing) {
      const [row] = await db
        .update(schema.availabilityConnections)
        .set({
          status: 'connected',
          consentScope: DEFAULT_CONSENT_SCOPE,
          consentGrantedAt: now,
          endpointUrl: GOOGLE_CALENDAR_ENDPOINT,
          authHeader: GOOGLE_AUTH_HEADER,
          authToken,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(schema.availabilityConnections.id, existing.id))
        .returning();
      if (!row) throw new AvailabilityConnectionError('Could not update Google Calendar connection', 500);
      logger.info('Updated Google Calendar connection', { userId, id: row.id });
      return toPublic(row);
    }
    const [row] = await db
      .insert(schema.availabilityConnections)
      .values({
        userId,
        name: 'Google Calendar',
        kind: 'oauth',
        provider: 'google',
        status: 'connected',
        consentScope: DEFAULT_CONSENT_SCOPE,
        consentGrantedAt: now,
        endpointUrl: GOOGLE_CALENDAR_ENDPOINT,
        authHeader: GOOGLE_AUTH_HEADER,
        authToken,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not create Google Calendar connection', 500);
    logger.info('Created Google Calendar connection', { userId, id: row.id });
    return toPublic(row);
  },

  async startGoogleAuthorization(userId: string): Promise<{ authorizeUrl: string }> {
    if (!googleCalendarConfigured()) {
      throw new AvailabilityConnectionError('Google Calendar is not configured on this server.', 503);
    }
    const state = newOAuthState();
    const verifier = newCodeVerifier();
    await keepGoogleOAuthState(state, { userId, verifier });
    return { authorizeUrl: buildGoogleAuthorizeUrl(state, verifier) };
  },

  async finishGoogleAuthorization(code: string, state: string): Promise<AvailabilityConnectionPublic> {
    const stored = await consumeGoogleOAuthState(state);
    if (!stored) {
      throw new AvailabilityConnectionError('Authorization state was missing or expired', 400);
    }
    const { refreshToken } = await exchangeAuthorizationCode(code, stored.verifier);
    return this.completeGoogleOAuth(stored.userId, refreshToken);
  },

  async test(userId: string, id: string, input: TestAvailabilityConnectionInput = {}) {
    const row = await this.getOwned(userId, id);
    try {
      if (isGoogleOAuth(row)) {
        await this.readGoogleAvailability(row, defaultAvailabilityArgs());
        await this.markStatus(row.id, 'connected', null);
        return {
          connection: await this.publicById(row.id),
          tools: [{ name: 'freebusy.query', description: 'Google Calendar free/busy (on demand, not stored)' }],
          call: { tool: 'freebusy.query', isError: false, text: 'Free/busy query succeeded. Times were not stored.', raw: null },
        };
      }
      const auth = { header: row.authHeader, token: row.authToken };
      const { tools, session } = await listMcpTools(row.endpointUrl, auth);
      const toolName = pickAvailabilityTool(tools, input.tool);
      let call: { tool: string; isError: boolean; text: string; raw: unknown } | null = null;
      if (toolName) {
        const args = input.arguments ?? defaultAvailabilityArgs();
        const result = await callMcpTool(row.endpointUrl, auth, toolName, args, session);
        call = { tool: toolName, isError: !!result.isError, text: result.text, raw: result.raw };
        if (result.isError) throw new AvailabilityConnectionError('The calendar MCP tool failed.', 502);
      }
      await this.markStatus(row.id, 'connected', null);
      return { connection: await this.publicById(row.id), tools, call };
    } catch (err) {
      await this.markStatus(row.id, 'error', sanitizedConnectionError(err));
      if (err instanceof AvailabilityConnectionError) throw err;
      throw new AvailabilityConnectionError('The calendar could not be reached or tested.', 502);
    }
  },

  async getAvailability(userId: string, window?: { start?: string; end?: string }) {
    const rows = await db
      .select()
      .from(schema.availabilityConnections)
      .where(eq(schema.availabilityConnections.userId, userId));
    const connected = rows.filter((row) => row.status === 'connected' || row.status === 'pending');
    const results = [];
    for (const row of connected) {
      try {
        if (isGoogleOAuth(row)) {
          const data = await this.readGoogleAvailability(row, defaultAvailabilityArgs(window));
          results.push({
            connectionId: row.id,
            name: row.name,
            provider: row.provider,
            tool: 'freebusy.query',
            isError: false,
            data,
          });
          continue;
        }
        const auth = { header: row.authHeader, token: row.authToken };
        const { tools, session } = await listMcpTools(row.endpointUrl, auth);
        const toolName = pickAvailabilityTool(tools);
        if (!toolName) {
          results.push({ connectionId: row.id, name: row.name, error: 'No tools on this MCP server' });
          continue;
        }
        const result = await callMcpTool(row.endpointUrl, auth, toolName, defaultAvailabilityArgs(window), session);
        results.push({
          connectionId: row.id,
          name: row.name,
          provider: row.provider,
          tool: toolName,
          isError: !!result.isError,
          data: parseMaybeJson(result.text),
        });
      } catch {
        results.push({
          connectionId: row.id,
          name: row.name,
          error: 'The calendar could not be reached or tested.',
        });
      }
    }
    return { consentScope: 'read_freebusy', connections: results };
  },

  async publicById(id: string): Promise<AvailabilityConnectionPublic> {
    const [row] = await db.select().from(schema.availabilityConnections).where(eq(schema.availabilityConnections.id, id)).limit(1);
    if (!row) throw new AvailabilityConnectionError('Connection not found', 404);
    return toPublic(row);
  },

  async readGoogleAvailability(row: typeof schema.availabilityConnections.$inferSelect, window: Record<string, unknown>) {
    if (!googleCalendarConfigured()) {
      throw new AvailabilityConnectionError('Google Calendar is not configured on this server.', 503);
    }
    if (!row.authToken) {
      throw new AvailabilityConnectionError('Google Calendar is not connected.', 409);
    }
    const accessToken = await accessTokenFromRefresh(decryptSecret(row.authToken));
    const range = availabilityWindow({ start: window.start as string | undefined, end: window.end as string | undefined });
    const result = await queryPrimaryFreeBusy(accessToken, range);
    return { busy: result.busy, timeZone: result.timeZone };
  },

  async markStatus(id: string, status: AvailabilityConnectionStatus, lastError: string | null) {
    await db
      .update(schema.availabilityConnections)
      .set({ status, lastError, lastTestedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.availabilityConnections.id, id));
  },

  async suggestSlots(userId: string, window?: { start?: string; end?: string }): Promise<{
    slots: AvailabilitySlot[];
    timeZone: string;
    text: string;
    connectionNames: string[];
  }> {
    const availability = await this.getAvailability(userId, window);
    const payloads = availability.connections
      .map((item) => ('data' in item ? item.data : undefined))
      .filter((data) => data !== undefined);
    const { slots, timeZone } = slotsFromAvailability(payloads, window);
    const connectionNames = availability.connections
      .filter((item) => !('error' in item && item.error))
      .map((item) => item.name);
    if (connectionNames.length === 0) {
      throw new AvailabilityConnectionError('Connect a calendar first to suggest times.', 409);
    }
    return { slots, timeZone, text: suggestedTimesText(slots), connectionNames };
  },
};


export function defaultAvailabilityArgs(window?: { start?: string; end?: string }): Record<string, unknown> {
  const start = window?.start ?? new Date().toISOString();
  const end = window?.end ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  return { start, end, timeMin: start, timeMax: end };
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export type { McpTool };
