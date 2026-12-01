import { z } from 'zod';

import { SessionOnlyGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { googleCalendarConfigured, googleCalendarRedirectUri, GOOGLE_CALENDAR_SCOPE } from '../lib/availability/google-oauth';
import { WEB_APP_URL } from '../lib/betterauth/betterauth';
import { log } from '../lib/log';
import { Controller, Get, Post, UseGuards } from '../lib/router/router.decorators';
import { AvailabilityConnectionError, availabilityConnectionService } from '../services/availability-connection.service';

const logger = log.controller.from('availability-google');

const startSchema = z.object({
  consent: z.literal(true, { errorMap: () => ({ message: 'Consent is required to connect Google Calendar.' }) }),
  connectionId: z.string().trim().min(1).optional(),
  additional: z.boolean().optional(),
});

function jsonError(error: string, status: number) {
  return Response.json({ error }, { status });
}

function appRedirect(result: 'connected' | 'error'): Response {
  const url = new URL('/settings/access', WEB_APP_URL);
  url.searchParams.set('google', result);
  url.hash = 'integrations';
  return Response.redirect(url.toString(), 302);
}

@Controller('/availability/google')
export class GoogleAvailabilityController {
  @Get('/status')
  async status() {
    return Response.json({
      configured: googleCalendarConfigured(),
      redirectUri: googleCalendarRedirectUri(),
      scope: GOOGLE_CALENDAR_SCOPE,
    });
  }

  @Post('/start')
  @UseGuards(SessionOnlyGuard)
  async start(req: Request, user: AuthenticatedUser) {
    let body: unknown;
    try {
      const text = await req.text();
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      return jsonError('Invalid JSON body', 400);
    }
    const parsed = startSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return jsonError(issue?.message ?? 'Invalid request body', 400);
    }
    try {
      const { authorizeUrl } = await availabilityConnectionService.startGoogleAuthorization(user.id, {
        connectionId: parsed.data.connectionId,
        additional: parsed.data.additional,
      });
      logger.info('Started Google Calendar authorization', { userId: user.id });
      return Response.json({ authorizeUrl });
    } catch (err) {
      if (err instanceof AvailabilityConnectionError) {
        return jsonError(err.message, err.status);
      }
      return jsonError('Unexpected error', 500);
    }
  }

  @Get('/callback')
  async callback(req: Request) {
    const url = new URL(req.url);
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (error || !code || !state) {
      logger.info('Google Calendar authorization was cancelled or incomplete');
      return appRedirect('error');
    }
    try {
      await availabilityConnectionService.finishGoogleAuthorization(code, state);
      return appRedirect('connected');
    } catch {
      logger.info('Google Calendar authorization could not be completed');
      return appRedirect('error');
    }
  }
}
