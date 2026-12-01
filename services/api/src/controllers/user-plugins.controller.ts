import { z } from 'zod';

import { isPluginSlug, isUserPluginSlug } from '@indexnetwork/protocol';

import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Delete, Get, Patch, Post, UseGuards } from '../lib/router/router.decorators';
import { capabilityQueryFromRequest } from '../lib/plugins/capability-query';
import { UserPluginError, userPluginService } from '../services/user-plugin.service';

const logger = log.controller.from('user-plugins');

type RouteParams = Record<string, string>;

const addSchema = z.object({
  slug: z.string().trim().min(1),
});

const enableSchema = z.object({
  enabled: z.boolean(),
});

const connectSchema = z.object({
  additional: z.boolean().optional(),
  connectionId: z.string().trim().min(1).optional(),
});

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status });
}

function errorResponse(err: unknown) {
  if (err instanceof UserPluginError) {
    return jsonError(err.message, err.status);
  }
  logger.error('Plugin error', { error: err instanceof Error ? err.message : String(err) });
  return jsonError('Unexpected error', 500);
}

async function parseBody<T>(req: Request, schema: z.ZodSchema<T>): Promise<T | Response> {
  let raw: unknown;
  try {
    const text = await req.text();
    if (!text.trim()) return jsonError('Invalid JSON body', 400);
    raw = JSON.parse(text);
  } catch {
    return jsonError('Invalid JSON body', 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(issue?.message ?? 'Invalid request body', 400);
  }
  return parsed.data;
}

function assertCatalogSlug(slug: string): Response | null {
  if (isPluginSlug(slug)) return null;
  return jsonError('Unknown plugin.', 400);
}

function assertOwnedSlug(slug: string): Response | null {
  if (isUserPluginSlug(slug)) return null;
  return jsonError('Unknown plugin.', 400);
}

@Controller('/users/me/plugins')
export class UserPluginsController {
  @Get('')
  @UseGuards(AuthGuard)
  async list(req: Request, user: AuthenticatedUser) {
    const filter = capabilityQueryFromRequest(req);
    if (!filter.ok) return jsonError(filter.error, 400);
    const plugins = await userPluginService.listPlugins(user.id, {
      capabilities: filter.capabilities,
      match: filter.match,
    });
    return Response.json({ plugins });
  }

  @Post('')
  @UseGuards(AuthGuard)
  async add(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, addSchema);
    if (body instanceof Response) return body;
    const invalid = assertCatalogSlug(body.slug);
    if (invalid) return invalid;
    try {
      const plugin = await userPluginService.addPlugin(user.id, body.slug);
      return Response.json({ plugin }, { status: 201 });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Post('/:slug/connections')
  @UseGuards(AuthGuard)
  async connect(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const slug = params?.slug;
    if (!slug) return jsonError('Plugin slug is required', 400);
    const invalid = assertCatalogSlug(slug);
    if (invalid) return invalid;
    let raw: unknown = {};
    try {
      const bodyText = await req.text();
      if (bodyText.trim()) raw = JSON.parse(bodyText);
    } catch {
      return jsonError('Invalid JSON body', 400);
    }
    const parsed = connectSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return jsonError(issue?.message ?? 'Invalid request body', 400);
    }
    try {
      if (slug !== 'dev-test-calendar') {
        return jsonError('Not available yet', 503);
      }
      const { authorizeUrl } = await userPluginService.startDevTestAuthorization(user.id, parsed.data);
      return Response.json({ authorizeUrl });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Patch('/:slug')
  @UseGuards(AuthGuard)
  async update(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const slug = params?.slug;
    if (!slug) return jsonError('Plugin slug is required', 400);
    const invalid = assertOwnedSlug(slug);
    if (invalid) return invalid;
    const body = await parseBody(req, enableSchema);
    if (body instanceof Response) return body;
    try {
      const plugin = await userPluginService.setPluginEnabled(user.id, slug, body.enabled);
      return Response.json({ plugin });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Delete('/:slug')
  @UseGuards(AuthGuard)
  async remove(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const slug = params?.slug;
    if (!slug) return jsonError('Plugin slug is required', 400);
    const invalid = assertOwnedSlug(slug);
    if (invalid) return invalid;
    try {
      await userPluginService.removePlugin(user.id, slug);
      return new Response(null, { status: 204 });
    } catch (err) {
      return errorResponse(err);
    }
  }
}
