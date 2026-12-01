import { z } from 'zod';

import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { googleCalendarConfigured } from '../lib/availability/google-oauth';
import { log } from '../lib/log';
import { Controller, Delete, Get, Patch, Post, UseGuards } from '../lib/router/router.decorators';
import { UserPluginError, userPluginService } from '../services/user-plugin.service';

const logger = log.controller.from('user-plugin-connections');

type RouteParams = Record<string, string>;

const testSchema = z.object({
  tool: z.string().trim().min(1).optional(),
  arguments: z.record(z.unknown()).optional(),
}).strict().optional();

const updateSchema = z.object({
  availability: z.boolean().optional(),
  name: z.string().max(120).optional(),
  enabledCapabilities: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
}).refine((value) => value.availability !== undefined || value.name !== undefined || value.enabledCapabilities !== undefined, {
  message: 'No settings to update.',
});

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status });
}

function errorResponse(err: unknown) {
  if (err instanceof UserPluginError) {
    return jsonError(err.message, err.status);
  }
  logger.error('Plugin connection error', { error: err instanceof Error ? err.message : String(err) });
  return jsonError('Unexpected error', 500);
}

async function parseBody<T>(req: Request, schema: z.ZodSchema<T>, emptyOk = false): Promise<T | Response> {
  let raw: unknown;
  try {
    const text = await req.text();
    if (!text.trim()) {
      if (emptyOk) return {} as T;
      return jsonError('Invalid JSON body', 400);
    }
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

@Controller('/users/me/plugins/connections')
export class UserPluginConnectionsController {
  @Get('')
  @UseGuards(AuthGuard)
  async list(_req: Request, user: AuthenticatedUser) {
    const connections = await userPluginService.list(user.id);
    return Response.json({ connections, googleConfigured: googleCalendarConfigured() });
  }

  @Post('/:id/test')
  @UseGuards(AuthGuard)
  async test(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) return jsonError('Connection ID is required', 400);
    const body = await parseBody(req, testSchema, true);
    if (body instanceof Response) return body;
    try {
      const result = await userPluginService.test(user.id, id, body ?? {});
      return Response.json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Patch('/:id')
  @UseGuards(AuthGuard)
  async update(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) return jsonError('Connection ID is required', 400);
    const body = await parseBody(req, updateSchema);
    if (body instanceof Response) return body;
    try {
      const connection = await userPluginService.updateConnectionSettings(user.id, id, body);
      return Response.json({ connection });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Delete('/:id')
  @UseGuards(AuthGuard)
  async remove(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) return jsonError('Connection ID is required', 400);
    try {
      await userPluginService.remove(user.id, id);
      return new Response(null, { status: 204 });
    } catch (err) {
      return errorResponse(err);
    }
  }
}
