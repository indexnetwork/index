import { useAuthenticatedAPI } from '../lib/api';

export type AvailabilityKind = 'readable_calendar' | 'booking_link' | 'oauth';
export type AvailabilityProvider = 'google' | 'ics' | 'caldav' | 'calendly' | 'cal.com' | 'mcp' | 'other';
export type AvailabilityStatus = 'pending' | 'connected' | 'error';

export interface AvailabilityConnection {
  id: string;
  userId: string;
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

export const createAvailabilityService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  list: async (): Promise<AvailabilityConnection[]> => {
    const response = await api.get<{ connections?: AvailabilityConnection[] }>('/users/me/availability-connections');
    return Array.isArray(response.connections) ? response.connections : [];
  },

  googleStatus: async (): Promise<GoogleCalendarStatus> => {
    return api.get<GoogleCalendarStatus>('/availability/google/status');
  },

  startGoogle: async (): Promise<{ authorizeUrl: string }> => {
    return api.post<{ authorizeUrl: string }>('/availability/google/start', { consent: true });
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
});
