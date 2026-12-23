import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod-v4';

import { registerMcpTools } from '../mcp/mcp.tools';
import type { McpPrincipal } from '../mcp/mcp.types';

/** One Index MCP tool as `registerMcpTools` declared it. */
interface RecordedTool {
  name: string;
  description: string;
  inputSchema?: z.ZodType;
  readOnly: boolean;
  handler: (input: unknown, ctx: ServerContext) => Promise<CallToolResult> | CallToolResult;
}

/**
 * The request context an MCP server hands every handler, for a call made in
 * process. Handlers read `ctx.mcpReq` for progress and cancellation, so calling
 * one without it throws. No progress token: there is no MCP client to notify.
 */
function inProcessContext(signal?: AbortSignal): ServerContext {
  return {
    mcpReq: { signal: signal ?? new AbortController().signal, notify: () => Promise.resolve() },
  } as unknown as ServerContext;
}

/**
 * Collect the Index MCP tools for one owner without running an MCP server.
 * `registerMcpTools` only calls `registerTool`, so a recorder stands in for
 * the server and the personal agent gets exactly the MCP surface: same checks,
 * same results, nothing reimplemented.
 *
 * @param principal - The owner every tool acts for.
 * @returns The tools, in registration order.
 */
function recordMcpTools(principal: McpPrincipal): RecordedTool[] {
  const recorded: RecordedTool[] = [];
  const recorder = {
    registerTool(
      name: string,
      config: { description?: string; inputSchema?: z.ZodType; annotations?: { readOnlyHint?: boolean } },
      handler: RecordedTool['handler'],
    ) {
      recorded.push({
        name,
        description: config.description ?? '',
        inputSchema: config.inputSchema,
        readOnly: config.annotations?.readOnlyHint === true,
        handler,
      });
    },
  };
  registerMcpTools(recorder as unknown as McpServer, principal);
  return recorded;
}

/** A tool's input as JSON Schema for the model; anything zod can't express is left open. */
function toJsonSchema(schema?: z.ZodType): Record<string, unknown> {
  if (!schema) return { type: 'object', properties: {} };
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: 'input', target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
  return rest;
}

/** The text a tool result carries, flagged when the tool reported an error. */
function resultText(result: CallToolResult): string {
  const text = result.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n\n');
  return result.isError ? `ERROR: ${text}` : text;
}

/** A tool's text as the model reads it; an error is flagged as one. */
function textResult(text: string, isError: boolean) {
  return { content: [{ type: 'text' as const, text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

export interface PersonalAgentTools {
  tools: AgentTool[];
  /** Names of tools that changed something, in call order. */
  changed: string[];
}

/**
 * The Index MCP tools as pi-agent-core tools for one owner's personal agent.
 *
 * Tools whose description starts "Agent tool" are for scheduled agent work
 * (the MCP instructions say never to call them on a person's request), so the
 * personal agent never sees them.
 *
 * @param userId - The signed-in owner.
 * @returns The tool set, and a log of the calls that changed something.
 */
export function personalAgentTools(userId: string): PersonalAgentTools {
  const principal: McpPrincipal = { userId, authKind: 'session' };
  const changed: string[] = [];
  const tools: AgentTool[] = [];
  for (const entry of recordMcpTools(principal)) {
    if (entry.description.startsWith('Agent tool')) continue;
    tools.push({
      name: entry.name,
      label: entry.name,
      description: entry.description,
      parameters: toJsonSchema(entry.inputSchema),
      // One call at a time: a change must land before the lookup after it.
      executionMode: 'sequential',
      execute: async (_callId, raw: unknown, signal?: AbortSignal) => {
        // The MCP server validates before calling a handler; so does this.
        const parsed = entry.inputSchema ? entry.inputSchema.safeParse(raw ?? {}) : { success: true as const, data: raw ?? {} };
        if (!parsed.success) return textResult(`ERROR: invalid input for ${entry.name}: ${parsed.error.message}`, true);
        const result = await entry.handler(parsed.data, inProcessContext(signal));
        if (!entry.readOnly && !result.isError) changed.push(entry.name);
        return textResult(resultText(result), result.isError === true);
      },
    });
  }
  return { tools, changed };
}
