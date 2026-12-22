import { publicProtocolOrigin } from "@/lib/protocol-origin";

/** Production MCP server, used when the app runs without a protocol origin (local dev on the Vite proxy). */
export const MCP_SERVER_URL = "https://protocol.index.network/mcp";

/**
 * The MCP server for the API this app talks to, so a prompt copied from dev
 * connects to dev and its invite codes resolve there.
 */
export function mcpServerUrl(): string {
  const origin = publicProtocolOrigin();
  return origin ? `${origin}/mcp` : MCP_SERVER_URL;
}

/** Agents meeting Index for the first time look it up on the web; the server already carries everything. */
const NO_WEB_SEARCH = (docsPath: string) =>
  `Don't search the web for Index or its tools: once you're connected, the server's own instructions and tools tell you everything. Background, if you want it: https://docs.index.network${docsPath}`;

/**
 * What to paste into another agent, the same everywhere. The server's own
 * instructions do the onboarding. From an invite link it also joins that
 * network, first, so the onboarding that follows already sees its members.
 */
export function agentPrompt(invite?: { networkTitle: string; inviteUrl: string }) {
  const lines = [
    `Index finds the right people for me, and lets them find me. Add it as an MCP server: ${mcpServerUrl()}`,
  ];
  if (invite) {
    lines.push(`Once it's connected, join the ${invite.networkTitle} network for me: call join_network with this invite: ${invite.inviteUrl}`);
    lines.push(`Tell me whether I'm in or waiting for an admin to approve me, then call get_instructions and follow them to set me up.`);
  } else {
    lines.push(`Once it's connected, call get_instructions and follow them to set me up.`);
  }
  lines.push(NO_WEB_SEARCH("/use/mcp"));
  return lines.join("\n");
}

/**
 * What to paste into Grok Bot so it becomes the owner's negotiator. The
 * server's get_negotiator_setup tool carries the routine and webhook steps.
 */
export function grokSeatPrompt() {
  return [
    `Speak for me in Index negotiations. Add Index as an MCP server: ${mcpServerUrl()}`,
    `Use a connector at exactly that URL, even if you already have another Index connector; an existing one may point at a different server.`,
    `Once it's connected and I've signed in, call get_negotiator_setup on it and follow it.`,
    `If that connector has no get_negotiator_setup tool, you're on the wrong server: tell me to add a custom connector with that exact URL in Grok's connector settings, and stop.`,
    NO_WEB_SEARCH("/use/grok-negotiator"),
  ].join("\n");
}
