import { AuthGuard, type AuthenticatedUser } from '../guards/auth.guard';
import { log } from '../lib/log';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';
import { isStaff } from '../lib/staff';
import { funnelService, type FunnelLens, type FunnelSourceFilter } from '../services/funnel.service';

const logger = log.controller.from('funnel');

const LENSES: FunnelLens[] = ['all', 'network', 'cohort', 'person'];

function parseLens(url: URL): { lens: FunnelLens; id: string | null } | null {
  const lens = (url.searchParams.get('lens') ?? 'all') as FunnelLens;
  if (!LENSES.includes(lens)) return null;
  const id = url.searchParams.get('id')?.trim() || null;
  return { lens, id: lens === 'all' ? null : id };
}

const SOURCES: FunnelSourceFilter[] = ['all', 'web', 'mcp'];

/** `all` unless the request names a known source. */
const parseSource = (url: URL): FunnelSourceFilter => {
  const source = url.searchParams.get('source') as FunnelSourceFilter | null;
  return source && SOURCES.includes(source) ? source : 'all';
};

const denied = () => Response.json({ error: 'Access denied' }, { status: 403 });

/** Staff-only funnel: how people move from joining to talking, by network, join week or person. */
@Controller('/staff/funnel')
export class FunnelController {
  /**
   * Step counts for one lens, plus the closer view of one step (`step`, or the
   * weakest one). `source=web|mcp` narrows to people who arrived that way.
   */
  @Get('')
  @UseGuards(AuthGuard)
  async overview(req: Request, user: AuthenticatedUser) {
    if (!isStaff(user)) return denied();
    const url = new URL(req.url);
    const parsed = parseLens(url);
    if (!parsed) return Response.json({ error: 'Unknown lens' }, { status: 400 });
    try {
      const result = await funnelService.overview(parsed.lens, parsed.id, url.searchParams.get('step'), parseSource(url));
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
    const parsed = parseLens(url);
    const step = url.searchParams.get('step');
    if (!parsed || !step || parsed.lens === 'person') return Response.json({ error: 'lens and step are required' }, { status: 400 });
    const people = await funnelService.stuckList(parsed.lens, parsed.id, step, parseSource(url));
    logger.verbose('Funnel list downloaded', { userId: user.id, lens: parsed.lens, step, count: people.length });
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
