import { ago, firstName } from '../ui';

export type Turn = { turnIndex: number; seatUserId: string; action: string; message: string; createdAt?: string };
export type Negotiation = {
  opportunityId: string;
  outcome?: string | null;
  yourTurn?: boolean;
  awaitingUserId?: string | null;
  turnCount: number;
  updatedAt?: string;
  introducer?: { name?: string | null } | null;
  counterparty: { userId: string; name?: string | null; avatar?: string | null; bio?: string | null; location?: string | null; statement?: string };
  turns?: Turn[];
};

/** The web's agent log: turns on a dashed rail, yours a filled square, theirs hollow. */
export function AgentLog({ negotiation }: { negotiation: Negotiation }) {
  const turns = negotiation.turns ?? [];
  const theirs = negotiation.counterparty.userId;
  if (!turns.length) return <div class="ix-empty">no turns yet.</div>;
  return (
    <div class="ix-alog" aria-label="agent log">
      <div class="ix-rail">
        {turns.map((turn) => {
          const own = turn.seatUserId !== theirs;
          return (
            <div key={turn.turnIndex} class={`ix-le${own ? ' own' : ''}`}>
              <div class="ix-lh">
                {own ? 'your agent' : `${firstName(negotiation.counterparty.name)}'s agent`} · {turn.action}
                {turn.createdAt && <> · {ago(turn.createdAt)}</>}
              </div>
              <div class="ix-lm">{turn.message}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}


