import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';
import { isStaff } from '../lib/staff';
import { funnelService, type FunnelFilters, type FunnelSourceFilter } from '../services/funnel.service';

const logger = log.controller.from('funnel');

const SOURCES: FunnelSourceFilter[] = ['all', 'web', 'mcp'];

/** `all` unless the request names a known source. */
const parseSource = (url: URL): FunnelSourceFilter => {
  const source = url.searchParams.get('source') as FunnelSourceFilter | null;
  return source && SOURCES.includes(source) ? source : 'all';
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (v: string | null) => (v && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : null);

/** Filters from the query string; unknown or malformed values fall back to "any". */
function parseFilters(url: URL): FunnelFilters {
  const q = url.searchParams;
  return {
    network: q.get('network')?.trim() || null,
    from: day(q.get('from')),
    to: day(q.get('to')),
    source: parseSource(url),
    person: q.get('person')?.trim() || null,
  };
}

const denied = () => Response.json({ error: 'Access denied' }, { status: 403 });

/** Staff-only funnel: how people move from joining to talking, narrowed by network, join date, source or person. */
@Controller('/staff/funnel')
export class FunnelController {
  /**
   * Step counts under the filters, plus the closer view of one step (`step`,
   * or the weakest one). Filters: `network`, `from`/`to` (join date,
   * YYYY-MM-DD), `source=web|mcp`, or `person` for one person's matches.
   */
  @Get('')
  @UseGuards(AuthGuard)
  async overview(req: Request, user: AuthenticatedUser) {
    if (!isStaff(user)) return denied();
    const url = new URL(req.url);
    try {
      const result = await funnelService.overview(parseFilters(url), url.searchParams.get('step'));
      if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
      return Response.json(result);
    } catch (err) {
      logger.error('Funnel overview failed', { error: err instanceof Error ? err.message : String(err) });
      return Response.json({ error: 'Failed to build the funnel' }, { status: 500 });
    }
  }

  /** Everyone stuck at one step, with their email, for a staff download. */
  @Get('/stuck')
  @UseGuards(AuthGuard)
  async stuck(req: Request, user: AuthenticatedUser) {
    if (!isStaff(user)) return denied();
    const url = new URL(req.url);
    const filters = parseFilters(url);
    const step = url.searchParams.get('step');
    if (!step || filters.person) return Response.json({ error: 'step is required, and a person has no list' }, { status: 400 });
    const people = await funnelService.stuckList(filters, step);
    logger.verbose('Funnel list downloaded', { userId: user.id, filters, step, count: people.length });
    return Response.json({ people });
  }

  /** People search for the person lens. */
  @Get('/people')
  @UseGuards(AuthGuard)
  async people(req: Request, user: AuthenticatedUser) {
    if (!isStaff(user)) return denied();
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json({ people: await funnelService.searchUsers(q) });
  }
}
