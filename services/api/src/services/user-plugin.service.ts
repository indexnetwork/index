import { randomUUID } from 'node:crypto';

import { connectorHasCapability, customManifestHasCapability, generateCustomPluginSlug, getConnectorManifest, getPluginManifest, isCustomPluginSlug, isPluginSlug, isUserPluginSlug, pluginMatchesCapabilities, type PluginSlug } from '@indexnetwork/protocol';

import { isCatalogPluginEnabled, isDevTestVisible } from '../lib/plugins/registry';
import { DEV_TEST_CONNECTOR_ID, DEV_TEST_PLUGIN_SLUG, DEV_TEST_PROVIDER_ACCOUNT, devTestAccountEmail, isDevTestCalendar } from '../lib/availability/dev-test-calendar';
import { DEV_TEST_AVAILABILITY_TOOL, buildDevTestAuthorizeUrl, devTestMcpUrl, devTestRedirectUri, discoverDevTestAuthorization, exchangeDevTestCode, parseAvailabilityToolResult, registerDevTestClient, validateAvailabilityTool } from '../lib/availability/dev-test-mcp';
import { callMcpTool, listMcpTools } from '../lib/availability/mcp-client';
import { assertMcpServerUrl, buildMcpAuthorizeUrl, customMcpServersEnabled, discoverMcpOAuth, exchangeMcpCode, mappedToolArguments, parseMcpTokens, probeMcpServer, readBusyBlocks, refreshMcpToken, mcpOAuthRedirectUri, registerPublicClient, serializeMcpTokens, type CustomMcpToolMapping, type McpAuthType, type McpTokenSet } from '../lib/availability/mcp-oauth';

import { and, db, eq, schema } from '../adapters/database.shared';
import { accessTokenFromRefresh, buildGoogleAuthorizeUrl, exchangeAuthorizationCode, googleCalendarConfigured, newCodeVerifier, newOAuthState, queryPrimaryFreeBusy, revokeGoogleToken } from '../lib/availability/google-oauth';
import { slotsFromAvailability, suggestedTimesText, type AvailabilitySlot } from '../lib/availability/slots';
import { decryptSecret, encryptSecret } from '../lib/availability/token-crypto';
import { log } from '../lib/log';
import type { UserPlugin, UserPluginConnection, UserPluginConnectionSettings, UserPluginConnectionStatus, UserPluginCustomManifest } from '../schemas/database.schema';

const logger = log.service.from('UserPlugin');

const DEFAULT_CONSENT_SCOPE = 'read_freebusy';
const DEFAULT_PROVIDER_ACCOUNT = 'primary';
const GOOGLE_PLUGIN_SLUG = 'google-calendar';
const GOOGLE_CONNECTOR_ID = 'google-calendar';
const DEV_TEST_STATE_PREFIX = 'dev-test-oauth:';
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

function publisherProvider(pluginSlug: string): PluginConnectionProvider {
  if (pluginSlug === GOOGLE_PLUGIN_SLUG) return 'google';
  if (pluginSlug === 'cal-com') return 'cal.com';
  if (pluginSlug === 'calendly') return 'calendly';
  return 'other';
}

function displayName(pluginSlug: string, settings: UserPluginConnectionSettings | null | undefined): string {
  if (settings?.name?.trim()) return settings.name.trim();
  return getPluginManifest(pluginSlug)?.name ?? pluginSlug;
}

function connectorKind(pluginSlug: string, connectorId: string): PluginConnectionKind {
  const fromCatalog = getConnectorManifest(pluginSlug, connectorId)?.kind;
  if (fromCatalog) return fromCatalog;
  return 'readable_calendar';
}

function settingsOf(row: ConnectionRow): UserPluginConnectionSettings {
  return row.settings ?? {};
}

function enabledCapabilitiesOf(settings: UserPluginConnectionSettings, source?: 'catalog' | 'custom'): string[] {
  if (Array.isArray(settings.enabledCapabilities)) {
    return settings.enabledCapabilities.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  // Legacy catalog rows may omit the array. Custom servers only keep availability when it was explicitly on.
  if (source === 'custom') return settings.availability === true ? ['availability'] : [];
  return settings.availability === false ? [] : ['availability'];
}

function nameFromMcpUrl(url: string): string | undefined {
  try {
    const host = new URL(url).host;
    return host || undefined;
  } catch {
    return undefined;
  }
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

type DevTestOAuthStateValue = {
  userId: string;
  verifier: string;
  clientId: string;
  tokenEndpoint: string;
  mcpUrl: string;
  redirectUri: string;
  connectionId?: string;
  additional?: boolean;
  kind?: 'dev-test' | 'custom';
  scopes?: string[];
};

async function keepDevTestOAuthState(state: string, value: DevTestOAuthStateValue): Promise<void> {
  await db.insert(schema.verifications).values({
    id: randomUUID(),
    identifier: `${DEV_TEST_STATE_PREFIX}${state}`,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + GOOGLE_STATE_TTL_MS),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function consumeDevTestOAuthState(state: string): Promise<DevTestOAuthStateValue | null> {
  const identifier = `${DEV_TEST_STATE_PREFIX}${state}`;
  const [row] = await db.select().from(schema.verifications).where(eq(schema.verifications.identifier, identifier)).limit(1);
  await db.delete(schema.verifications).where(eq(schema.verifications.identifier, identifier));
  if (!row || row.expiresAt <= new Date()) return null;
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    if (typeof parsed.userId !== 'string' || typeof parsed.verifier !== 'string' || typeof parsed.clientId !== 'string') return null;
    if (typeof parsed.tokenEndpoint !== 'string' || typeof parsed.mcpUrl !== 'string' || typeof parsed.redirectUri !== 'string') return null;
    return {
      userId: parsed.userId,
      verifier: parsed.verifier,
      clientId: parsed.clientId,
      tokenEndpoint: parsed.tokenEndpoint,
      mcpUrl: parsed.mcpUrl,
      redirectUri: parsed.redirectUri,
      connectionId: typeof parsed.connectionId === 'string' ? parsed.connectionId : undefined,
      additional: parsed.additional === true,
      kind: parsed.kind === 'custom' ? 'custom' : 'dev-test',
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : undefined,
    };
  } catch {
    return null;
  }
}

const MCP_PENDING_PREFIX = 'mcp-pending:';
const CUSTOM_MCP_CONNECTOR_ID = 'custom-mcp';

type McpPendingConnect = {
  userId: string;
  mcpUrl: string;
  authType: McpAuthType;
  serverName?: string;
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  suggestions: CustomMcpToolMapping[];
  credentials: string;
  tokenEndpoint?: string;
  clientId?: string;
};

async function keepMcpPending(value: McpPendingConnect): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.verifications).values({
    id,
    identifier: `${MCP_PENDING_PREFIX}${id}`,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + GOOGLE_STATE_TTL_MS),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
}

async function readMcpPending(id: string, userId: string): Promise<McpPendingConnect | null> {
  const identifier = `${MCP_PENDING_PREFIX}${id}`;
  const [row] = await db.select().from(schema.verifications).where(eq(schema.verifications.identifier, identifier)).limit(1);
  if (!row || row.expiresAt <= new Date()) return null;
  try {
    const parsed = JSON.parse(row.value) as McpPendingConnect;
    if (parsed.userId !== userId) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function consumeMcpPending(id: string, userId: string): Promise<McpPendingConnect | null> {
  const pending = await readMcpPending(id, userId);
  await db.delete(schema.verifications).where(eq(schema.verifications.identifier, `${MCP_PENDING_PREFIX}${id}`));
  return pending;
}

function assertCustomMcpEnabled(): void {
  if (!customMcpServersEnabled()) {
    throw new UserPluginError('Custom MCP servers are not enabled in this environment.', 404);
  }
}

export class UserPluginError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
    this.name = 'UserPluginError';
  }
}

export type PluginConnectionKind = 'readable_calendar' | 'booking_link' | 'oauth';
export type PluginConnectionProvider = 'google' | 'ics' | 'caldav' | 'calendly' | 'cal.com' | 'mcp' | 'other';

export interface PluginConnectionPublic {
  id: string;
  userId: string;
  pluginSlug: string;
  connectorId: string;
  accountEmail: string | null;
  providerAccountId: string;
  name: string;
  kind: PluginConnectionKind;
  provider: PluginConnectionProvider;
  status: UserPluginConnectionStatus;
  consentScope: string;
  consentGrantedAt: string | null;
  endpointUrl: string;
  authHeader: string | null;
  hasAuthToken: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  availability: boolean;
  enabledCapabilities: string[];
  createdAt: string;
  updatedAt: string;
}

export interface UserPluginPublic {
  id: string;
  userId: string;
  slug: string;
  source: 'catalog' | 'custom';
  customManifest: UserPluginCustomManifest | null;
  enabled: boolean;
  settings: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
  connections: PluginConnectionPublic[];
}

export interface TestPluginConnectionInput {
  tool?: string;
  arguments?: Record<string, unknown>;
}

function toPublic(row: ConnectionRow, pluginSlug: string, source?: 'catalog' | 'custom'): PluginConnectionPublic {
  const settings = settingsOf(row);
  const capSource = source ?? (isCustomPluginSlug(pluginSlug) ? 'custom' : 'catalog');
  const enabledCapabilities = enabledCapabilitiesOf(settings, capSource);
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
    availability: enabledCapabilities.includes('availability'),
    enabledCapabilities,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPluginPublic(plugin: PluginRow, connections: ConnectionRow[]): UserPluginPublic {
  return {
    id: plugin.id,
    userId: plugin.userId,
    slug: plugin.pluginSlug,
    source: plugin.source,
    customManifest: plugin.customManifest ?? null,
    enabled: plugin.enabled,
    settings: plugin.settings ?? {},
    addedAt: plugin.addedAt.toISOString(),
    updatedAt: plugin.updatedAt.toISOString(),
    connections: connections
      .slice()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((row) => toPublic(row, plugin.pluginSlug, plugin.source)),
  };
}


function assertCatalogSlug(slug: string): PluginSlug {
  if (isPluginSlug(slug)) return slug;
  throw new UserPluginError('Unknown plugin.');
}

function assertUserPluginSlug(slug: string): string {
  if (isUserPluginSlug(slug)) return slug;
  throw new UserPluginError('Unknown plugin.');
}

async function upsertUserPlugin(userId: string, pluginSlug: string): Promise<PluginRow> {
  assertCatalogSlug(pluginSlug);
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
      source: 'catalog',
      customManifest: null,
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
  if (!again) throw new UserPluginError('Could not add plugin', 500);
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


function pluginRowMatchesCapabilities(plugin: PluginRow, capabilities: string[], match: 'any' | 'all' = 'any'): boolean {
  if (capabilities.length === 0) return true;
  if (plugin.source === 'custom') {
    const listed = plugin.customManifest?.capabilities ?? [];
    return match === 'all'
      ? capabilities.every((capability) => listed.includes(capability))
      : capabilities.some((capability) => listed.includes(capability));
  }
  const manifest = getPluginManifest(plugin.pluginSlug);
  return manifest ? pluginMatchesCapabilities(manifest, capabilities, match) : false;
}

function connectionOffersAvailability(plugin: PluginRow, connection: ConnectionRow): boolean {
  if (plugin.source === 'custom') {
    const mapping = (plugin.customManifest?.mappings ?? []).find((item) => item.capability === 'availability');
    return Boolean(mapping) && customManifestHasCapability(plugin.customManifest, 'availability');
  }
  return connectorHasCapability(plugin.pluginSlug, connection.connectorId, 'availability');
}

function availabilityAdapter(connectorId: string): 'google' | 'dev-test' | null {
  if (connectorId === GOOGLE_CONNECTOR_ID) return 'google';
  if (connectorId === DEV_TEST_CONNECTOR_ID) return 'dev-test';
  return null;
}

export const userPluginService = {
  async list(userId: string): Promise<PluginConnectionPublic[]> {
    const rows = await connectionsForUser(userId);
    return rows
      .sort((a, b) => b.connection.createdAt.getTime() - a.connection.createdAt.getTime())
      .map(({ connection, plugin }) => toPublic(connection, plugin.pluginSlug, plugin.source));
  },

  async listPlugins(userId: string, opts?: { capabilities?: string[]; match?: 'any' | 'all' }): Promise<UserPluginPublic[]> {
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
      .filter((plugin) => pluginRowMatchesCapabilities(plugin, opts?.capabilities ?? [], opts?.match ?? 'any'))
      .map((plugin) => toPluginPublic(plugin, byPlugin.get(plugin.id) ?? []));
  },

  async addPlugin(userId: string, slug: string): Promise<UserPluginPublic> {
    if (!isCatalogPluginEnabled(slug)) {
      throw new UserPluginError('This plugin is not available.', 404);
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
    assertUserPluginSlug(slug);
    const now = new Date();
    const [row] = await db
      .update(schema.userPlugins)
      .set({ enabled, updatedAt: now })
      .where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, slug)))
      .returning();
    if (!row) throw new UserPluginError('Plugin not found', 404);
    const connections = await db
      .select()
      .from(schema.userPluginConnections)
      .where(eq(schema.userPluginConnections.userPluginId, row.id));
    return toPluginPublic(row, connections);
  },

  async removePlugin(userId: string, slug: string): Promise<void> {
    assertUserPluginSlug(slug);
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

  async getOwned(userId: string, id: string): Promise<{ connection: ConnectionRow; plugin: PluginRow }> {
    const [row] = await db
      .select({ connection: schema.userPluginConnections, plugin: schema.userPlugins })
      .from(schema.userPluginConnections)
      .innerJoin(schema.userPlugins, eq(schema.userPluginConnections.userPluginId, schema.userPlugins.id))
      .where(and(eq(schema.userPluginConnections.id, id), eq(schema.userPluginConnections.userId, userId)))
      .limit(1);
    if (!row) throw new UserPluginError('Connection not found', 404);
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

  async completeGoogleOAuth(userId: string, refreshToken: string, opts: Omit<GoogleOAuthStateValue, 'userId' | 'verifier'> = {}): Promise<PluginConnectionPublic> {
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
      if (!row) throw new UserPluginError('Could not update Google Calendar connection', 500);
      logger.info('Reauthorized Google Calendar connection', { userId, id: row.id });
      return toPublic(row, plugin.pluginSlug, plugin.source);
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
      if (!row) throw new UserPluginError('Could not update Google Calendar connection', 500);
      logger.info('Updated Google Calendar connection', { userId, id: row.id });
      return toPublic(row, plugin.pluginSlug, plugin.source);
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
    if (!row) throw new UserPluginError('Could not create Google Calendar connection', 500);
    logger.info('Created Google Calendar connection', { userId, id: row.id });
    return toPublic(row, plugin.pluginSlug, plugin.source);
  },

  async startGoogleAuthorization(userId: string, opts: { connectionId?: string; additional?: boolean } = {}): Promise<{ authorizeUrl: string }> {
    if (!googleCalendarConfigured()) {
      throw new UserPluginError('Google Calendar is not configured on this server.', 503);
    }
    if (!isCatalogPluginEnabled(GOOGLE_PLUGIN_SLUG)) {
      throw new UserPluginError('This plugin is not available.', 404);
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

  async finishGoogleAuthorization(code: string, state: string): Promise<PluginConnectionPublic> {
    const stored = await consumeGoogleOAuthState(state);
    if (!stored) {
      throw new UserPluginError('Authorization state was missing or expired', 400);
    }
    const { refreshToken } = await exchangeAuthorizationCode(code, stored.verifier);
    return this.completeGoogleOAuth(stored.userId, refreshToken, {
      connectionId: stored.connectionId,
      providerAccountId: stored.providerAccountId,
      additional: stored.additional,
    });
  },

  async startDevTestAuthorization(userId: string, opts: { additional?: boolean; connectionId?: string } = {}): Promise<{ authorizeUrl: string }> {
    if (!isDevTestVisible()) {
      throw new UserPluginError('This plugin is not available in this environment.', 404);
    }
    if (opts.connectionId) {
      const owned = await this.getOwned(userId, opts.connectionId);
      if (!isDevTestCalendar(owned.plugin.pluginSlug, owned.connection.connectorId)) {
        throw new UserPluginError('Connection not found', 404);
      }
    }
    try {
      const discovered = await discoverDevTestAuthorization();
      const redirectUri = devTestRedirectUri();
      const clientId = await registerDevTestClient(discovered.registrationEndpoint, redirectUri);
      const state = newOAuthState();
      const verifier = newCodeVerifier();
      await keepDevTestOAuthState(state, {
        userId,
        verifier,
        clientId,
        tokenEndpoint: discovered.tokenEndpoint,
        mcpUrl: discovered.mcpUrl,
        redirectUri,
        connectionId: opts.connectionId,
        additional: opts.additional === true,
        kind: 'dev-test',
      });
      return {
        authorizeUrl: buildDevTestAuthorizeUrl({
          authorizationEndpoint: discovered.authorizationEndpoint,
          clientId,
          redirectUri,
          state,
          verifier,
          resource: discovered.mcpUrl,
        }),
      };
    } catch (err) {
      if (err instanceof UserPluginError) throw err;
      throw new UserPluginError(
        err instanceof Error ? err.message : 'The Dev Test Calendar server could not be reached. Start it with scripts/dev-calendar-mcp.sh.',
        503,
      );
    }
  },

  async finishMcpOAuthCallback(code: string, state: string): Promise<{ kind: 'dev-test'; connection: PluginConnectionPublic } | { kind: 'custom'; name: string; toolCount: number }> {
    const stored = await consumeDevTestOAuthState(state);
    if (!stored) {
      throw new UserPluginError('Authorization state was missing or expired', 400, 'expired');
    }
    if (stored.kind === 'custom') {
      const tokens = await this.exchangeAndValidateCustom(stored, code);
      const listed = await listMcpTools(stored.mcpUrl, { token: tokens.accessToken });
      const credentials = encryptSecret(serializeMcpTokens(tokens));
      if (stored.connectionId) {
        const plugin = await this.refreshCustomMcpConnection(stored.userId, stored.connectionId, {
          credentials,
          mcpUrl: stored.mcpUrl,
          tools: listed.tools,
        });
        return {
          kind: 'custom',
          name: plugin.customManifest?.name ?? listed.serverName ?? 'custom mcp server',
          toolCount: listed.tools.length,
        };
      }
      const pendingId = await keepMcpPending({
        userId: stored.userId,
        mcpUrl: stored.mcpUrl,
        authType: 'mcp_oauth',
        serverName: listed.serverName,
        tools: listed.tools,
        suggestions: [],
        credentials,
        tokenEndpoint: tokens.tokenEndpoint,
        clientId: tokens.clientId,
      });
      const { plugin } = await this.completeCustomMcp(stored.userId, pendingId, { name: listed.serverName, mappings: [] });
      return {
        kind: 'custom',
        name: plugin.customManifest?.name ?? listed.serverName ?? 'custom mcp server',
        toolCount: listed.tools.length,
      };
    }
    const connection = await this.finishDevTestAuthorization(code, state, stored);
    return { kind: 'dev-test', connection };
  },

  async finishDevTestAuthorization(code: string, state: string, already?: DevTestOAuthStateValue): Promise<PluginConnectionPublic> {
    const stored = already ?? await consumeDevTestOAuthState(state);
    if (!stored) {
      throw new UserPluginError('Authorization state was missing or expired', 400, 'expired');
    }
    try {
      const { accessToken } = await exchangeDevTestCode({
        tokenEndpoint: stored.tokenEndpoint,
        clientId: stored.clientId,
        redirectUri: stored.redirectUri,
        code,
        verifier: stored.verifier,
      });
      const range = availabilityWindow();
      const validated = await validateAvailabilityTool(stored.mcpUrl, accessToken, {
        start: range.start,
        end: range.end,
        timezone: 'America/Chicago',
      });
      return this.completeDevTestOAuth(stored.userId, accessToken, stored.mcpUrl, validated.tool, {
        connectionId: stored.connectionId,
        additional: stored.additional,
      });
    } catch (err) {
      if (err instanceof UserPluginError) throw err;
      throw new UserPluginError(
        err instanceof Error ? err.message : 'The calendar could not be validated.',
        400,
        'invalid',
      );
    }
  },

  async completeDevTestOAuth(
    userId: string,
    accessToken: string,
    mcpUrl: string,
    tool: string,
    opts: { connectionId?: string; additional?: boolean } = {},
  ): Promise<PluginConnectionPublic> {
    const plugin = await upsertUserPlugin(userId, DEV_TEST_PLUGIN_SLUG);
    const now = new Date();
    const credentials = encryptSecret(accessToken);
    const baseSettings = {
      availability: true,
      lastError: null,
      name: getPluginManifest(DEV_TEST_PLUGIN_SLUG)?.name,
      consentScope: DEFAULT_CONSENT_SCOPE,
      endpointUrl: mcpUrl,
      availabilityTool: tool || DEV_TEST_AVAILABILITY_TOOL,
    };
    if (opts.connectionId) {
      const owned = await this.getOwned(userId, opts.connectionId);
      if (!isDevTestCalendar(owned.plugin.pluginSlug, owned.connection.connectorId)) {
        throw new UserPluginError('Connection not found', 404);
      }
      const [row] = await db
        .update(schema.userPluginConnections)
        .set({
          credentials,
          status: 'connected',
          settings: { ...settingsOf(owned.connection), ...baseSettings },
          updatedAt: now,
        })
        .where(eq(schema.userPluginConnections.id, owned.connection.id))
        .returning();
      if (!row) throw new UserPluginError('Could not update Dev Test Calendar connection', 500);
      return toPublic(row, plugin.pluginSlug, plugin.source);
    }
    const existing = await db
      .select()
      .from(schema.userPluginConnections)
      .where(and(
        eq(schema.userPluginConnections.userId, userId),
        eq(schema.userPluginConnections.connectorId, DEV_TEST_CONNECTOR_ID),
      ));
    if (!opts.additional && existing[0]) {
      const [row] = await db
        .update(schema.userPluginConnections)
        .set({
          credentials,
          status: 'connected',
          settings: { ...settingsOf(existing[0]), ...baseSettings },
          updatedAt: now,
        })
        .where(eq(schema.userPluginConnections.id, existing[0].id))
        .returning();
      if (!row) throw new UserPluginError('Could not update Dev Test Calendar connection', 500);
      return toPublic(row, plugin.pluginSlug, plugin.source);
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
        credentials,
        scopes: ['availability'],
        settings: baseSettings,
        status: 'connected',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new UserPluginError('Could not create Dev Test Calendar connection', 500);
    logger.info('Created Dev Test Calendar connection', { userId, id: row.id });
    return toPublic(row, plugin.pluginSlug, plugin.source);
  },


  async updateConnectionSettings(userId: string, id: string, input: { availability?: boolean; name?: string; enabledCapabilities?: string[] }): Promise<PluginConnectionPublic> {
    if (input.availability === undefined && input.name === undefined && input.enabledCapabilities === undefined) {
      throw new UserPluginError('No settings to update.');
    }
    const { connection, plugin } = await this.getOwned(userId, id);
    const settings: UserPluginConnectionSettings = { ...settingsOf(connection) };
    if (input.enabledCapabilities !== undefined) {
      settings.enabledCapabilities = [...new Set(input.enabledCapabilities.map((item) => item.trim()).filter(Boolean))];
      settings.availability = settings.enabledCapabilities.includes('availability');
    } else if (input.availability !== undefined) {
      const current = enabledCapabilitiesOf(settings, plugin.source);
      settings.enabledCapabilities = input.availability
        ? [...new Set([...current, 'availability'])]
        : current.filter((item) => item !== 'availability');
      settings.availability = input.availability;
    }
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
    if (!row) throw new UserPluginError('Could not update connection settings', 500);
    return toPublic(row, plugin.pluginSlug, plugin.source);
  },

  async test(userId: string, id: string, _input: TestPluginConnectionInput = {}) {
    const { connection, plugin } = await this.getOwned(userId, id);
    try {
      if (plugin.source === 'custom' || connection.connectorId === CUSTOM_MCP_CONNECTOR_ID) {
        const mcpUrl = plugin.customManifest?.endpointUrl || settingsOf(connection).endpointUrl;
        if (!mcpUrl) throw new UserPluginError('This connection cannot be tested.', 400);
        const secret = connection.credentials ? decryptSecret(connection.credentials) : '';
        const token = this.accessTokenFromSecret(secret);
        const listed = await listMcpTools(mcpUrl, token ? { token, header: this.authHeaderFromSecret(secret) } : undefined);
        await this.markStatus(connection.id, 'connected', null);
        return {
          connection: await this.publicById(connection.id),
          tools: listed.tools.map((tool) => ({ name: tool.name, description: tool.description })),
          call: null,
        };
      }
      if (availabilityAdapter(connection.connectorId) === 'google') {
        await this.readGoogleAvailability(connection, defaultAvailabilityArgs());
        await this.markStatus(connection.id, 'connected', null);
        return {
          connection: await this.publicById(connection.id),
          tools: [{ name: 'freebusy.query', description: 'Google Calendar free/busy (on demand, not stored)' }],
          call: { tool: 'freebusy.query', isError: false, text: 'Free/busy query succeeded. Times were not stored.', raw: null },
        };
      }
      if (availabilityAdapter(connection.connectorId) === 'dev-test') {
        await this.readDevTestAvailability(connection, defaultAvailabilityArgs());
        await this.markStatus(connection.id, 'connected', null);
        const tool = settingsOf(connection).availabilityTool || DEV_TEST_AVAILABILITY_TOOL;
        return {
          connection: await this.publicById(connection.id),
          tools: [{ name: tool, description: 'Dev test free/busy (on demand, not stored)' }],
          call: { tool, isError: false, text: 'Free/busy query succeeded. Times were not stored.', raw: null },
        };
      }
      throw new UserPluginError('This connection cannot be tested.', 400);
    } catch (err) {
      await this.markStatus(connection.id, 'error', sanitizedConnectionError(err));
      if (err instanceof UserPluginError) throw err;
      throw new UserPluginError('The calendar could not be reached or tested.', 502);
    }
  },

  async getAvailability(userId: string, window?: { start?: string; end?: string }) {
    const rows = await connectionsForUser(userId);
    const connected = rows.filter(({ connection, plugin }) => (
      plugin.enabled
      && enabledCapabilitiesOf(settingsOf(connection), plugin.source).includes('availability')
      && (connection.status === 'connected' || connection.status === 'pending')
      && connectionOffersAvailability(plugin, connection)
    ));
    const results = [];
    for (const { connection, plugin } of connected) {
      const name = plugin.customManifest?.name?.trim() || displayName(plugin.pluginSlug, settingsOf(connection));
      try {
        const adapter = availabilityAdapter(connection.connectorId);
        if (adapter === 'google') {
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
        if (adapter === 'dev-test') {
          const data = await this.readDevTestAvailability(connection, defaultAvailabilityArgs(window));
          results.push({
            connectionId: connection.id,
            name,
            provider: publisherProvider(plugin.pluginSlug),
            tool: settingsOf(connection).availabilityTool || DEV_TEST_AVAILABILITY_TOOL,
            isError: false,
            data,
          });
          continue;
        }
        if (plugin.source === 'custom') {
          const mapping = (plugin.customManifest?.mappings ?? []).find((item) => item.capability === 'availability');
          if (!mapping) continue;
          const data = await this.readCustomMcpAvailability(plugin, connection, defaultAvailabilityArgs(window));
          results.push({
            connectionId: connection.id,
            name,
            provider: 'other',
            tool: mapping?.tool || 'custom',
            isError: false,
            data,
          });
          continue;
        }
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

  async publicById(id: string): Promise<PluginConnectionPublic> {
    const [row] = await db
      .select({ connection: schema.userPluginConnections, plugin: schema.userPlugins })
      .from(schema.userPluginConnections)
      .innerJoin(schema.userPlugins, eq(schema.userPluginConnections.userPluginId, schema.userPlugins.id))
      .where(eq(schema.userPluginConnections.id, id))
      .limit(1);
    if (!row) throw new UserPluginError('Connection not found', 404);
    return toPublic(row.connection, row.plugin.pluginSlug, row.plugin.source);
  },

  async readGoogleAvailability(row: ConnectionRow, window: Record<string, unknown>) {
    if (!googleCalendarConfigured()) {
      throw new UserPluginError('Google Calendar is not configured on this server.', 503);
    }
    if (!row.credentials) {
      throw new UserPluginError('Google Calendar is not connected.', 409);
    }
    const accessToken = await accessTokenFromRefresh(decryptSecret(row.credentials));
    const range = availabilityWindow({ start: window.start as string | undefined, end: window.end as string | undefined });
    const result = await queryPrimaryFreeBusy(accessToken, range);
    return { busy: result.busy, timeZone: result.timeZone };
  },

  async exchangeAndValidateCustom(stored: DevTestOAuthStateValue, code: string): Promise<McpTokenSet> {
    try {
      return await exchangeMcpCode({
        tokenEndpoint: stored.tokenEndpoint,
        clientId: stored.clientId,
        redirectUri: stored.redirectUri,
        code,
        verifier: stored.verifier,
      });
    } catch (err) {
      throw new UserPluginError(
        err instanceof Error ? err.message : 'Token exchange failed.',
        400,
        'invalid',
      );
    }
  },

  async probeCustomMcp(_userId: string, url: string): Promise<{ url: string; authType: McpAuthType }> {
    assertCustomMcpEnabled();
    try {
      const probe = await probeMcpServer(url);
      return { url: probe.url, authType: probe.authType };
    } catch (err) {
      throw new UserPluginError(err instanceof Error ? err.message : 'Could not reach that server.', 400);
    }
  },

  async startCustomMcpAuthorization(userId: string, input: string | { url?: string; connectionId?: string }): Promise<{ authorizeUrl: string }> {
    assertCustomMcpEnabled();
    const opts = typeof input === 'string' ? { url: input } : input;
    let url = opts.url?.trim();
    if (opts.connectionId) {
      const owned = await this.getOwned(userId, opts.connectionId);
      if (owned.plugin.source !== 'custom' && owned.connection.connectorId !== CUSTOM_MCP_CONNECTOR_ID) {
        throw new UserPluginError('This connection cannot be re-authorized that way.', 400);
      }
      url = owned.plugin.customManifest?.endpointUrl?.trim() || settingsOf(owned.connection).endpointUrl?.trim() || url;
      const authType = owned.plugin.customManifest?.authType;
      if (authType && authType !== 'mcp_oauth') {
        throw new UserPluginError('This server does not use MCP authorization.', 400);
      }
    }
    if (!url) throw new UserPluginError('The server URL is missing.', 400);
    try {
      const probe = await probeMcpServer(url);
      if (probe.authType !== 'mcp_oauth') {
        throw new UserPluginError('This server does not advertise MCP OAuth.', 400);
      }
      const discovered = await discoverMcpOAuth(probe.url, probe.resourceMetadataUrl);
      const redirectUri = mcpOAuthRedirectUri();
      const clientId = await registerPublicClient(discovered.registrationEndpoint, redirectUri, discovered.scopes);
      const state = newOAuthState();
      const verifier = newCodeVerifier();
      await keepDevTestOAuthState(state, {
        userId,
        verifier,
        clientId,
        tokenEndpoint: discovered.tokenEndpoint,
        mcpUrl: discovered.mcpUrl,
        redirectUri,
        kind: 'custom',
        connectionId: opts.connectionId,
        scopes: discovered.scopes,
      });
      return {
        authorizeUrl: buildMcpAuthorizeUrl({
          authorizationEndpoint: discovered.authorizationEndpoint,
          clientId,
          redirectUri,
          state,
          verifier,
          resource: discovered.resource || discovered.mcpUrl,
          scopes: discovered.scopes,
        }),
      };
    } catch (err) {
      if (err instanceof UserPluginError) throw err;
      throw new UserPluginError(err instanceof Error ? err.message : 'Could not start authorization.', 503);
    }
  },

  async refreshCustomMcpConnection(
    userId: string,
    connectionId: string,
    input: {
      credentials: string;
      mcpUrl: string;
      tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    },
  ): Promise<UserPluginPublic> {
    const { connection, plugin } = await this.getOwned(userId, connectionId);
    if (plugin.source !== 'custom' && connection.connectorId !== CUSTOM_MCP_CONNECTOR_ID) {
      throw new UserPluginError('This connection cannot be re-authorized that way.', 400);
    }
    const now = new Date();
    const settings: UserPluginConnectionSettings = {
      ...settingsOf(connection),
      lastError: null,
      lastTestedAt: now.toISOString(),
      endpointUrl: input.mcpUrl || settingsOf(connection).endpointUrl,
    };
    const [row] = await db
      .update(schema.userPluginConnections)
      .set({
        credentials: input.credentials,
        status: 'connected',
        settings,
        updatedAt: now,
      })
      .where(and(eq(schema.userPluginConnections.id, connection.id), eq(schema.userPluginConnections.userId, userId)))
      .returning();
    if (!row) throw new UserPluginError('Could not update the connection.', 500);

    let pluginRow = plugin;
    if (plugin.customManifest) {
      const manifest = {
        ...plugin.customManifest,
        endpointUrl: input.mcpUrl || plugin.customManifest.endpointUrl,
        tools: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      };
      const [updated] = await db
        .update(schema.userPlugins)
        .set({ customManifest: manifest, updatedAt: now })
        .where(eq(schema.userPlugins.id, plugin.id))
        .returning();
      if (updated) pluginRow = updated;
    }
    logger.info('Re-authorized custom MCP connection', { userId, connectionId });
    return toPluginPublic(pluginRow, [row]);
  },

  async startCustomMcpWithSecret(userId: string, url: string, secret?: string, header?: string): Promise<{ plugin: UserPluginPublic }> {

    assertCustomMcpEnabled();
    const target = assertMcpServerUrl(url);
    const auth = secret?.trim() ? { token: secret.trim(), header: header?.trim() || 'Authorization' } : undefined;
    try {
      const listed = await listMcpTools(target, auth);
      const credentials = encryptSecret(JSON.stringify({ api_key: secret?.trim() || null, header: header?.trim() || null }));
      const pendingId = await keepMcpPending({
        userId,
        mcpUrl: target,
        authType: secret?.trim() ? 'api_key' : 'none',
        serverName: listed.serverName,
        tools: listed.tools,
        suggestions: [],
        credentials,
      });
      return this.completeCustomMcp(userId, pendingId, { name: listed.serverName, mappings: [] });
    } catch (err) {
      if (err instanceof UserPluginError) throw err;
      throw new UserPluginError(err instanceof Error ? err.message : 'Could not list tools on that server.', 400);
    }
  },

  async getCustomMcpPending(userId: string, pendingId: string): Promise<{ pendingId: string; url: string; authType: McpAuthType; name?: string; tools: McpPendingConnect['tools']; suggestions: CustomMcpToolMapping[] }> {
    assertCustomMcpEnabled();
    const pending = await readMcpPending(pendingId, userId);
    if (!pending) throw new UserPluginError('This setup session expired. Start again.', 400, 'expired');
    return {
      pendingId,
      url: pending.mcpUrl,
      authType: pending.authType,
      name: pending.serverName,
      tools: pending.tools,
      suggestions: pending.suggestions,
    };
  },

  async completeCustomMcp(userId: string, pendingId: string, input: { name?: string; mappings?: CustomMcpToolMapping[] } = {}): Promise<{ plugin: UserPluginPublic }> {
    assertCustomMcpEnabled();
    const pending = await consumeMcpPending(pendingId, userId);
    if (!pending) throw new UserPluginError('This setup session expired. Nothing was connected.', 400, 'expired');
    const mappings = input.mappings ?? [];
    const availability = mappings.find((mapping) => mapping.capability === 'availability');
    if (availability) {
      await this.testCustomMapping(pending, availability);
    }
    const name = (input.name?.trim() || pending.serverName || nameFromMcpUrl(pending.mcpUrl) || 'custom mcp server').slice(0, 120);
    let slug = generateCustomPluginSlug();
    for (let i = 0; i < 5; i += 1) {
      const [clash] = await db.select({ id: schema.userPlugins.id }).from(schema.userPlugins).where(and(eq(schema.userPlugins.userId, userId), eq(schema.userPlugins.pluginSlug, slug))).limit(1);
      if (!clash) break;
      slug = generateCustomPluginSlug();
    }
    const now = new Date();
    const manifest = {
      name,
      endpointUrl: pending.mcpUrl,
      tools: pending.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
      capabilities: [...new Set(mappings.map((mapping) => mapping.capability))],
      authType: pending.authType,
      mappings,
    };
    const [plugin] = await db.insert(schema.userPlugins).values({
      userId,
      pluginSlug: slug,
      source: 'custom',
      customManifest: manifest,
      enabled: true,
      settings: {},
      addedAt: now,
      updatedAt: now,
    }).returning();
    if (!plugin) throw new UserPluginError('Could not add the custom MCP server.', 500);
    const [connection] = await db.insert(schema.userPluginConnections).values({
      userId,
      userPluginId: plugin.id,
      connectorId: CUSTOM_MCP_CONNECTOR_ID,
      providerAccountId: 'primary',
      accountEmail: null,
      credentials: pending.credentials,
      scopes: pending.authType === 'mcp_oauth' ? ['openid', 'profile', 'email', 'offline_access'] : [],
      settings: {
        availability: Boolean(availability),
        enabledCapabilities: [...new Set(mappings.map((mapping) => mapping.capability))],
        lastError: null,
        name,
        consentScope: DEFAULT_CONSENT_SCOPE,
        endpointUrl: pending.mcpUrl,
        availabilityTool: availability?.tool,
      },
      status: 'connected',
      createdAt: now,
      updatedAt: now,
    }).returning();
    if (!connection) throw new UserPluginError('Could not save the connection.', 500);
    logger.info('Created custom MCP connection', { userId, slug });
    return { plugin: toPluginPublic(plugin, [connection]) };
  },

  async testCustomMapping(pending: McpPendingConnect, mapping: CustomMcpToolMapping): Promise<void> {
    const secret = decryptSecret(pending.credentials);
    const accessToken = this.accessTokenFromSecret(secret);
    const range = availabilityWindow();
    const args = mappedToolArguments(mapping, { start: range.start, end: range.end, timezone: 'America/Chicago' });
    const call = await callMcpTool(pending.mcpUrl, { token: accessToken, header: this.authHeaderFromSecret(secret) }, mapping.tool, args);
    if (call.isError) throw new UserPluginError('The selected tool failed its test call. Nothing was connected.', 400, 'invalid');
    let payload: unknown = call.text;
    try { payload = JSON.parse(call.text); } catch { /* already text */ }
    const parsed = readBusyBlocks(payload, mapping.output?.busyPath ?? 'busy');
    if (!parsed) throw new UserPluginError('The selected tool did not return busy blocks. Nothing was connected.', 400, 'invalid');
  },

  accessTokenFromSecret(secret: string): string | undefined {
    try {
      const parsed = JSON.parse(secret) as { api_key?: string | null; access_token?: string };
      if (typeof parsed.access_token === 'string') return parsed.access_token;
      if (typeof parsed.api_key === 'string' && parsed.api_key) return parsed.api_key;
    } catch {
      return secret;
    }
    const tokens = parseMcpTokens(secret);
    return 'accessToken' in tokens ? tokens.accessToken : undefined;
  },

  authHeaderFromSecret(secret: string): string | undefined {
    try {
      const parsed = JSON.parse(secret) as { header?: string | null };
      return parsed.header || undefined;
    } catch {
      return undefined;
    }
  },

  async readCustomMcpAvailability(plugin: PluginRow, row: ConnectionRow, window: Record<string, unknown>) {
    const mapping = (plugin.customManifest?.mappings ?? []).find((item) => item.capability === 'availability');
    if (!mapping) throw new UserPluginError('This server has no availability tool mapping.', 409);
    if (!row.credentials) throw new UserPluginError('This server is not connected.', 409);
    const secret = decryptSecret(row.credentials);
    const mcpUrl = plugin.customManifest?.endpointUrl || settingsOf(row).endpointUrl;
    if (!mcpUrl) throw new UserPluginError('This server has no endpoint.', 409);
    const range = availabilityWindow({ start: window.start as string | undefined, end: window.end as string | undefined });
    const args = mappedToolArguments(mapping, { start: range.start, end: range.end, timezone: 'America/Chicago' });
    const run = async (token: string | undefined, header?: string) => {
      const call = await callMcpTool(mcpUrl, { token, header }, mapping.tool, args);
      if (call.isError) throw new Error('tool error');
      let payload: unknown = call.text;
      try { payload = JSON.parse(call.text); } catch { /* keep text */ }
      const parsed = readBusyBlocks(payload, mapping.output?.busyPath ?? 'busy');
      if (!parsed) throw new Error('invalid tool output');
      return parsed;
    };
    try {
      return await run(this.accessTokenFromSecret(secret), this.authHeaderFromSecret(secret));
    } catch {
      const tokens = parseMcpTokens(secret);
      if (!('refreshToken' in tokens) || !tokens.refreshToken || !tokens.tokenEndpoint) {
        throw new UserPluginError('The calendar could not be reached or tested.', 502);
      }
      try {
        const refreshed = await refreshMcpToken(tokens as McpTokenSet);
        await db.update(schema.userPluginConnections).set({
          credentials: encryptSecret(serializeMcpTokens(refreshed)),
          updatedAt: new Date(),
        }).where(eq(schema.userPluginConnections.id, row.id));
        return await run(refreshed.accessToken);
      } catch {
        throw new UserPluginError('The calendar could not be reached or tested.', 502);
      }
    }
  },

  async readDevTestAvailability(row: ConnectionRow, window: Record<string, unknown>) {
    if (!row.credentials) {
      throw new UserPluginError('Dev Test Calendar is not connected.', 409);
    }
    const settings = settingsOf(row);
    const mcpUrl = settings.endpointUrl || devTestMcpUrl();
    const tool = settings.availabilityTool || DEV_TEST_AVAILABILITY_TOOL;
    const accessToken = decryptSecret(row.credentials);
    const range = availabilityWindow({ start: window.start as string | undefined, end: window.end as string | undefined });
    const call = await callMcpTool(mcpUrl, { token: accessToken }, tool, {
      start: range.start,
      end: range.end,
      timezone: 'America/Chicago',
    });
    if (call.isError) throw new UserPluginError('The calendar could not be reached or tested.', 502);
    const data = parseAvailabilityToolResult(call.text);
    if (!data) throw new UserPluginError('The availability tool did not return busy blocks.', 502);
    return data;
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
      throw new UserPluginError('Connect a calendar first to suggest times.', 409);
    }
    return { slots, timeZone, text: suggestedTimesText(slots), connectionNames };
  },
};

export function defaultAvailabilityArgs(window?: { start?: string; end?: string }): Record<string, unknown> {
  const start = window?.start ?? new Date().toISOString();
  const end = window?.end ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  return { start, end, timeMin: start, timeMax: end };
}

