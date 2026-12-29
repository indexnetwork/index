import { z } from 'zod';

import { introducerService } from '../services/introducer.service';
import { Controller, Delete, Get, Post, UseGuards } from '../lib/router/router.decorators';
import { AuthGuard } from '../guards/auth.guard';
import type { AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';

const logger = log.controller.from('introducer');

type RouteParams = Record<string, string>;

const OPEN_BODY = z.object({ context: z.string().trim().min(1).max(2000) });

const CONTACTS_QUERY = z.object({
  q: z.string().max(100).optional(),
  filter: z.enum(['all', 'closest', 'not_on_index', 'on_index', 'excluded', 'researched']).default('all'),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const PEOPLE_QUERY = z.object({ q: z.string().max(100).default('') });
const HELP_PEOPLE_QUERY = PEOPLE_QUERY.extend({ intentId: z.string().min(1).max(200).optional() });
const INTRODUCE_BODY = z.object({ userId: z.string().min(1).max(200), context: z.string().trim().min(1).max(2000) });

const MEMBER_INTRO_REFUSALS = {
  not_found: { status: 404, error: "Can't introduce them for this" },
  not_opened: { status: 409, error: "They can't be introduced for this right now" },
  ended: { status: 409, error: 'You introduced them before, and it ended' },
} as const;

const INTENT_ID = z.string().min(1).max(200);
const SUGGEST_BODY = z.object({ contactId: z.string().min(1).max(200) });

const GENERATE_BODY = z.object({ kind: z.enum(['contact', 'member']), id: z.string().min(1).max(100) });

const OPEN_REFUSALS = {
  not_found: { status: 404, error: 'Not found' },
  busy: { status: 409, error: 'Already opened' },
  gone: { status: 409, error: "That intent isn't public in a network you share any more" },
} as const;

const IMPORT_REFUSALS = {
  not_linked: { status: 409, error: 'Connect a Google account first' },
  missing_scope: { status: 409, error: 'Allow Index to read your Google contacts first' },
  google_error: { status: 502, error: 'Google did not return your contacts; try again' },
} as const;

/**
 * IntroducerController: the Intro Desk. A member connects Google contacts,
 * sees which of them fit what people in their networks want, wakes a pair,
 * and follows the introductions they opened (status only).
 */
@Controller('/introducer')
export class IntroducerController {
  /** GET /introducer/status — Google link, contacts scope, and contact counts. Starts a daily resync when due. */
  @Get('/status')
  @UseGuards(AuthGuard)
  async status(_req: Request, user: AuthenticatedUser) {
    const status = await introducerService.status(user.id);
    introducerService.syncIfStale(user.id, status);
    return Response.json(status);
  }

  /** POST /introducer/contacts/import — the first sync, right after Google is connected. */
  @Post('/contacts/import')
  @UseGuards(AuthGuard)
  async importContacts(_req: Request, user: AuthenticatedUser) {
    const result = await introducerService.importContacts(user.id);
    if (result.kind !== 'ok') {
      const refusal = IMPORT_REFUSALS[result.kind];
      logger.warn('Contact import refused', { userId: user.id, kind: result.kind });
      return Response.json({ error: refusal.error, kind: result.kind }, { status: refusal.status });
    }
    return Response.json({ total: result.total, onIndex: result.onIndex });
  }

  /**
   * GET /introducer/proposals — opportunities nobody has opened yet, in the
   * opportunity format: a member's need ⇄ one of your contacts not on Index.
   */
  @Get('/proposals')
  @UseGuards(AuthGuard)
  async proposals(_req: Request, user: AuthenticatedUser) {
    return Response.json({ proposals: await introducerService.proposals(user.id) });
  }

  /**
   * GET /introducer/wanted — the same pairs by contact: your contacts not on
   * Index, most wanted first, each with the people who could use an intro.
   * `?top=N`: the caller shows only the first N (Home), so those are marked
   * shown and give way to others on the next visit.
   */
  @Get('/wanted')
  @UseGuards(AuthGuard)
  async wanted(req: Request, user: AuthenticatedUser) {
    const top = z.coerce.number().int().min(0).max(20).catch(0).parse(new URL(req.url).searchParams.get('top') ?? 0);
    return Response.json({ contacts: await introducerService.wanted(user.id, top) });
  }

  /**
   * POST /introducer/contacts/:id/invite — `{ named: proposalId[], opening?, closing? }`.
   * Index emails this contact your invite, naming those people, in your words
   * where you rewrote the opening or the close, and remembers it, so a later opportunity with someone who was
   * looking for them is yours. 409 when they were invited in the last day or
   * asked not to be contacted; 502 when the email could not be sent.
   */
  @Post('/contacts/:id/invite')
  @UseGuards(AuthGuard)
  async invite(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    const body = z.object({ named: z.array(z.string().uuid()).max(20).default([]), opening: z.string().max(1000).optional(), closing: z.string().max(1000).optional() }).safeParse(await req.json().catch(() => null));
    if (!id.success || !body.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    const sent = await introducerService.invited(user.id, id.data, body.data.named, { opening: body.data.opening, closing: body.data.closing });
    if (!sent.ok) return Response.json({ error: sent.reason ?? 'Not found', reason: sent.reason }, { status: sent.reason === 'not_sent' ? 502 : sent.reason ? 409 : 404 });
    return Response.json(sent);
  }

  /**
   * POST /introducer/regenerate — new pairs from contacts research already
   * found, judged in the background. 409 while a run is still going.
   */
  @Post('/regenerate')
  @UseGuards(AuthGuard)
  async regenerate(_req: Request, user: AuthenticatedUser) {
    const result = await introducerService.regenerate(user.id);
    if (result.kind === 'running') return Response.json({ error: 'Already regenerating' }, { status: 409 });
    return Response.json({ contacts: result.contacts, pairs: result.pairs }, { status: 202 });
  }

  /** GET /introducer/people?q= — who you can pick on Introduce: members of your networks and your contacts, by name. */
  @Get('/people')
  @UseGuards(AuthGuard)
  async people(req: Request, user: AuthenticatedUser) {
    const query = PEOPLE_QUERY.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return Response.json({ error: 'Invalid query' }, { status: 400 });
    return Response.json({ people: await introducerService.people(user.id, query.data.q) });
  }

  /** GET /introducer/looks?kind=&id= — where the check for one person you picked stands: who is still being checked, and who was turned down. */
  @Get('/looks')
  @UseGuards(AuthGuard)
  async looks(req: Request, user: AuthenticatedUser) {
    const query = GENERATE_BODY.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return Response.json({ error: 'Pick a contact or a member' }, { status: 400 });
    return Response.json({ rows: await introducerService.looks(user.id, query.data) });
  }

  /**
   * POST /introducer/generate — `{ kind, id }`: new pairs for one person you
   * picked, checked in the background. Shares regenerate's lock: 409 while
   * a run is going, and GET /introducer/regenerate says when it's done.
   */
  @Post('/generate')
  @UseGuards(AuthGuard)
  async generate(req: Request, user: AuthenticatedUser) {
    const body = GENERATE_BODY.safeParse(await req.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'Pick a contact or a member' }, { status: 400 });
    const result = await introducerService.generateFor(user.id, body.data);
    if (result.kind === 'running') return Response.json({ error: 'Already looking for pairs' }, { status: 409 });
    if (result.kind === 'not_found') return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ pairs: result.pairs }, { status: 202 });
  }

  /** GET /introducer/regenerate — whether a regenerate run is still judging. */
  @Get('/regenerate')
  @UseGuards(AuthGuard)
  async regenerating(_req: Request, user: AuthenticatedUser) {
    return Response.json({ running: introducerService.isRegenerating(user.id) });
  }

  /** POST /introducer/proposals/:id/draft — your agent writes the intro for this pair: `{ draft }`, null when it couldn't. */
  @Post('/proposals/:id/draft')
  @UseGuards(AuthGuard)
  async draft(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    if (!id.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    return Response.json({ draft: await introducerService.draft(user.id, id.data) });
  }

  /** POST /introducer/proposals/:id/skip — take a proposal off the desk. */
  @Post('/proposals/:id/skip')
  @UseGuards(AuthGuard)
  async skip(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    if (!id.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    if (!await introducerService.skip(user.id, id.data)) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ ok: true });
  }

  /**
   * POST /introducer/proposals/:id/open — `{ context }`. Seats the contact
   * through you and wakes both agents in the background; poll the proposals.
   */
  @Post('/proposals/:id/open')
  @UseGuards(AuthGuard)
  async open(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    if (!id.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    const body = OPEN_BODY.safeParse(await req.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'Write an intro of up to 2000 characters' }, { status: 400 });
    // Test mode (INTRODUCER_DRY_RUN=true, for a local API on a shared database): the intro is
    // accepted and nothing happens. No introduction is made, no agent is woken, nobody is emailed.
    if (process.env.INTRODUCER_DRY_RUN === 'true') {
      logger.info('Dry run: introduction not sent', { userId: user.id, proposalId: id.data });
      return Response.json({ ok: true, dryRun: true }, { status: 202 });
    }
    const outcome = await introducerService.wake(user.id, id.data, body.data.context.trim());
    if (outcome.kind === 'ok') return Response.json({ ok: true }, { status: 202 });
    const refusal = OPEN_REFUSALS[outcome.kind];
    return Response.json({ error: refusal.error }, { status: refusal.status });
  }

  /**
   * GET /introducer/help — people you can help, for Home: one row per intent
   * a warm introduction would help, each with the contacts of yours who fit it.
   * With `?member=<userId>`, for that person's profile: their row alone.
   */
  @Get('/help')
  @UseGuards(AuthGuard)
  async help(req: Request, user: AuthenticatedUser) {
    const member = new URL(req.url).searchParams.get('member');
    if (member !== null) {
      const id = INTENT_ID.safeParse(member);
      if (!id.success) return Response.json({ error: 'Invalid query' }, { status: 400 });
      return Response.json({ people: await introducerService.helpFor(user.id, id.data) });
    }
    return Response.json({ people: await introducerService.help(user.id) });
  }

  /**
   * GET /introducer/help/contacts?q=&intentId= — who you can suggest yourself,
   * by name: your contacts, and with `intentId`, people on Index who share a
   * network with that intent.
   */
  @Get('/help/contacts')
  @UseGuards(AuthGuard)
  async helpContacts(req: Request, user: AuthenticatedUser) {
    const query = HELP_PEOPLE_QUERY.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return Response.json({ error: 'Invalid query' }, { status: 400 });
    return Response.json({ people: await introducerService.helpContacts(user.id, query.data.q, query.data.intentId) });
  }

  /**
   * POST /introducer/help/:intentId/introduce — `{ userId, context }`:
   * introduce someone already on Index to this intent's owner, with your note.
   * `outcome` says what happened: `opened`, `joined` (they already had an
   * opportunity, now shown as introduced by you), `connected` or `taken`.
   */
  @Post('/help/:intentId/introduce')
  @UseGuards(AuthGuard)
  async introduceMember(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const intentId = INTENT_ID.safeParse(params?.intentId);
    const body = INTRODUCE_BODY.safeParse(await req.json().catch(() => null));
    if (!intentId.success || !body.success) return Response.json({ error: 'Write an intro of up to 2000 characters' }, { status: 400 });
    // Test mode: the intro is accepted and nothing happens, as for a contact.
    if (process.env.INTRODUCER_DRY_RUN === 'true') {
      logger.info('Dry run: member introduction not sent', { userId: user.id, intentId: intentId.data });
      return Response.json({ ok: true, outcome: 'opened', dryRun: true });
    }
    const outcome = await introducerService.introduceMember(user.id, intentId.data, body.data.userId, body.data.context);
    if (outcome.kind === 'not_found' || outcome.kind === 'not_opened' || outcome.kind === 'ended') {
      const refusal = MEMBER_INTRO_REFUSALS[outcome.kind];
      return Response.json({ error: refusal.error }, { status: refusal.status });
    }
    return Response.json({ ok: true, outcome: outcome.kind });
  }

  /** POST /introducer/help/:intentId/suggest — `{ contactId }`: pair one of your contacts with this intent yourself. */
  @Post('/help/:intentId/suggest')
  @UseGuards(AuthGuard)
  async suggest(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const intentId = INTENT_ID.safeParse(params?.intentId);
    const body = SUGGEST_BODY.safeParse(await req.json().catch(() => null));
    if (!intentId.success || !body.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    if (!await introducerService.suggest(user.id, intentId.data, body.data.contactId)) {
      return Response.json({ error: "Can't introduce them for this" }, { status: 404 });
    }
    return Response.json({ ok: true });
  }

  /** POST /introducer/help/:intentId/dismiss — "skip": skip that intent's pairs. */
  @Post('/help/:intentId/dismiss')
  @UseGuards(AuthGuard)
  async dismissHelp(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const intentId = INTENT_ID.safeParse(params?.intentId);
    if (!intentId.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    await introducerService.dismissHelp(user.id, intentId.data);
    return Response.json({ ok: true });
  }

  /** GET /introducer/contacts?q=&filter=&offset= — your imported contacts, 50 at a time. */
  @Get('/contacts')
  @UseGuards(AuthGuard)
  async contacts(req: Request, user: AuthenticatedUser) {
    const query = CONTACTS_QUERY.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return Response.json({ error: 'Invalid query' }, { status: 400 });
    return Response.json(await introducerService.contacts(user.id, query.data));
  }

  /** POST /introducer/contacts/:id/exclude — `{ excluded }`: never propose this contact, or allow it again. */
  @Post('/contacts/:id/exclude')
  @UseGuards(AuthGuard)
  async exclude(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    const body = z.object({ excluded: z.boolean() }).safeParse(await req.json().catch(() => null));
    if (!id.success || !body.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    if (!await introducerService.setExcluded(user.id, id.data, body.data.excluded)) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ ok: true });
  }

  /** GET /introducer/members/excluded — members you said never to suggest. */
  @Get('/members/excluded')
  @UseGuards(AuthGuard)
  async excludedMembers(_req: Request, user: AuthenticatedUser) {
    return Response.json({ members: await introducerService.excludedMembers(user.id) });
  }

  /** POST /introducer/members/:userId/exclude — `{ excluded }`: never pair this member with your contacts, or allow them again. */
  @Post('/members/:userId/exclude')
  @UseGuards(AuthGuard)
  async excludeMember(req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const memberId = z.string().min(1).max(200).safeParse(params?.userId);
    const body = z.object({ excluded: z.boolean() }).safeParse(await req.json().catch(() => null));
    if (!memberId.success || !body.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    if (!await introducerService.setMemberExcluded(user.id, memberId.data, body.data.excluded)) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ ok: true });
  }

  /** DELETE /introducer/contacts/:id — remove one contact; the daily sync won't bring it back. */
  @Delete('/contacts/:id')
  @UseGuards(AuthGuard)
  async removeContact(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    if (!id.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    if (!await introducerService.removeContact(user.id, id.data)) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ ok: true });
  }

  /** DELETE /introducer/contacts — delete every imported contact and the proposals made from them. */
  @Delete('/contacts')
  @UseGuards(AuthGuard)
  async deleteContacts(_req: Request, user: AuthenticatedUser) {
    return Response.json({ deleted: await introducerService.deleteContacts(user.id) });
  }

  /** GET /introducer/introductions — introductions the member opened, with progress. */
  @Get('/introductions')
  @UseGuards(AuthGuard)
  async introductions(_req: Request, user: AuthenticatedUser) {
    return Response.json({ introductions: await introducerService.introductions(user.id, undefined, { hideCleared: true }) });
  }

  /** POST /introducer/introductions/clear — the member's ended introductions leave their list. */
  @Post('/introductions/clear')
  @UseGuards(AuthGuard)
  async clearIntroductions(_req: Request, user: AuthenticatedUser) {
    return Response.json({ cleared: await introducerService.clearEndedIntroductions(user.id) });
  }

  /** GET /introducer/introductions/:id — one introduction's progress. Only its introducer can read it. */
  @Get('/introductions/:id')
  @UseGuards(AuthGuard)
  async introduction(_req: Request, user: AuthenticatedUser, params?: RouteParams) {
    const id = z.string().uuid().safeParse(params?.id);
    if (!id.success) return Response.json({ error: 'Invalid id' }, { status: 400 });
    const [introduction] = await introducerService.introductions(user.id, id.data);
    if (!introduction) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ introduction });
  }
}
