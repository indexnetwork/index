import { randomUUID } from 'node:crypto';

import { getConnectorManifest, getPluginManifest, isPluginSlug, type PluginSlug } from '@indexnetwork/protocol';

import { isCatalogPluginEnabled, isDevTestVisible } from '../lib/plugins/registry';
import { DEV_TEST_CONNECTOR_ID, DEV_TEST_PLACEHOLDER_SECRET, DEV_TEST_PLUGIN_SLUG, DEV_TEST_PROVIDER_ACCOUNT, devTestAccountEmail, isDevTestCalendar, queryDevTestFreeBusy } from '../lib/availability/dev-test-calendar';

import { and, db, eq, schema } from '../adapters/database.shared';
import { accessTokenFromRefresh, buildGoogleAuthorizeUrl, exchangeAuthorizationCode, googleCalendarConfigured, newCodeVerifier, newOAuthState, queryPrimaryFreeBusy, revokeGoogleToken } from '../lib/availability/google-oauth';
import { callMcpTool, listMcpTools, pickAvailabilityTool, type McpTool } from '../lib/availability/mcp-client';
import { slotsFromAvailability, suggestedTimesText, type AvailabilitySlot } from '../lib/availability/slots';
import { decryptSecret, encryptSecret } from '../lib/availability/token-crypto';
import { log } from '../lib/log';
import type { UserPlugin, UserPluginConnection, UserPluginConnectionSettings, UserPluginConnectionStatus } from '../schemas/database.schema';

const logger = log.service.from('AvailabilityConnection');

const DEFAULT_CONSENT_SCOPE = 'read_freebusy';
const DEFAULT_PROVIDER_ACCOUNT = 'primary';
const GOOGLE_PLUGIN_SLUG = 'google-calendar';
const GOOGLE_CONNECTOR_ID = 'google-calendar';
/** Reserved slug for MCP calendar connections created by the existing connect_calendar tool. Not in the public catalog. */
const MCP_PLUGIN_SLUG = 'mcp';
const MCP_CONNECTOR_ID = 'mcp';

const GOOGLE_STATE_PREFIX = 'gcal-oauth:';
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;

type ConnectionRow = UserPluginConnection;
type PluginRow = UserPlugin;

/** Persist only a generic connection-health phrase, never a calendar payload. */
function sanitizedConnectionError(_err: unknown): string {
  return 'The calendar could not be reached or tested.';
}

function isGoogleCalendar(pluginSlug: string, connectorId?: string): boolean {
  return pluginSlug === GOOGLE_PLUGIN_SLUG && (connectorId === undefined || connectorId === GOOGLE_CONNECTOR_ID);
}

function availabilityWindow(window?: { start?: string; end?: string }): { start: string; end: string } {
  const args = defaultAvailabilityArgs(window);
  return { start: String(args.start), end: String(args.end) };
}

function publisherProvider(pluginSlug: string): AvailabilityConnectionProvider {
  if (pluginSlug === GOOGLE_PLUGIN_SLUG) return 'google';
  if (pluginSlug === 'cal-com') return 'cal.com';
  if (pluginSlug === 'calendly') return 'calendly';
  if (pluginSlug === MCP_PLUGIN_SLUG) return 'mcp';
  return 'other';
}

function displayName(pluginSlug: string, settings: UserPluginConnectionSettings | null | undefined): string {
  if (settings?.name?.trim()) return settings.name.trim();
  return getPluginManifest(pluginSlug)?.name ?? pluginSlug;
}

function connectorKind(pluginSlug: string, connectorId: string): AvailabilityConnectionKind {
  const fromCatalog = getConnectorManifest(pluginSlug, connectorId)?.kind;
  if (fromCatalog) return fromCatalog;
  return 'readable_calendar';
}

function settingsOf(row: ConnectionRow): UserPluginConnectionSettings {
  return row.settings ?? {};
}

type GoogleOAuthStateValue = {
  userId: string;
  verifier: string;
  connectionId?: string;
  providerAccountId?: string;
  additional?: boolean;
};

async function keepGoogleOAuthState(state: string, value: GoogleOAuthStateValue): Promise<void> {
  await db.insert(schema.verifications).values({
    id: randomUUID(),
    identifier: `${GOOGLE_STATE_PREFIX}${state}`,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + GOOGLE_STATE_TTL_MS),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function consumeGoogleOAuthState(state: string): Promise<GoogleOAuthStateValue | null> {
  const identifier = `${GOOGLE_STATE_PREFIX}${state}`;
  const [row] = await db.select().from(schema.verifications).where(eq(schema.verifications.identifier, identifier)).limit(1);
  await db.delete(schema.verifications).where(eq(schema.verifications.identifier, identifier));
  if (!row || row.expiresAt <= new Date()) return null;
  try {
    const parsed = JSON.parse(row.value) as { userId?: unknown; verifier?: unknown; connectionId?: unknown; providerAccountId?: unknown; additional?: unknown };
    if (typeof parsed.userId !== 'string' || typeof parsed.verifier !== 'string') return null;
    return {
      userId: parsed.userId,
      verifier: parsed.verifier,
      connectionId: typeof parsed.connectionId === 'string' ? parsed.connectionId : undefined,
      providerAccountId: typeof parsed.providerAccountId === 'string' ? parsed.providerAccountId : undefined,
      additional: parsed.additional === true,
    };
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

export type AvailabilityConnectionKind = 'readable_calendar' | 'booking_link' | 'oauth';
export type AvailabilityConnectionProvider = 'google' | 'ics' | 'caldav' | 'calendly' | 'cal.com' | 'mcp' | 'other';

export interface AvailabilityConnectionPublic {
  id: string;
  userId: string;
  pluginSlug: string;
  connectorId: string;
  accountEmail: string | null;
  providerAccountId: string;
  name: string;
  kind: AvailabilityConnectionKind;
  provider: AvailabilityConnectionProvider;
  status: UserPluginConnectionStatus;
  consentScope: string;
  consentGrantedAt: string | null;
  endpointUrl: string;
  authHeader: string | null;
  hasAuthToken: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  availability: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserPluginPublic {
  id: string;
  userId: string;
  slug: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
  connections: AvailabilityConnectionPublic[];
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

function toPublic(row: ConnectionRow, pluginSlug: string): AvailabilityConnectionPublic {
  const settings = settingsOf(row);
  return {
    id: row.id,
    userId: row.userId,
    pluginSlug,
    connectorId: row.connectorId,
    accountEmail: row.accountEmail,
    providerAccountId: row.providerAccountId,
    name: displayName(pluginSlug, settings),
    kind: connectorKind(pluginSlug, row.connectorId),
    provider: publisherProvider(pluginSlug),
    status: row.status,
    consentScope: settings.consentScope ?? row.scopes[0] ?? DEFAULT_CONSENT_SCOPE,
    consentGrantedAt: row.createdAt.toISOString(),
    endpointUrl: settings.endpointUrl ?? '',
    authHeader: settings.authHeader ?? null,
    hasAuthToken: !!row.credentials,
    lastError: settings.lastError ?? null,
    lastTestedAt: settings.lastTestedAt ?? null,
    availability: settings.availability !== false,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPluginPublic(plugin: PluginRow, connections: ConnectionRow[]): UserPluginPublic {
  return {
    id: plugin.id,
    userId: plugin.userId,
    slug: plugin.pluginSlug,
    enabled: plugin.enabled,
    settings: plugin.settings ?? {},
    addedAt: plugin.addedAt.toISOString(),
    updatedAt: plugin.updatedAt.toISOString(),
    connections: connections
      .slice()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((row) => toPublic(row, plugin.pluginSlug)),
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

function assertPluginSlug(slug: string): string {
  if (isPluginSlug(slug) || slug === MCP_PLUGIN_SLUG) return slug;
  throw new AvailabilityConnectionError('Unknown plugin.');
}

async function upsertUserPlugin(userId: string, pluginSlug: string): Promise<PluginRow> {
  assertPluginSlug(pluginSlug);
  const [existing] = await db
    .select()
    .from(schema.userPlugins)
    .where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, pluginSlug)))
    .limit(1);
  if (existing) return existing;
  const now = new Date();
  const [row] = await db
    .insert(schema.userPlugins)
    .values({
      userId,
      pluginSlug,
      settings: {},
      enabled: true,
      addedAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [schema.userPlugins.userId, schema.userPlugins.pluginSlug] })
    .returning();
  if (row) return row;
  const [again] = await db
    .select()
    .from(schema.userPlugins)
    .where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, pluginSlug)))
    .limit(1);
  if (!again) throw new AvailabilityConnectionError('Could not add plugin', 500);
  return again;
}

async function connectionsForUser(userId: string): Promise<Array<{ connection: ConnectionRow; plugin: PluginRow }>> {
  const rows = await db
    .select({ connection: schema.userPluginConnections, plugin: schema.userPlugins })
    .from(schema.userPluginConnections)
    .innerJoin(schema.userPlugins, eq(schema.userPluginConnections.userPluginId, schema.userPlugins.id))
    .where(eq(schema.userPluginConnections.userId, userId));
  return rows;
}

export const availabilityConnectionService = {
  async list(userId: string): Promise<AvailabilityConnectionPublic[]> {
    const rows = await connectionsForUser(userId);
    return rows
      .sort((a, b) => b.connection.createdAt.getTime() - a.connection.createdAt.getTime())
      .map(({ connection, plugin }) => toPublic(connection, plugin.pluginSlug));
  },

  async listPlugins(userId: string): Promise<UserPluginPublic[]> {
    const plugins = await db.select().from(schema.userPlugins).where(eq(schema.userPlugins.userId, userId));
    const connections = await db.select().from(schema.userPluginConnections).where(eq(schema.userPluginConnections.userId, userId));
    const byPlugin = new Map<string, ConnectionRow[]>();
    for (const row of connections) {
      const list = byPlugin.get(row.userPluginId) ?? [];
      list.push(row);
      byPlugin.set(row.userPluginId, list);
    }
    return plugins
      .sort((a, b) => b.addedAt.getTime() - a.addedAt.getTime())
      .map((plugin) => toPluginPublic(plugin, byPlugin.get(plugin.id) ?? []));
  },

  async addPlugin(userId: string, slug: string): Promise<UserPluginPublic> {
    if (!isCatalogPluginEnabled(slug)) {
      throw new AvailabilityConnectionError('This plugin is not available.', 404);
    }
    const plugin = await upsertUserPlugin(userId, slug);
    const connections = await db
      .select()
      .from(schema.userPluginConnections)
      .where(eq(schema.userPluginConnections.userPluginId, plugin.id));
    logger.info('Added plugin', { userId, slug: plugin.pluginSlug, id: plugin.id });
    return toPluginPublic(plugin, connections);
  },

  async setPluginEnabled(userId: string, slug: string, enabled: boolean): Promise<UserPluginPublic> {
    assertPluginSlug(slug);
    const now = new Date();
    const [row] = await db
      .update(schema.userPlugins)
      .set({ enabled, updatedAt: now })
      .where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, slug)))
      .returning();
    if (!row) throw new AvailabilityConnectionError('Plugin not found', 404);
    const connections = await db
      .select()
      .from(schema.userPluginConnections)
      .where(eq(schema.userPluginConnections.userPluginId, row.id));
    return toPluginPublic(row, connections);
  },

  async removePlugin(userId: string, slug: string): Promise<void> {
    assertPluginSlug(slug);
    const [plugin] = await db
      .select()
      .from(schema.userPlugins)
      .where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, slug)))
      .limit(1);
    if (!plugin) return;
    const connections = await db
      .select()
      .from(schema.userPluginConnections)
      .where(eq(schema.userPluginConnections.userPluginId, plugin.id));
    for (const row of connections) {
      if (isGoogleCalendar(plugin.pluginSlug, row.connectorId) && row.credentials) {
        try {
          await revokeGoogleToken(decryptSecret(row.credentials));
        } catch {
          // Still delete the local row if Google revoke fails or the token cannot be read.
        }
      }
    }
    await db.delete(schema.userPlugins).where(and(eq(schema.userPlugins.id, plugin.id), eq(schema.userPlugins.userId, userId)));
    logger.info('Removed plugin', { userId, slug, id: plugin.id });
  },

  async create(userId: string, input: CreateAvailabilityConnectionInput): Promise<AvailabilityConnectionPublic> {
    if (input.consent !== true) {
      throw new AvailabilityConnectionError('Consent is required to delegate availability access.');
    }
    const endpointUrl = assertUrl(input.endpointUrl);
    const consentScope = (input.consentScope?.trim() || DEFAULT_CONSENT_SCOPE);
    const name = (input.name?.trim() || `${input.provider ?? 'mcp'} availability`);
    const plugin = await upsertUserPlugin(userId, MCP_PLUGIN_SLUG);
    const now = new Date();
    const [row] = await db
      .insert(schema.userPluginConnections)
      .values({
        userId,
        userPluginId: plugin.id,
        connectorId: MCP_CONNECTOR_ID,
        providerAccountId: endpointUrl,
        accountEmail: null,
        credentials: input.authToken?.trim() ? encryptSecret(input.authToken.trim()) : null,
        scopes: [consentScope],
        settings: {
          name,
          endpointUrl,
          authHeader: input.authHeader?.trim() || null,
          consentScope,
        },
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not create connection', 500);
    logger.info('Created availability connection', { userId, id: row.id, provider: 'mcp' });
    return toPublic(row, plugin.pluginSlug);
  },

  async getOwned(userId: string, id: string): Promise<{ connection: ConnectionRow; plugin: PluginRow }> {
    const [row] = await db
      .select({ connection: schema.userPluginConnections, plugin: schema.userPlugins })
      .from(schema.userPluginConnections)
      .innerJoin(schema.userPlugins, eq(schema.userPluginConnections.userPluginId, schema.userPlugins.id))
      .where(and(eq(schema.userPluginConnections.id, id), eq(schema.userPluginConnections.userId, userId)))
      .limit(1);
    if (!row) throw new AvailabilityConnectionError('Connection not found', 404);
    return row;
  },

  async remove(userId: string, id: string): Promise<void> {
    const { connection, plugin } = await this.getOwned(userId, id);
    if (isGoogleCalendar(plugin.pluginSlug, connection.connectorId) && connection.credentials) {
      try {
        await revokeGoogleToken(decryptSecret(connection.credentials));
      } catch {
        // Still delete the local row if Google revoke fails or the token cannot be read.
      }
    }
    await db
      .delete(schema.userPluginConnections)
      .where(and(eq(schema.userPluginConnections.id, id), eq(schema.userPluginConnections.userId, userId)));
    logger.info('Deleted availability connection', { userId, id });
  },

  async completeGoogleOAuth(userId: string, refreshToken: string, opts: Omit<GoogleOAuthStateValue, 'userId' | 'verifier'> = {}): Promise<AvailabilityConnectionPublic> {
    const plugin = await upsertUserPlugin(userId, GOOGLE_PLUGIN_SLUG);
    const now = new Date();
    const credentials = encryptSecret(refreshToken);
    const scopes = getConnectorManifest(GOOGLE_PLUGIN_SLUG, GOOGLE_CONNECTOR_ID)?.scopes ?? [];
    const defaults: UserPluginConnectionSettings = {
      availability: true,
      lastError: null,
      name: getPluginManifest(GOOGLE_PLUGIN_SLUG)?.name,
      consentScope: DEFAULT_CONSENT_SCOPE,
    };

    if (opts.connectionId) {
      const owned = await this.getOwned(userId, opts.connectionId);
      const [row] = await db
        .update(schema.userPluginConnections)
        .set({
          userPluginId: plugin.id,
          status: 'connected',
          credentials,
          scopes,
          settings: { ...settingsOf(owned.connection), lastError: null },
          updatedAt: now,
        })
        .where(eq(schema.userPluginConnections.id, owned.connection.id))
        .returning();
      if (!row) throw new AvailabilityConnectionError('Could not update Google Calendar connection', 500);
      logger.info('Reauthorized Google Calendar connection', { userId, id: row.id });
      return toPublic(row, plugin.pluginSlug);
    }

    const existingRows = await db
      .select()
      .from(schema.userPluginConnections)
      .where(and(
        eq(schema.userPluginConnections.userId, userId),
        eq(schema.userPluginConnections.connectorId, GOOGLE_CONNECTOR_ID),
      ));
    const existing = (!opts.additional && !opts.providerAccountId)
      ? existingRows[0]
      : existingRows.find((row) => row.providerAccountId === opts.providerAccountId);

    if (existing) {
      const [row] = await db
        .update(schema.userPluginConnections)
        .set({
          userPluginId: plugin.id,
          status: 'connected',
          credentials,
          scopes,
          settings: { ...settingsOf(existing), lastError: null },
          updatedAt: now,
        })
        .where(eq(schema.userPluginConnections.id, existing.id))
        .returning();
      if (!row) throw new AvailabilityConnectionError('Could not update Google Calendar connection', 500);
      logger.info('Updated Google Calendar connection', { userId, id: row.id });
      return toPublic(row, plugin.pluginSlug);
    }

    const [row] = await db
      .insert(schema.userPluginConnections)
      .values({
        userId,
        userPluginId: plugin.id,
        connectorId: GOOGLE_CONNECTOR_ID,
        providerAccountId: opts.providerAccountId ?? (existingRows.length === 0 ? DEFAULT_PROVIDER_ACCOUNT : randomUUID()),
        accountEmail: null,
        credentials,
        scopes,
        settings: defaults,
        status: 'connected',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not create Google Calendar connection', 500);
    logger.info('Created Google Calendar connection', { userId, id: row.id });
    return toPublic(row, plugin.pluginSlug);
  },

  async startGoogleAuthorization(userId: string, opts: { connectionId?: string; additional?: boolean } = {}): Promise<{ authorizeUrl: string }> {
    if (!googleCalendarConfigured()) {
      throw new AvailabilityConnectionError('Google Calendar is not configured on this server.', 503);
    }
    if (!isCatalogPluginEnabled(GOOGLE_PLUGIN_SLUG)) {
      throw new AvailabilityConnectionError('This plugin is not available.', 404);
    }
    if (opts.connectionId) {
      await this.getOwned(userId, opts.connectionId);
    }
    const state = newOAuthState();
    const verifier = newCodeVerifier();
    await keepGoogleOAuthState(state, {
      userId,
      verifier,
      connectionId: opts.connectionId,
      additional: opts.additional === true,
    });
    return { authorizeUrl: buildGoogleAuthorizeUrl(state, verifier) };
  },

  async finishGoogleAuthorization(code: string, state: string): Promise<AvailabilityConnectionPublic> {
    const stored = await consumeGoogleOAuthState(state);
    if (!stored) {
      throw new AvailabilityConnectionError('Authorization state was missing or expired', 400);
    }
    const { refreshToken } = await exchangeAuthorizationCode(code, stored.verifier);
    return this.completeGoogleOAuth(stored.userId, refreshToken, {
      connectionId: stored.connectionId,
      providerAccountId: stored.providerAccountId,
      additional: stored.additional,
    });
  },

  async connectDevTest(userId: string, opts: { additional?: boolean; connectionId?: string } = {}): Promise<AvailabilityConnectionPublic> {
    if (!isDevTestVisible()) {
      throw new AvailabilityConnectionError('This plugin is not available in this environment.', 404);
    }
    const plugin = await upsertUserPlugin(userId, DEV_TEST_PLUGIN_SLUG);
    const now = new Date();
    if (opts.connectionId) {
      const owned = await this.getOwned(userId, opts.connectionId);
      if (!isDevTestCalendar(owned.plugin.pluginSlug, owned.connection.connectorId)) {
        throw new AvailabilityConnectionError('Connection not found', 404);
      }
      const [row] = await db
        .update(schema.userPluginConnections)
        .set({
          status: 'connected',
          settings: { ...settingsOf(owned.connection), lastError: null },
          updatedAt: now,
        })
        .where(eq(schema.userPluginConnections.id, owned.connection.id))
        .returning();
      if (!row) throw new AvailabilityConnectionError('Could not update Dev Test Calendar connection', 500);
      return toPublic(row, plugin.pluginSlug);
    }

    const existing = await db
      .select()
      .from(schema.userPluginConnections)
      .where(and(
        eq(schema.userPluginConnections.userId, userId),
        eq(schema.userPluginConnections.connectorId, DEV_TEST_CONNECTOR_ID),
      ));
    if (!opts.additional && existing[0]) {
      return toPublic(existing[0], plugin.pluginSlug);
    }

    const index = existing.length;
    const [row] = await db
      .insert(schema.userPluginConnections)
      .values({
        userId,
        userPluginId: plugin.id,
        connectorId: DEV_TEST_CONNECTOR_ID,
        providerAccountId: index === 0 ? DEV_TEST_PROVIDER_ACCOUNT : `${DEV_TEST_PROVIDER_ACCOUNT}-${randomUUID()}`,
        accountEmail: devTestAccountEmail(index),
        credentials: DEV_TEST_PLACEHOLDER_SECRET,
        scopes: [],
        settings: {
          availability: true,
          lastError: null,
          name: getPluginManifest(DEV_TEST_PLUGIN_SLUG)?.name,
          consentScope: DEFAULT_CONSENT_SCOPE,
        },
        status: 'connected',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not create Dev Test Calendar connection', 500);
    logger.info('Created Dev Test Calendar connection', { userId, id: row.id });
    return toPublic(row, plugin.pluginSlug);
  },

  async updateConnectionSettings(userId: string, id: string, input: { availability?: boolean; name?: string }): Promise<AvailabilityConnectionPublic> {
    if (input.availability === undefined && input.name === undefined) {
      throw new AvailabilityConnectionError('No settings to update.');
    }
    const { connection, plugin } = await this.getOwned(userId, id);
    const settings: UserPluginConnectionSettings = { ...settingsOf(connection) };
    if (input.availability !== undefined) settings.availability = input.availability;
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name) settings.name = name;
      else delete settings.name;
    }
    const [row] = await db
      .update(schema.userPluginConnections)
      .set({ settings, updatedAt: new Date() })
      .where(and(eq(schema.userPluginConnections.id, connection.id), eq(schema.userPluginConnections.userId, userId)))
      .returning();
    if (!row) throw new AvailabilityConnectionError('Could not update connection settings', 500);
    return toPublic(row, plugin.pluginSlug);
  },

  async test(userId: string, id: string, input: TestAvailabilityConnectionInput = {}) {
    const { connection, plugin } = await this.getOwned(userId, id);
    try {
      if (isGoogleCalendar(plugin.pluginSlug, connection.connectorId)) {
        await this.readGoogleAvailability(connection, defaultAvailabilityArgs());
        await this.markStatus(connection.id, 'connected', null);
        return {
          connection: await this.publicById(connection.id),
          tools: [{ name: 'freebusy.query', description: 'Google Calendar free/busy (on demand, not stored)' }],
          call: { tool: 'freebusy.query', isError: false, text: 'Free/busy query succeeded. Times were not stored.', raw: null },
        };
      }
      if (isDevTestCalendar(plugin.pluginSlug, connection.connectorId)) {
        queryDevTestFreeBusy(availabilityWindow());
        await this.markStatus(connection.id, 'connected', null);
        return {
          connection: await this.publicById(connection.id),
          tools: [{ name: 'dev-test.freebusy', description: 'Dev test free/busy (on demand, not stored)' }],
          call: { tool: 'dev-test.freebusy', isError: false, text: 'Dev test free/busy query succeeded. Times were not stored.', raw: null },
        };
      }
      const settings = settingsOf(connection);
      if (!settings.endpointUrl) {
        throw new AvailabilityConnectionError('This connection has no endpoint to test.', 400);
      }
      const token = connection.credentials ? decryptSecret(connection.credentials) : null;
      const auth = { header: settings.authHeader ?? null, token };
      const { tools, session } = await listMcpTools(settings.endpointUrl, auth);
      const toolName = pickAvailabilityTool(tools, input.tool);
      let call: { tool: string; isError: boolean; text: string; raw: unknown } | null = null;
      if (toolName) {
        const args = input.arguments ?? defaultAvailabilityArgs();
        const result = await callMcpTool(settings.endpointUrl, auth, toolName, args, session);
        call = { tool: toolName, isError: !!result.isError, text: result.text, raw: result.raw };
        if (result.isError) throw new AvailabilityConnectionError('The calendar MCP tool failed.', 502);
      }
      await this.markStatus(connection.id, 'connected', null);
      return { connection: await this.publicById(connection.id), tools, call };
    } catch (err) {
      await this.markStatus(connection.id, 'error', sanitizedConnectionError(err));
      if (err instanceof AvailabilityConnectionError) throw err;
      throw new AvailabilityConnectionError('The calendar could not be reached or tested.', 502);
    }
  },

  async getAvailability(userId: string, window?: { start?: string; end?: string }) {
    const rows = await connectionsForUser(userId);
    const connected = rows.filter(({ connection, plugin }) => (
      plugin.enabled
      && settingsOf(connection).availability !== false
      && (connection.status === 'connected' || connection.status === 'pending')
    ));
    const results = [];
    for (const { connection, plugin } of connected) {
      const name = displayName(plugin.pluginSlug, settingsOf(connection));
      try {
        if (isGoogleCalendar(plugin.pluginSlug, connection.connectorId)) {
          const data = await this.readGoogleAvailability(connection, defaultAvailabilityArgs(window));
          results.push({
            connectionId: connection.id,
            name,
            provider: publisherProvider(plugin.pluginSlug),
            tool: 'freebusy.query',
            isError: false,
            data,
          });
          continue;
        }
        if (isDevTestCalendar(plugin.pluginSlug, connection.connectorId)) {
          const range = availabilityWindow(window);
          results.push({
            connectionId: connection.id,
            name,
            provider: publisherProvider(plugin.pluginSlug),
            tool: 'dev-test.freebusy',
            isError: false,
            data: queryDevTestFreeBusy(range),
          });
          continue;
        }
        const settings = settingsOf(connection);
        if (!settings.endpointUrl) {
          results.push({ connectionId: connection.id, name, error: 'This connection has no endpoint to read.' });
          continue;
        }
        const token = connection.credentials ? decryptSecret(connection.credentials) : null;
        const auth = { header: settings.authHeader ?? null, token };
        const { tools, session } = await listMcpTools(settings.endpointUrl, auth);
        const toolName = pickAvailabilityTool(tools);
        if (!toolName) {
          results.push({ connectionId: connection.id, name, error: 'No tools on this MCP server' });
          continue;
        }
        const result = await callMcpTool(settings.endpointUrl, auth, toolName, defaultAvailabilityArgs(window), session);
        results.push({
          connectionId: connection.id,
          name,
          provider: publisherProvider(plugin.pluginSlug),
          tool: toolName,
          isError: !!result.isError,
          data: parseMaybeJson(result.text),
        });
      } catch {
        results.push({
          connectionId: connection.id,
          name,
          error: 'The calendar could not be reached or tested.',
        });
      }
    }
    return { consentScope: 'read_freebusy', connections: results };
  },

  async publicById(id: string): Promise<AvailabilityConnectionPublic> {
    const [row] = await db
      .select({ connection: schema.userPluginConnections, plugin: schema.userPlugins })
      .from(schema.userPluginConnections)
      .innerJoin(schema.userPlugins, eq(schema.userPluginConnections.userPluginId, schema.userPlugins.id))
      .where(eq(schema.userPluginConnections.id, id))
      .limit(1);
    if (!row) throw new AvailabilityConnectionError('Connection not found', 404);
    return toPublic(row.connection, row.plugin.pluginSlug);
  },

  async readGoogleAvailability(row: ConnectionRow, window: Record<string, unknown>) {
    if (!googleCalendarConfigured()) {
      throw new AvailabilityConnectionError('Google Calendar is not configured on this server.', 503);
    }
    if (!row.credentials) {
      throw new AvailabilityConnectionError('Google Calendar is not connected.', 409);
    }
    const accessToken = await accessTokenFromRefresh(decryptSecret(row.credentials));
    const range = availabilityWindow({ start: window.start as string | undefined, end: window.end as string | undefined });
    const result = await queryPrimaryFreeBusy(accessToken, range);
    return { busy: result.busy, timeZone: result.timeZone };
  },

  async markStatus(id: string, status: UserPluginConnectionStatus, lastError: string | null) {
    const [row] = await db.select().from(schema.userPluginConnections).where(eq(schema.userPluginConnections.id, id)).limit(1);
    if (!row) return;
    const settings: UserPluginConnectionSettings = {
      ...settingsOf(row),
      lastError,
      lastTestedAt: new Date().toISOString(),
    };
    await db
      .update(schema.userPluginConnections)
      .set({ status, settings, updatedAt: new Date() })
      .where(eq(schema.userPluginConnections.id, id));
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

export type { McpTool, PluginSlug };
