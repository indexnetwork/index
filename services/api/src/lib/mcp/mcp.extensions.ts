/**
 * ChatGPT's MCP extensions (openai/mcp-extensions): composer @-mentions and
 * extended forms. Both stay behind the MCP Apps flag, so only dev serves them.
 */
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, type ClientCapabilities, type InputRequiredResult, type ResourceLink, type ServerCapabilities, type ServerContext } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';

export const MENTION_SEARCH_TOOL = 'search_mentions';

/** The deprecated per-tool marker, still honoured by hosts that predate the capability. */
export const MENTION_SEARCH_META = { 'openai/extensions': { 'mentions/search': {} } };

/** Tell ChatGPT which tool fills its @ picker. */
export function registerMentionsCapability(server: McpServer): void {
  const mentions = { 'openai/mentions': { searchTool: MENTION_SEARCH_TOOL, searchHint: 'your matches and intents' } };
  // Older-protocol hosts may read `experimental` instead of `extensions`; advertise both.
  server.server.registerCapabilities({ extensions: mentions, experimental: mentions } as ServerCapabilities);
}

const isFormCapable = (value: unknown): boolean => Boolean(value && typeof value === 'object' && 'form' in value);

/**
 * Whether this request may carry an OpenAI form. Forms ride MRTR only, which
 * needs the 2026-07-28 per-request envelope declaring both form elicitation
 * and the openai/elicitation extension. Older requests reach a stateless
 * server with no capabilities and no way to ask back, so they get text.
 */
export function formsSupported(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return isFormCapable(capabilities?.elicitation) && isFormCapable(capabilities?.extensions?.['openai/elicitation']);
}

/** The input request key the answer comes back under. */
export const ANSWER_KEY = 'answer';

/**
 * One tap question as an OpenAI form: a single choice, or several when the
 * question allows it. Options only, never a free-text field.
 */
export function questionForm(prompt: string, options: readonly string[], multiple: boolean): InputRequiredResult {
  const choices = options.map((option) => ({ const: option, title: option }));
  const answer = multiple
    ? { type: 'array', title: 'Pick any', items: { anyOf: choices }, minItems: 1, maxItems: choices.length }
    : { type: 'string', title: 'Pick one', oneOf: choices };
  return inputRequired({
    inputRequests: {
      [ANSWER_KEY]: inputRequired.elicit({
        mode: 'form',
        message: prompt,
        // OpenAI reads the real schema from _meta; the MCP field must stay empty.
        requestedSchema: { type: 'object', properties: {} },
        _meta: { 'openai/elicitation': { requestedSchema: { type: 'object', properties: { answer }, required: ['answer'] } } },
      }),
    },
  });
}

/** The picked options, in the question's order. Anything that is not one of them is dropped. */
export function pickedOptions(content: Record<string, unknown> | undefined, options: readonly string[]): string[] {
  const raw = content?.answer;
  const values = new Set((Array.isArray(raw) ? raw : [raw]).filter((value): value is string => typeof value === 'string'));
  return options.filter((option) => values.has(option));
}

/** "a", "a and b", "a, b and c": how the Index app saves several picks. */
export function joinPicked(picked: readonly string[]): string {
  return picked.length < 2 ? picked.join('') : `${picked.slice(0, -1).join(', ')} and ${picked[picked.length - 1]}`;
}

/** Only https images can be a mention's icon. */
function icon(src: string | null | undefined): Pick<ResourceLink, 'icons'> {
  return src?.startsWith('https://') ? { icons: [{ src }] } : {};
}

/** A match as an @-mention: the person, plus the ids the model acts on. */
export function matchMention(match: { opportunityId: string; url: string; state: string; peer: { userId: string; name: string; avatar?: string | null } }): ResourceLink {
  return {
    type: 'resource_link',
    uri: match.url,
    name: match.peer.name,
    title: match.peer.name,
    description: `Match with ${match.peer.name} (${match.state}). opportunityId ${match.opportunityId}, person userId ${match.peer.userId}.`,
    ...icon(match.peer.avatar),
    _meta: { 'index/kind': 'match', opportunityId: match.opportunityId, userId: match.peer.userId },
  };
}

/** An intent as an @-mention: its label, full text, and id. */
export function intentMention(intent: { id: string; url: string; label: string; text: string }): ResourceLink {
  return {
    type: 'resource_link',
    uri: intent.url,
    name: intent.label,
    title: intent.label,
    description: `Intent ${intent.id}: ${intent.text}`,
    _meta: { 'index/kind': 'intent', intentId: intent.id },
  };
}
