import './startup.env';
import './bootstrap';

import * as Sentry from '@sentry/bun';

import { DebugController } from './controllers/debug.controller';
import { DocsController } from './controllers/docs.controller';
import { ScrapeController } from './controllers/scrape.controller';
import { S3StorageAdapter } from './adapters/storage.adapter';
import { NetworkController } from './controllers/network.controller';
import { NetworkRequestController } from './controllers/network-request.controller';
import { IntentController } from './controllers/intent.controller';
import { OpportunityController } from './controllers/opportunity.controller';
import { AgentBudgetController } from './controllers/agent-budget.controller';
import { NegotiationController } from './controllers/negotiation.controller';
import { WrappedController } from './controllers/wrapped.controller';
import { WrappedService } from './services/wrapped.service';
import { AuthController } from './controllers/auth.controller';
import { EnrichmentController } from './controllers/enrichment.controller';
import { UserController } from './controllers/user.controller';
import { HandleController } from './controllers/handle.controller';
import { StorageController } from './controllers/storage.controller';
import { StorageService } from './services/storage.service';
import { ResendWebhookController } from './controllers/resend-webhook.controller';
import { AgentVillageController } from './controllers/agent-village.controller';
import { SubscribeController } from './controllers/subscribe.controller';
import { UnsubscribeController } from './controllers/unsubscribe.controller';
import { ConversationController } from './controllers/conversation.controller';
import { EventsController } from './controllers/events.controller';
import { AgentController } from './controllers/agent.controller';
import { PersonalAgentController } from './controllers/personal-agent.controller';
import { IntroducerController } from './controllers/introducer.controller';
import { UserPluginConnectionsController } from './controllers/user-plugin-connections.controller';
import { GoogleAvailabilityController } from './controllers/google-availability.controller';
import { UserPluginsController } from './controllers/user-plugins.controller';
import { IntegrationsCatalogController } from './controllers/integrations-catalog.controller';
import { McpOAuthController } from './controllers/mcp-oauth.controller';
import { CustomMcpController } from './controllers/custom-mcp.controller';
import { StewardController } from './controllers/steward.controller';
import { ConversationService } from './services/conversation.service';
import { RouteRegistry } from './lib/router/router.decorators';
import { SessionRequiredError } from './guards/auth.guard';
import { log } from './lib/log';
import { getCorsHeaders } from './lib/cors';
import { captureAppException } from './lib/sentry';
import { setSpanAttributes, setSpanHttpStatus, traceAppOperation } from './lib/sentry-performance';
import { auth } from './lib/betterauth/auth.instance';
import { API_URL, WEB_APP_URL } from './lib/betterauth/betterauth';
// Bootstrap crons (only in this process, not in CLI e.g. db:seed)
import { opportunityExpirationCron } from './crons/opportunity-expiration.cron';
import { introducerCron } from './crons/introducer.cron';
import { startMessageEmails } from './lib/email/message-email.job';
import { authenticateMcpRequest, handleMcpRequest } from './lib/mcp/mcp.server';
import { logMcpOAuthFailure } from './lib/mcp/mcp.telemetry';

opportunityExpirationCron.start();
introducerCron.start();
startMessageEmails();

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;
const GLOBAL_PREFIX = '/api';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const logger = log.server.from("main");

/** Match pathname against a route pattern with :param placeholders; returns params or null. */
function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const paramNames: string[] = [];
  const regexStr = pattern.replace(/\/+/g, '/').replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  const regex = new RegExp(`^${regexStr}$`);
  const m = pathname.match(regex);
  if (!m) return null;
  const params: Record<string, string> = {};
  paramNames.forEach((name, i) => {
    params[name] = m[i + 1] ?? '';
  });
  return params;
}

logger.info('Initializing Server...');

// Manually instantiate controllers if needed, or just let strict import handle registration (depends on how decorator works vs instantiation).
// The decorators run when the class is defined (imported).
// However, to invoke methods, we need instances.
if (!process.env.S3_BUCKET || !process.env.S3_ACCESS_KEY_ID || !process.env.S3_SECRET_ACCESS_KEY) {
  logger.error('Missing required S3 env vars: S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY');
  process.exit(1);
}

const storageAdapter = new S3StorageAdapter({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  },
  bucket: process.env.S3_BUCKET,
});

const controllerInstances = new Map();
controllerInstances.set(AuthController, new AuthController());
controllerInstances.set(EnrichmentController, new EnrichmentController());
controllerInstances.set(NetworkController, new NetworkController());
controllerInstances.set(NetworkRequestController, new NetworkRequestController());
controllerInstances.set(IntentController, new IntentController());
controllerInstances.set(OpportunityController, new OpportunityController());
controllerInstances.set(NegotiationController, new NegotiationController());
controllerInstances.set(UserController, new UserController());
controllerInstances.set(HandleController, new HandleController());
controllerInstances.set(StorageController, new StorageController(new StorageService(storageAdapter)));
controllerInstances.set(WrappedController, new WrappedController(new WrappedService(storageAdapter)));
controllerInstances.set(SubscribeController, new SubscribeController());
controllerInstances.set(ResendWebhookController, new ResendWebhookController());
controllerInstances.set(AgentVillageController, new AgentVillageController());
controllerInstances.set(UnsubscribeController, new UnsubscribeController());
const conversationService = new ConversationService();
controllerInstances.set(ConversationController, new ConversationController(conversationService));
controllerInstances.set(EventsController, new EventsController(conversationService));
controllerInstances.set(PersonalAgentController, new PersonalAgentController(conversationService));
controllerInstances.set(AgentController, new AgentController());
controllerInstances.set(AgentBudgetController, new AgentBudgetController());
controllerInstances.set(IntroducerController, new IntroducerController());
controllerInstances.set(UserPluginConnectionsController, new UserPluginConnectionsController());
controllerInstances.set(GoogleAvailabilityController, new GoogleAvailabilityController());
controllerInstances.set(CustomMcpController, new CustomMcpController());
controllerInstances.set(McpOAuthController, new McpOAuthController());
controllerInstances.set(UserPluginsController, new UserPluginsController());
controllerInstances.set(IntegrationsCatalogController, new IntegrationsCatalogController());
controllerInstances.set(StewardController, new StewardController());
controllerInstances.set(DebugController, new DebugController());
controllerInstances.set(DocsController, new DocsController());
controllerInstances.set(ScrapeController, new ScrapeController());

logger.info('Routes registered', { prefix: GLOBAL_PREFIX });

function classifyRequestSubsystem(pathname: string): string {
  if (pathname === '/throw-error') return 'sentry-test';
  if (pathname === '/mcp') return 'mcp';
  if (pathname.startsWith('/api/auth') || pathname.startsWith('/.well-known/')) return 'auth';
  if (pathname.startsWith('/api/')) return 'controller';
  return 'server';
}

// Cron jobs are registered above.
Bun.serve({
  port: PORT,
  idleTimeout: 60, // 60 seconds to prevent request timeout errors
  async fetch(req) {
    const url = new URL(req.url);
    const method = req.method;

    const corsHeaders = getCorsHeaders(req);
    const subsystem = classifyRequestSubsystem(url.pathname);

    logger.verbose('Request', { method, path: url.pathname });

    return traceAppOperation(
      {
        name: `${method} ${subsystem}`,
        op: 'http.server',
        forceTransaction: true,
        attributes: {
          subsystem,
          'http.request.method': method,
          'url.path': url.pathname,
        },
      },
      async () => {
    try {
    // Sentry smoke-test endpoint. Intentionally throws so the top-level request
    // boundary captures and reports the error. Never reachable in production.
    if (url.pathname === '/throw-error') {
      if (IS_PRODUCTION) {
        return new Response('Not Found', { status: 404, headers: corsHeaders });
      }
      throw new Error('Sentry test error from /throw-error');
    }

    // MCP hosts draw the connector's avatar from the server domain's favicon.
    if (url.pathname === '/favicon.ico') {
      return Response.redirect(`${WEB_APP_URL}/favicon-white.png`, 302);
    }

    // MCP is a modern, stateless, API-key or device-session endpoint. It lives
    // inside the ordinary request boundary so CORS, tracing, logging and Sentry stay shared.
    if (url.pathname === '/mcp') {
      const activeSpan = Sentry.getActiveSpan();
      if (activeSpan) {
        Sentry.updateSpanName(activeSpan, `${method} /mcp`);
      }
      setSpanAttributes({
        'http.route': '/mcp',
        subsystem: 'mcp',
      });

      if (method !== 'POST') {
        setSpanHttpStatus(405);
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: 'POST', ...corsHeaders },
        });
      }

      const principal = await authenticateMcpRequest(req);
      if (!principal) {
        setSpanHttpStatus(401);
        return Response.json(
          { error: 'Unauthorized' },
          {
            status: 401,
            headers: {
              ...corsHeaders,
              'WWW-Authenticate': `Bearer resource_metadata="${API_URL}/.well-known/oauth-protected-resource"`,
            },
          },
        );
      }

      const response = await handleMcpRequest(req, principal);
      const headers = new Headers(response.headers);
      Object.entries(corsHeaders).forEach(([key, value]) => headers.set(key, value));
      setSpanHttpStatus(response.status);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    // Handle OPTIONS preflight requests
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Health check endpoint
    if (url.pathname === '/health') {
      return Response.json(
        {
          status: 'ok',
          timestamp: new Date().toISOString(),
          service: 'protocol-v2',
        },
        { headers: corsHeaders }
      );
    }

    // Better Auth handles its own /api/auth/* routes (sign-in, sign-up, session, etc.)
    // Our custom auth routes (/api/auth/me, /api/auth/profile/update) fall through to controllers
    const betterAuthPaths = [
      '/api/auth/sign-in', '/api/auth/sign-up', '/api/auth/sign-out',
      '/api/auth/session', '/api/auth/callback', '/api/auth/error',
      '/api/auth/get-session', '/api/auth/forget-password',
      '/api/auth/magic-link', '/api/auth/reset-password', '/api/auth/verify-email',
      '/api/auth/change-password', '/api/auth/change-email',
      '/api/auth/delete-user', '/api/auth/list-sessions',
      '/api/auth/revoke-session', '/api/auth/revoke-other-sessions',
      '/api/auth/update-user',
      '/api/auth/token', '/api/auth/jwks',
      // Linking Google with extra scopes (the Intro Desk's contacts access).
      // Its OAuth return lands on /api/auth/callback like a sign-in.
      '/api/auth/link-social',
      // API key mint/list/delete — the plugin owns them; session-only because
      // `enableSessionForAPIKeys` is off.
      '/api/auth/api-key/',
      // Device authorization grant: /device/code and /device/approve are driven
      // by the owner's browser on /cli-auth, /device/token by the device itself.
      // The trailing slash matters — a bare `/api/auth/device` prefix would also
      // swallow our own /api/auth/devices list.
      '/api/auth/device/',
      // MCP OAuth: authorize, token, dynamic registration, and consent actions.
      '/api/auth/mcp/',
    ];
    // The grant's claim step is the bare `/api/auth/device` with a user_code
    // query, so it is matched exactly rather than by prefix.
    const isMcpOAuthDiscovery = url.pathname === '/.well-known/oauth-authorization-server'
      || url.pathname === '/.well-known/oauth-protected-resource'
      || url.pathname === '/.well-known/oauth-protected-resource/mcp';
    const isBetterAuthRoute = betterAuthPaths.some(p => url.pathname.startsWith(p))
      || url.pathname === '/api/auth/device'
      || isMcpOAuthDiscovery;
    if (isBetterAuthRoute) {
      // better-call strips basePath via `pathname.split(basePath)`, which only works
      // for paths that contain the basePath string. Root-level /.well-known/* paths
      // don't contain "/api/auth" so the split yields a 1-element array → empty path → 404.
      // Rewriting to /api/auth/.well-known/* makes the split work correctly.
      // Clients append /mcp to the protected-resource path; the plugin serves one document.
      let handlerReq = req;
      if (url.pathname.startsWith('/.well-known/')) {
        const rewritten = new URL(req.url);
        const discoveryPath = url.pathname === '/.well-known/oauth-protected-resource/mcp'
          ? '/.well-known/oauth-protected-resource'
          : url.pathname;
        rewritten.pathname = `/api/auth${discoveryPath}`;
        handlerReq = new Request(rewritten.toString(), req);
      }
      const res = await auth.handler(handlerReq);
      if (url.pathname.startsWith('/api/auth/mcp/')) {
        await logMcpOAuthFailure(url, res);
      }
      const newHeaders = new Headers(res.headers);
      Object.entries(corsHeaders).forEach(([key, value]) => newHeaders.set(key, value));
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: newHeaders });
    }

    // ChatGPT app directory domain verification.
    if (url.pathname === '/.well-known/openai-apps-challenge' && process.env.OPENAI_APPS_CHALLENGE) {
      return new Response(process.env.OPENAI_APPS_CHALLENGE, { headers: { 'Content-Type': 'text/plain' } });
    }

    // Iterate over controllers and routes to find a match.

    for (const [target, controllerDef] of RouteRegistry.getControllers()) {
      const routes = RouteRegistry.getRoutes(target);

      for (const route of routes) {
        if (route.method !== method) continue;

        // Construct full path pattern
        // Global Prefix + Controller Prefix + Route Path
        // Ensure slashes are handled correctly
        let fullPath = GLOBAL_PREFIX + controllerDef.path + route.path;
        // Normalize double slashes
        fullPath = fullPath.replace(/\/+/g, '/');
        const hasParams = fullPath.includes(':');
        const params = hasParams ? matchPath(fullPath, url.pathname) : null;
        const isMatch = url.pathname === fullPath || params !== null;

        if (isMatch) {
          const routeParams = params ?? {} as Record<string, string>;
          const handlerName = `${target.name}.${String(route.methodName)}`;
          const activeSpan = Sentry.getActiveSpan();
          if (activeSpan) {
            Sentry.updateSpanName(activeSpan, `${method} ${fullPath}`);
          }
          setSpanAttributes({
            'http.route': fullPath,
            controller: target.name,
            handler: handlerName,
            subsystem: 'controller',
          });
          logger.verbose('Matched route', { path: fullPath, handler: handlerName, params: routeParams });
          try {
            const instance = controllerInstances.get(target);
            if (!instance) {
              logger.error('No instance found for controller', { controller: target.name });
              return new Response('Internal Server Error', { status: 500, headers: corsHeaders });
            }

            // Execute Guards
            const guards = RouteRegistry.getGuards(target, route.methodName);
            logger.verbose('Guards found', { count: guards.length });
            let guardResult: unknown = null;

            for (const guard of guards) {
              logger.verbose('Executing guard', { guard: guard.name || 'anonymous' });
              guardResult = await guard(req);
              logger.verbose('Guard execution successful');
            }

            // Invoke handler: (req, user, params?)
            const handler = instance[route.methodName];
            logger.verbose('Invoking handler', { handler: String(route.methodName) });
            const result = await handler.call(instance, req, guardResult, routeParams);
            logger.verbose('Handler invoked successfully');

            // If result is a Response object, add CORS headers and return it.
            if (result instanceof Response) {
              setSpanHttpStatus(result.status);
              // Clone the response with CORS headers added
              const newHeaders = new Headers(result.headers);
              Object.entries(corsHeaders).forEach(([key, value]) => {
                newHeaders.set(key, value);
              });
              return new Response(result.body, {
                status: result.status,
                statusText: result.statusText,
                headers: newHeaders,
              });
            }
            // Otherwise assume JSON
            setSpanHttpStatus(200);
            return Response.json(result, { headers: corsHeaders });

          } catch (error: unknown) {
            logger.error('Error handling request', {
              method,
              path: fullPath,
              error: error instanceof Error ? error.message : String(error),
            });
            const message = error instanceof Error ? error.message : 'Internal Server Error';
            // Session-only endpoints reject API-key credentials outright
            if (error instanceof SessionRequiredError) {
              setSpanHttpStatus(403);
              return new Response(JSON.stringify({ error: 'forbidden', detail: message }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
            }
            // Map common auth errors
            if (
              message === 'Access token required' ||
              message === 'Access token or API key required' ||
              message === 'Invalid or expired access token' ||
              message === 'Invalid API key'
            ) {
              setSpanHttpStatus(401);
              return new Response(JSON.stringify({ error: message }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
            }
            if (message === 'User not found' || message === 'Account deactivated') {
              setSpanHttpStatus(403);
              return new Response(JSON.stringify({ error: message }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
            }
            if (message === 'Not found') {
              setSpanHttpStatus(404);
              return new Response(JSON.stringify({ error: message }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
            }

            captureAppException(error, {
              subsystem: 'controller',
              operation: 'controller.route',
              tags: {
                'http.method': method,
                'http.route': fullPath,
                controller: target.name,
                handler: String(route.methodName),
              },
              context: {
                path: url.pathname,
                params: routeParams,
              },
            });
            setSpanHttpStatus(500);
            return new Response(JSON.stringify({ error: message }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
        }
      }
    }

    logger.verbose('No match found', { path: url.pathname });
    setSpanHttpStatus(404);
    return new Response('Not Found', { status: 404, headers: corsHeaders });
    } catch (error: unknown) {
      logger.error('Unhandled request error', {
        method,
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error),
      });
      const eventId = captureAppException(error, {
        subsystem,
        operation: 'http.fetch',
        tags: {
          'http.method': method,
          'http.path': url.pathname,
        },
        context: { path: url.pathname },
      });
      if (url.pathname === '/throw-error') {
        await Sentry.flush(5000);
      }
      setSpanHttpStatus(500);
      return new Response(
        JSON.stringify({ error: 'Internal Server Error', eventId }),
        { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } },
      );
    }
      },
    );
  },
});

logger.info('Server running', { port: PORT });

// Graceful shutdown
const shutdown = async () => {
  logger.info('Shutting down...');
  await Sentry.close(2000);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
