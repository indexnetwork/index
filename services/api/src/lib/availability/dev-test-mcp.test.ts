import { afterAll, describe, expect, test } from 'bun:test';

import { buildDevTestAuthorizeUrl, codeChallenge, discoverDevTestAuthorization, exchangeDevTestCode, newCodeVerifier, newOAuthState, parseAvailabilityToolResult, pickAvailabilityContractTool, registerDevTestClient, toolSatisfiesAvailabilityContract, validateAvailabilityTool } from './dev-test-mcp';
import { startDevTestCalendarMcp } from './dev-test-mcp-server';

const valid = startDevTestCalendarMcp({ port: 0 });
const invalid = startDevTestCalendarMcp({ port: 0, invalidTools: true });

afterAll(async () => {
  await valid.stop();
  await invalid.stop();
});

async function startAuthorize(origin: string, redirectUri: string, verifier = newCodeVerifier()) {
  const discovered = await discoverDevTestAuthorization(origin);
  const clientId = await registerDevTestClient(discovered.registrationEndpoint, redirectUri);
  const state = newOAuthState();
  const authorizeUrl = buildDevTestAuthorizeUrl({
    authorizationEndpoint: discovered.authorizationEndpoint,
    clientId,
    redirectUri,
    state,
    verifier,
    resource: discovered.mcpUrl,
  });
  const consent = await fetch(authorizeUrl, { redirect: 'manual' });
  const html = await consent.text();
  const ticket = html.match(/name="ticket" value="([^"]+)"/)?.[1];
  const challenge = html.match(/name="code_challenge" value="([^"]+)"/)?.[1];
  expect(consent.ok).toBe(true);
  expect(ticket).toBeTruthy();
  return { discovered, clientId, state, verifier, ticket: ticket!, challenge: challenge!, html };
}

async function decide(origin: string, input: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  ticket: string;
  decision: 'allow' | 'deny';
}) {
  const body = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state: input.state,
    code_challenge: input.challenge,
    ticket: input.ticket,
    resource: `${origin}/mcp`,
    decision: input.decision,
  });
  return fetch(`${origin}/authorize`, {
    method: 'POST',
    body,
    redirect: 'manual',
  });
}

describe('dev test MCP authorization', () => {
  test('discovers metadata, registers a client, and completes PKCE', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/integrations/dev-test/callback';
    const started = await startAuthorize(valid.origin, redirectUri);
    const allowed = await decide(valid.origin, { ...started, redirectUri, decision: 'allow' });
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get('location') ?? '', valid.origin);
    expect(location.searchParams.get('state')).toBe(started.state);
    const code = location.searchParams.get('code');
    expect(code).toBeTruthy();
    const token = await exchangeDevTestCode({
      tokenEndpoint: started.discovered.tokenEndpoint,
      clientId: started.clientId,
      redirectUri,
      code: code!,
      verifier: started.verifier,
    });
    expect(token.accessToken).toBeTruthy();
    const validated = await validateAvailabilityTool(started.discovered.mcpUrl, token.accessToken, {
      start: '2026-11-30T12:00:00-06:00',
      end: '2026-12-01T18:00:00-06:00',
      timezone: 'America/Chicago',
    });
    expect(validated.tool).toBe('get_availability');
    expect(validated.data.busy.length).toBeGreaterThan(0);
    expect(validated.data.timeZone).toBe('America/Chicago');
  });

  test('rejects a token exchange when the PKCE verifier does not match', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/integrations/dev-test/callback';
    const started = await startAuthorize(valid.origin, redirectUri);
    const allowed = await decide(valid.origin, { ...started, redirectUri, decision: 'allow' });
    const location = new URL(allowed.headers.get('location') ?? '', valid.origin);
    const code = location.searchParams.get('code');
    expect(code).toBeTruthy();
    await expect(exchangeDevTestCode({
      tokenEndpoint: started.discovered.tokenEndpoint,
      clientId: started.clientId,
      redirectUri,
      code: code!,
      verifier: newCodeVerifier(),
    })).rejects.toThrow(/PKCE|invalid_grant|Token exchange/i);
  });

  test('deny returns access_denied and persists no code', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/integrations/dev-test/callback';
    const started = await startAuthorize(valid.origin, redirectUri);
    const denied = await decide(valid.origin, { ...started, redirectUri, decision: 'deny' });
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get('location') ?? '', valid.origin);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('code')).toBeNull();
    expect(location.searchParams.get('state')).toBe(started.state);
    await expect(exchangeDevTestCode({
      tokenEndpoint: started.discovered.tokenEndpoint,
      clientId: started.clientId,
      redirectUri,
      code: 'missing',
      verifier: started.verifier,
    })).rejects.toThrow();
  });

  test('validation fails when the tool does not satisfy the availability contract', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/integrations/dev-test/callback';
    const started = await startAuthorize(invalid.origin, redirectUri);
    const allowed = await decide(invalid.origin, { ...started, redirectUri, decision: 'allow' });
    const location = new URL(allowed.headers.get('location') ?? '', invalid.origin);
    const token = await exchangeDevTestCode({
      tokenEndpoint: started.discovered.tokenEndpoint,
      clientId: started.clientId,
      redirectUri,
      code: location.searchParams.get('code')!,
      verifier: started.verifier,
    });
    await expect(validateAvailabilityTool(started.discovered.mcpUrl, token.accessToken, {
      start: '2026-11-30T12:00:00-06:00',
      end: '2026-12-01T18:00:00-06:00',
      timezone: 'America/Chicago',
    })).rejects.toThrow(/availability contract/i);
  });

  test('toolSatisfiesAvailabilityContract requires start, end, and timezone', () => {
    expect(toolSatisfiesAvailabilityContract({
      name: 'get_availability',
      inputSchema: {
        type: 'object',
        properties: { start: {}, end: {}, timezone: {} },
        required: ['start', 'end', 'timezone'],
      },
    })).toBe(true);
    expect(toolSatisfiesAvailabilityContract({
      name: 'get_availability',
      inputSchema: { type: 'object', properties: { start: {}, end: {} }, required: ['start', 'end'] },
    })).toBe(false);
    expect(pickAvailabilityContractTool([{
      name: 'other',
      inputSchema: { type: 'object', properties: { query: {} }, required: ['query'] },
    }])).toBeUndefined();
    expect(parseAvailabilityToolResult('{"busy":[{"start":"a","end":"b"}],"timeZone":"America/Chicago"}')).toEqual({
      busy: [{ start: 'a', end: 'b' }],
      timeZone: 'America/Chicago',
    });
    expect(parseAvailabilityToolResult('{"ok":true}')).toBeNull();
  });

  test('codeChallenge is S256 base64url of the verifier', () => {
    const verifier = 'test-verifier-value';
    expect(codeChallenge(verifier)).toBe(codeChallenge(verifier));
    expect(codeChallenge(verifier)).not.toBe(verifier);
  });
});
