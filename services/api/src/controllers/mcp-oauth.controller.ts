import { mcpCallbackPageUrl } from '../lib/availability/mcp-oauth';
import { log } from '../lib/log';
import { Controller, Get } from '../lib/router/router.decorators';
import { UserPluginError, userPluginService } from '../services/user-plugin.service';

const logger = log.controller.from('mcp-oauth');

function redirectToCallback(status: string, params?: Record<string, string | undefined>): Response {
  return Response.redirect(mcpCallbackPageUrl(status, params), 302);
}

@Controller('/integrations')
export class McpOAuthController {
  @Get('/mcp/callback')
  async callback(req: Request) {
    return this.handleCallback(req);
  }

  @Get('/dev-test/callback')
  async devTestCallback(req: Request) {
    return this.handleCallback(req);
  }

  private async handleCallback(req: Request) {
    const url = new URL(req.url);
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (error === 'access_denied') {
      logger.info('MCP authorization was denied');
      return redirectToCallback('denied', { message: 'you denied access. nothing was connected.' });
    }
    if (error || !code || !state) {
      logger.info('MCP authorization was cancelled or incomplete');
      return redirectToCallback('error', { message: 'the authorization request was cancelled or incomplete. nothing was connected.' });
    }
    try {
      const result = await userPluginService.finishMcpOAuthCallback(code, state);
      if (result.kind === 'custom') {
        const word = result.toolCount === 1 ? 'tool' : 'tools';
        return redirectToCallback('connected', {
          message: `the custom mcp server is connected. ${result.toolCount} ${word} listed. only your tool choices are saved.`,
          connectionId: result.connectionId,
        });
      }
      return redirectToCallback('connected');
    } catch (err) {
      const codeName = err instanceof UserPluginError ? err.code : undefined;
      const message = err instanceof UserPluginError ? err.message : 'the server could not be connected.';
      logger.info('MCP authorization could not be completed', { code: codeName, error: message });
      if (codeName === 'expired') {
        return redirectToCallback('expired', { message: 'this authorization request expired. nothing was connected.' });
      }
      if (codeName === 'invalid') {
        const normalized = message.endsWith('.') ? message : `${message}.`;
        return redirectToCallback('invalid', { message: `${normalized[0]!.toLowerCase()}${normalized.slice(1)} nothing was connected.` });
      }
      return redirectToCallback('error', { message: 'the server could not be connected. nothing was connected.' });
    }
  }
}
