import { describe, expect, it, mock } from 'bun:test';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod-v4';

import { clientRequestedProgress, mcpProgress } from '../mcp/mcp.progress';

let seen: ServerContext | undefined;

// Stand in for the real tool surface, whose services need a database.
mock.module('../mcp/mcp.tools', () => ({
  registerMcpTools(server: McpServer) {
    (server as unknown as { registerTool: (...args: unknown[]) => void }).registerTool(
      'probe',
      { description: 'Probe.', inputSchema: z.object({}).strict() },
      async (_input: unknown, ctx: ServerContext) => {
        seen = ctx;
        // What create_intent, resume_intent and the accept tools do first.
        await mcpProgress(ctx)('Working...');
        return { content: [{ type: 'text', text: `progress=${clientRequestedProgress(ctx)}` }] };
      },
    );
  },
}));

const { personalAgentTools } = await import('./personal-agent.tools');

describe('personalAgentTools', () => {
  it('hands each handler the request context an MCP server would', async () => {
    const { tools, changed } = personalAgentTools('user-1');
    const abort = new AbortController();
    const probe = tools.find((entry) => entry.name === 'probe')!;

    expect((await probe.execute('call-1', {}, abort.signal)).content).toEqual([{ type: 'text', text: 'progress=false' }]);
    expect(seen?.mcpReq.signal).toBe(abort.signal);
    expect(changed).toEqual(['probe']);
  });

  it('still supplies a signal when the caller passes none', async () => {
    const { tools } = personalAgentTools('user-1');
    const probe = tools.find((entry) => entry.name === 'probe')!;

    expect((await probe.execute('call-1', {})).content).toEqual([{ type: 'text', text: 'progress=false' }]);
    expect(seen?.mcpReq.signal.aborted).toBe(false);
  });
});
