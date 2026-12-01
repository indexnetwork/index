import { AuthGuard } from '../guards/auth.guard';
import { capabilityQueryFromRequest } from '../lib/plugins/capability-query';
import { customMcpServersEnabled } from '../lib/availability/mcp-oauth';
import { catalogPlugins } from '../lib/plugins/registry';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';

@Controller('/integrations')
export class IntegrationsCatalogController {
  @Get('/plugins')
  @UseGuards(AuthGuard)
  async list(req: Request) {
    const filter = capabilityQueryFromRequest(req);
    if (!filter.ok) return Response.json({ error: filter.error }, { status: 400 });
    const query = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json({
      plugins: catalogPlugins(query, { capabilities: filter.capabilities, match: filter.match }),
      customMcpServersEnabled: customMcpServersEnabled(),
    });
  }
}
