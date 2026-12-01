import { AuthGuard } from '../guards/auth.guard';
import { catalogPlugins } from '../lib/plugins/registry';
import { Controller, Get, UseGuards } from '../lib/router/router.decorators';

@Controller('/integrations')
export class IntegrationsCatalogController {
  @Get('/plugins')
  @UseGuards(AuthGuard)
  async list(req: Request) {
    const query = new URL(req.url).searchParams.get('q') ?? '';
    return Response.json({ plugins: catalogPlugins(query) });
  }
}
