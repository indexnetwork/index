/** The credential behind an MCP call, which a later event delivery re-checks. */
export interface McpCredential {
  kind: 'api_key' | 'oauth' | 'session';
  /** API key id, OAuth client id, or device session id. */
  id: string;
}

/** Authenticated identity available to every Index MCP tool. */
export interface McpPrincipal {
  userId: string;
  authKind: 'api_key' | 'session';
  /** Absent for a web-app JWT, which names no revocable credential. */
  credential?: McpCredential;
  /** Set on the owner's first tool call, whose result then carries onboarding. */
  onboarding?: boolean;
  /** Profile fields still empty, set at most daily so the result reminds the owner's agent. */
  profileMissing?: Array<'intro' | 'location' | 'links'>;
}

/** Where the last MCP call of a user is kept, so the web's connect dialog can see an agent arrive. */
export const mcpLastCallKey = (userId: string) => `mcp:last-call:${userId}`;
