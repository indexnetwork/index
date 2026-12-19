import { env } from './env';

/** Join request states the steward routes list. */
export type JoinRequestStatus = 'pending' | 'waitlisted' | 'blocked';
export type StewardDecision = 'admit' | 'waitlist' | 'block';

/** One join request, as `GET /networks/:id/steward/join-requests` returns it. */
export interface JoinRequest {
  userId: string;
  name: string;
  bio: string | null;
  status: JoinRequestStatus | 'declined' | 'admitted';
  source: 'request' | 'link';
  reason: string | null;
  /** ISO timestamp. */
  createdAt: string;
}

/** Who an applicant would meet here, one plain line each. */
export interface TrialMatchResult {
  matches: { reason: string }[];
  intentCount: number;
}

/** One message of the steward chat. */
export interface ChatMessage {
  id: string;
  conversationId: string;
  sessionId: string | null;
  senderId: string;
  role: 'user' | 'agent';
  parts: Array<{ kind: string; text?: string } & Record<string, unknown>>;
  metadata: Record<string, unknown> | null;
  extensions: unknown;
  /** ISO timestamp. */
  createdAt: string;
}

/** A refused or failed call to the Index API. */
export class IndexApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'IndexApiError';
  }
}

/** How long one API call may take. */
const TIMEOUT_MS = 30_000;

/**
 * The Index API as one network's steward sees it: its own key, its own
 * network's steward routes. Every method throws {@link IndexApiError} on a
 * non-2xx answer.
 */
export class IndexClient {
  constructor(readonly networkId: string, private readonly apiKey: string) {}

  /** Join requests waiting on a decision, or those in one state. */
  async joinRequests(status?: JoinRequestStatus): Promise<JoinRequest[]> {
    const query = status ? `?status=${status}` : '';
    const body = await this.call<{ requests: JoinRequest[] }>('GET', `/join-requests${query}`);
    return body.requests;
  }

  /** Waitlisted join requests. */
  waitlist(): Promise<JoinRequest[]> {
    return this.joinRequests('waitlisted');
  }

  /** Who an applicant would meet here. Persists nothing. */
  trialMatch(userId: string): Promise<TrialMatchResult> {
    return this.call('POST', '/trial-match', { userId });
  }

  /** Admit, waitlist or block an applicant. */
  decide(userId: string, decision: StewardDecision, reason: string): Promise<{ status: 'member' | 'waitlisted' | 'blocked' }> {
    return this.call('POST', '/decide', { userId, decision, reason });
  }

  /** Take back an admit or a block; the person goes back to the waitlist. */
  undo(userId: string): Promise<{ status: 'waitlisted' }> {
    return this.call('POST', '/undo', { userId });
  }

  /** Remove a member; with `block`, they cannot come back. */
  removeMember(memberId: string, options: { block: boolean; reason: string }): Promise<{ ok: true }> {
    return this.call('DELETE', `/members/${encodeURIComponent(memberId)}`, { block: options.block, reason: options.reason });
  }

  /** The steward chat, oldest first; with `after`, only messages after that one. */
  async chatMessages(after?: string): Promise<ChatMessage[]> {
    const query = after ? `?after=${encodeURIComponent(after)}` : '';
    const body = await this.call<{ messages: ChatMessage[] }>('GET', `/chat${query}`);
    return body.messages;
  }

  /** Post into the steward chat as the steward. */
  postChat(text: string, metadata?: Record<string, unknown>): Promise<{ messageId: string }> {
    return this.call('POST', '/chat', metadata === undefined ? { text } : { text, metadata });
  }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const url = `${env.INDEX_API_URL}/networks/${encodeURIComponent(this.networkId)}/steward${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        'x-api-key': this.apiKey,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.json().then((j) => { const e = (j as { error?: unknown } | null)?.error; return typeof e === 'string' ? e : ''; }, () => '');
      throw new IndexApiError(`${method} ${path} answered ${response.status}${detail ? `: ${detail}` : ''}`, response.status);
    }
    return (await response.json()) as T;
  }
}
