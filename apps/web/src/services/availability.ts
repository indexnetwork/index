import { useAuthenticatedAPI } from '../lib/api';

export type PluginConnectionKind = 'readable_calendar' | 'booking_link' | 'oauth';
export type PluginConnectionProvider = 'google' | 'ics' | 'caldav' | 'calendly' | 'cal.com' | 'mcp' | 'other';
export type PluginConnectionStatus = 'pending' | 'connected' | 'error';

export interface PluginConnection {
  id: string;
  userId: string;
  pluginSlug?: string;
  connectorId?: string;
  accountEmail?: string | null;
  providerAccountId?: string;
  name: string;
  kind: PluginConnectionKind;
  provider: PluginConnectionProvider;
  status: PluginConnectionStatus;
  consentScope: string;
  consentGrantedAt: string | null;
  endpointUrl: string;
  authHeader: string | null;
  hasAuthToken: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  availability?: boolean;
  enabledCapabilities?: string[];
  disabledTools?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface AvailabilityTestResult {
  connection: PluginConnection;
  tools: McpToolInfo[];
  call: { tool: string; isError: boolean; text: string; raw: unknown } | null;
}

export interface GoogleCalendarStatus {
  configured: boolean;
  redirectUri: string;
  scope: string;
}

export interface CatalogPlugin {
  slug: string;
  name: string;
  publisher: string;
  description: string;
  icon: string;
  version: string;
  tags?: string[];
  connectable?: boolean;
  reason?: 'oauth_unavailable';
  dev?: boolean;
  connectors: Array<{ id: string; kind: string; scopes: string[]; capabilities?: string[] }>;
}

export interface UserPlugin {
  id: string;
  userId: string;
  slug: string;
  source?: 'catalog' | 'custom';
  customManifest?: Record<string, unknown> | null;
  enabled: boolean;
  settings: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
  connections: PluginConnection[];
}

export type CapabilityListOpts = {
  query?: string;
  capability?: string | string[];
  capabilities?: string[];
  match?: 'any' | 'all';
};

function pluginListQuery(opts?: CapabilityListOpts): string {
  const params = new URLSearchParams();
  const query = opts?.query?.trim();
  if (query) params.set('q', query);
  const capabilities = [
    ...(opts?.capabilities ?? []),
    ...(Array.isArray(opts?.capability) ? opts.capability : opts?.capability ? [opts.capability] : []),
  ].flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
  if (capabilities.length > 0) params.set('capability', [...new Set(capabilities)].join(','));
  if (opts?.match) params.set('match', opts.match);
  const suffix = params.toString();
  return suffix ? `?${suffix}` : '';
}

export type CustomMcpToolMapping = {
  capability: string;
  tool: string;
  args: Record<string, string>;
  timezone?: string;
  output?: { busyPath?: string };
};

export interface CustomMcpPending {
  pendingId: string;
  url?: string;
  authType?: 'mcp_oauth' | 'api_key' | 'none';
  name?: string;
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  suggestions: CustomMcpToolMapping[];
}

export const createAvailabilityService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  list: async (): Promise<PluginConnection[]> => {
    const response = await api.get<{ connections?: PluginConnection[] }>('/users/me/plugins/connections');
    return Array.isArray(response.connections) ? response.connections : [];
  },

  googleStatus: async (): Promise<GoogleCalendarStatus> => {
    return api.get<GoogleCalendarStatus>('/availability/google/status');
  },

  startGoogle: async (opts?: { connectionId?: string; additional?: boolean }): Promise<{ authorizeUrl: string }> => {
    return api.post<{ authorizeUrl: string }>('/availability/google/start', { consent: true, ...opts });
  },

  updateConnection: async (id: string, body: { availability?: boolean; name?: string; disabledTools?: string[] }): Promise<PluginConnection> => {
    const response = await api.patch<{ connection: PluginConnection }>(`/users/me/plugins/connections/${id}`, body);
    return response.connection;
  },

  listCatalog: async (queryOrOpts?: string | CapabilityListOpts): Promise<{ plugins: CatalogPlugin[]; customMcpServersEnabled: boolean }> => {
    const opts = typeof queryOrOpts === 'string' ? { query: queryOrOpts } : queryOrOpts;
    const response = await api.get<{ plugins?: CatalogPlugin[]; customMcpServersEnabled?: boolean }>(`/integrations/plugins${pluginListQuery(opts)}`);
    return {
      plugins: Array.isArray(response.plugins) ? response.plugins : [],
      customMcpServersEnabled: !!response.customMcpServersEnabled,
    };
  },

  test: async (id: string, body?: { tool?: string; arguments?: Record<string, unknown> }): Promise<AvailabilityTestResult> => {
    return api.post<AvailabilityTestResult>(`/users/me/plugins/connections/${id}/test`, body ?? {});
  },

  remove: async (id: string): Promise<void> => {
    await api.delete<void>(`/users/me/plugins/connections/${id}`);
  },

  listPlugins: async (opts?: CapabilityListOpts): Promise<UserPlugin[]> => {
    const response = await api.get<{ plugins?: UserPlugin[] }>(`/users/me/plugins${pluginListQuery(opts)}`);
    return Array.isArray(response.plugins) ? response.plugins : [];
  },

  addPlugin: async (slug: string): Promise<UserPlugin> => {
    const response = await api.post<{ plugin: UserPlugin }>('/users/me/plugins', { slug });
    return response.plugin;
  },

  connectPlugin: async (slug: string, opts?: { additional?: boolean; connectionId?: string }): Promise<PluginConnection> => {
    const response = await api.post<{ connection: PluginConnection }>(`/users/me/plugins/${slug}/connections`, opts ?? {});
    return response.connection;
  },

  setPluginEnabled: async (slug: string, enabled: boolean): Promise<UserPlugin> => {
    const response = await api.patch<{ plugin: UserPlugin }>(`/users/me/plugins/${slug}`, { enabled });
    return response.plugin;
  },

  removePlugin: async (slug: string): Promise<void> => {
    await api.delete<void>(`/users/me/plugins/${slug}`);
  },

  startDevTest: async (opts?: { additional?: boolean; connectionId?: string }): Promise<{ authorizeUrl: string }> => {
    return api.post<{ authorizeUrl: string }>('/users/me/plugins/dev-test-calendar/connections', opts ?? {});
  },

  probeCustomMcp: async (url: string): Promise<{ url: string; authType: 'mcp_oauth' | 'api_key' | 'none' }> => {
    return api.post<{ url: string; authType: 'mcp_oauth' | 'api_key' | 'none' }>('/users/me/plugins/custom/probe', { url });
  },

  startCustomMcp: async (input: string | { url?: string; connectionId?: string }): Promise<{ authorizeUrl: string }> => {
    const body = typeof input === 'string' ? { url: input } : input;
    return api.post<{ authorizeUrl: string }>('/users/me/plugins/custom/start', body);
  },

  startCustomMcpSecret: async (input: { url: string; apiKey?: string; authHeader?: string }): Promise<{ plugin: UserPlugin }> => {
    return api.post<{ plugin: UserPlugin }>('/users/me/plugins/custom/secret', input);
  },

  getCustomMcpPending: async (pendingId: string): Promise<CustomMcpPending> => {
    return api.get<CustomMcpPending>(`/users/me/plugins/custom/pending/${pendingId}`);
  },

  completeCustomMcp: async (input: { pendingId: string; name?: string; mappings: CustomMcpToolMapping[] }): Promise<{ plugin: UserPlugin }> => {
    return api.post<{ plugin: UserPlugin }>('/users/me/plugins/custom/complete', input);
  },
});
