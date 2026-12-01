import { z } from 'zod';

import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { googleCalendarConfigured } from '../lib/availability/google-oauth';
import { log } from '../lib/log';
import { Controller, Delete, Get, Patch, Post, UseGuards } from '../lib/router/router.decorators';
import { AvailabilityConnectionError, availabilityConnectionService } from '../services/availability-connection.service';

const logger = log.controller.from('availability-connection');

type RouteParams = Record<string, string>;

const kindSchema = z.enum(['readable_calendar', 'booking_link']);
const providerSchema = z.enum(['google', 'ics', 'caldav', 'calendly', 'cal.com', 'mcp', 'other']);

const createSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  kind: kindSchema.optional(),
  provider: providerSchema.optional(),
  endpointUrl: z.string().trim().url(),
  authHeader: z.string().trim().min(1).max(80).nullable().optional(),
  authToken: z.string().trim().min(1).max(4000).nullable().optional(),
  consentScope: z.string().trim().min(1).max(200).optional(),
  consent: z.literal(true, { errorMap: () => ({ message: 'Consent is required to delegate availability access.' }) }),
});

const testSchema = z.object({
  tool: z.string().trim().min(1).optional(),
  arguments: z.record(z.unknown()).optional(),
}).strict().optional();

const updateSchema = z.object({
  availability: z.boolean().optional(),
  name: z.string().max(120).optional(),
}).refine((value) => value.availability !== undefined || value.name !== undefined, {
  message: 'No settings to update.',
});

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status });
}

function errorResponse(err: unknown) {
  if (err instanceof AvailabilityConnectionError) {
    return jsonError(err.message, err.status);
  }
  logger.error('Availability connection error', { error: err instanceof Error ? err.message : String(err) });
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

@Controller('/users/me/availability-connections')
export class AvailabilityConnectionController {
  @Get('')
  @UseGuards(AuthGuard)
  async list(_req: Request, user: AuthenticatedUser) {
    const connections = await availabilityConnectionService.list(user.id);
    return Response.json({ connections, googleConfigured: googleCalendarConfigured() });
  }

  @Post('')
  @UseGuards(AuthGuard)
  async create(req: Request, user: AuthenticatedUser) {
    const body = await parseBody(req, createSchema);
    if (body instanceof Response) return body;
    try {
      const connection = await availabilityConnectionService.create(user.id, body);
      return Response.json({ connection }, { status: 201 });
    } catch (err) {
      return errorResponse(err);
    }
  }

  @Post('/:id/test')
  @UseGuards(AuthGuard)
  async test(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = params?.id;
    if (!id) return jsonError('Connection ID is required', 400);
    const body = await parseBody(req, testSchema, true);
    if (body instanceof Response) return body;
    try {
      const result = await availabilityConnectionService.test(user.id, id, body ?? {});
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
      const connection = await availabilityConnectionService.updateConnectionSettings(user.id, id, body);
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
      await availabilityConnectionService.remove(user.id, id);
      return new Response(null, { status: 204 });
    } catch (err) {
      return errorResponse(err);
    }
  }
}
