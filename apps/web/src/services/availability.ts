import { useAuthenticatedAPI } from '../lib/api';

export type AvailabilityKind = 'readable_calendar' | 'booking_link' | 'oauth';
export type AvailabilityProvider = 'google' | 'ics' | 'caldav' | 'calendly' | 'cal.com' | 'mcp' | 'other';
export type AvailabilityStatus = 'pending' | 'connected' | 'error';

export interface AvailabilityConnection {
  id: string;
  userId: string;
  pluginSlug?: string;
  connectorId?: string;
  accountEmail?: string | null;
  providerAccountId?: string;
  name: string;
  kind: AvailabilityKind;
  provider: AvailabilityProvider;
  status: AvailabilityStatus;
  consentScope: string;
  consentGrantedAt: string | null;
  endpointUrl: string;
  authHeader: string | null;
  hasAuthToken: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  availability?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface AvailabilityTestResult {
  connection: AvailabilityConnection;
  tools: McpToolInfo[];
  call: { tool: string; isError: boolean; text: string; raw: unknown } | null;
}

export interface CreateAvailabilityConnectionInput {
  name?: string;
  kind?: AvailabilityKind;
  provider?: AvailabilityProvider;
  endpointUrl: string;
  authHeader?: string | null;
  authToken?: string | null;
  consentScope?: string;
  consent: true;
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
  connectors: Array<{ id: string; kind: string; scopes: string[] }>;
}

export interface UserPlugin {
  id: string;
  userId: string;
  slug: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  addedAt: string;
  updatedAt: string;
  connections: AvailabilityConnection[];
}

export const createAvailabilityService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  list: async (): Promise<AvailabilityConnection[]> => {
    const response = await api.get<{ connections?: AvailabilityConnection[] }>('/users/me/availability-connections');
    return Array.isArray(response.connections) ? response.connections : [];
  },

  googleStatus: async (): Promise<GoogleCalendarStatus> => {
    return api.get<GoogleCalendarStatus>('/availability/google/status');
  },

  startGoogle: async (opts?: { connectionId?: string; additional?: boolean }): Promise<{ authorizeUrl: string }> => {
    return api.post<{ authorizeUrl: string }>('/availability/google/start', { consent: true, ...opts });
  },

  updateConnection: async (id: string, body: { availability?: boolean; name?: string }): Promise<AvailabilityConnection> => {
    const response = await api.patch<{ connection: AvailabilityConnection }>(`/users/me/availability-connections/${id}`, body);
    return response.connection;
  },

  listCatalog: async (query?: string): Promise<CatalogPlugin[]> => {
    const suffix = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    const response = await api.get<{ plugins?: CatalogPlugin[] }>(`/integrations/plugins${suffix}`);
    return Array.isArray(response.plugins) ? response.plugins : [];
  },

  create: async (input: CreateAvailabilityConnectionInput): Promise<AvailabilityConnection> => {
    const response = await api.post<{ connection: AvailabilityConnection }>('/users/me/availability-connections', input);
    return response.connection;
  },

  test: async (id: string, body?: { tool?: string; arguments?: Record<string, unknown> }): Promise<AvailabilityTestResult> => {
    return api.post<AvailabilityTestResult>(`/users/me/availability-connections/${id}/test`, body ?? {});
  },

  remove: async (id: string): Promise<void> => {
    await api.delete<void>(`/users/me/availability-connections/${id}`);
  },

  listPlugins: async (): Promise<UserPlugin[]> => {
    const response = await api.get<{ plugins?: UserPlugin[] }>('/users/me/plugins');
    return Array.isArray(response.plugins) ? response.plugins : [];
  },

  addPlugin: async (slug: string): Promise<UserPlugin> => {
    const response = await api.post<{ plugin: UserPlugin }>('/users/me/plugins', { slug });
    return response.plugin;
  },

  connectPlugin: async (slug: string, opts?: { additional?: boolean; connectionId?: string }): Promise<AvailabilityConnection> => {
    const response = await api.post<{ connection: AvailabilityConnection }>(`/users/me/plugins/${slug}/connections`, opts ?? {});
    return response.connection;
  },

  setPluginEnabled: async (slug: string, enabled: boolean): Promise<UserPlugin> => {
    const response = await api.patch<{ plugin: UserPlugin }>(`/users/me/plugins/${slug}`, { enabled });
    return response.plugin;
  },

  removePlugin: async (slug: string): Promise<void> => {
    await api.delete<void>(`/users/me/plugins/${slug}`);
  },
});
