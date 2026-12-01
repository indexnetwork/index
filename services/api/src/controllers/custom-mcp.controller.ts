import { z } from 'zod';

import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Get, Post, UseGuards } from '../lib/router/router.decorators';
import { UserPluginError, userPluginService } from '../services/user-plugin.service';

const logger = log.controller.from('custom-mcp');

const urlSchema = z.object({
  url: z.string().trim().min(1, 'URL is required'),
});

const startSchema = z.object({
  url: z.string().trim().min(1).optional(),
  connectionId: z.string().trim().min(1).optional(),
}).refine((value) => Boolean(value.url) || Boolean(value.connectionId), {
  message: 'URL is required',
});

const secretSchema = z.object({
  url: z.string().trim().min(1, 'URL is required'),
  apiKey: z.string().optional(),
  authHeader: z.string().optional(),
});

const mappingSchema = z.object({
  capability: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string()),
  timezone: z.string().optional(),
  output: z.object({ busyPath: z.string().optional() }).optional(),
});

const completeSchema = z.object({
  pendingId: z.string().min(1),
  name: z.string().max(120).optional(),
  mappings: z.array(mappingSchema).optional().default([]),
});

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status });
}

function errorResponse(err: unknown) {
  if (err instanceof UserPluginError) {
    return jsonError(err.message, err.status);
  }
  logger.error('Custom MCP error', { error: err instanceof Error ? err.message : String(err) });
  return jsonError('Unexpected error', 500);
}

async function parseBody<T>(req: Request, schema: z.ZodSchema<T>): Promise<T | Response> {
  let raw: unknown;
  try {
    raw = JSON.parse(await req.text());
  } catch {
    return jsonError('Invalid JSON body', 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'Invalid request body', 400);
  }
  return parsed.data;
}

@Controller('/users/me/plugins/custom')
export class CustomMcpController {
  @Post('/probe')
  @UseGuards(AuthGuard)
  async probe(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, urlSchema);
    if (body instanceof Response) return body;
    try {
      const result = await userPluginService.probeCustomMcp(user.id, body.url);
      return Response.json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Post('/start')
  @UseGuards(AuthGuard)
  async start(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, startSchema);
    if (body instanceof Response) return body;
    try {
      const result = await userPluginService.startCustomMcpAuthorization(user.id, body);
      return Response.json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Post('/secret')
  @UseGuards(AuthGuard)
  async secret(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, secretSchema);
    if (body instanceof Response) return body;
    try {
      const result = await userPluginService.startCustomMcpWithSecret(user.id, body.url, body.apiKey, body.authHeader);
      return Response.json(result, { status: 201 });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Get('/pending/:id')
  @UseGuards(AuthGuard)
  async pending(_req: Request, user: AuthenticatedUser, params?: Record<string, string>) {
    const id = params?.id;
    if (!id) return jsonError('Pending id is required', 400);
    try {
      const result = await userPluginService.getCustomMcpPending(user.id, id);
      return Response.json(result);
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Post('/complete')
  @UseGuards(AuthGuard)
  async complete(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, completeSchema);
    if (body instanceof Response) return body;
    try {
      const result = await userPluginService.completeCustomMcp(user.id, body.pendingId, {
        name: body.name,
        mappings: body.mappings ?? [],
      });
      return Response.json(result, { status: 201 });
    } catch (err) {
      return errorResponse(err);
    }
  }
}
