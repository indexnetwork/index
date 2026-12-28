/**
 * A steward decision line, said in full: who it is about, what was decided,
 * and who here they match, on what. Read when shown, not when written, so a
 * deleted account or intent drops out with it.
 */
export interface StewardAbout {
  userId: string;
  name: string;
  decision: string | null;
  reason: string | null;
  matches: { wants: string; with: { userId: string; name: string }; theirs: string }[];
}

/** What {@link describeStewardMessages} needs to name people and intents. */
export interface StewardNames {
  namesOf(userIds: string[]): Promise<Map<string, string>>;
  statementsOf(intentIds: string[]): Promise<Map<string, string>>;
}

type Meta = { kind?: unknown; userId?: unknown; decision?: unknown; reason?: unknown; matches?: unknown };

/**
 * Add `about` to each steward decision line whose person's account still exists.
 * @param messages - Steward chat messages, with their metadata.
 * @param names - Where names and intent statements come from.
 * @returns The same messages, decision lines carrying `about`.
 */
export async function describeStewardMessages<M extends { metadata?: unknown }>(messages: M[], names: StewardNames): Promise<Array<M & { about?: StewardAbout }>> {
  const decisions = messages.map((message) => {
    const meta = message.metadata as Meta | null | undefined;
    if (meta?.kind !== 'decision' || typeof meta.userId !== 'string') return null;
    const matches = Array.isArray(meta.matches)
      ? (meta.matches as Array<Record<string, unknown>>).filter((m) =>
        typeof m?.intentId === 'string' && typeof m.counterpartUserId === 'string' && typeof m.counterpartIntentId === 'string') as Array<{ intentId: string; counterpartUserId: string; counterpartIntentId: string }>
      : [];
    return {
      userId: meta.userId,
      decision: typeof meta.decision === 'string' ? meta.decision : null,
      reason: typeof meta.reason === 'string' ? meta.reason : null,
      matches,
    };
  });
  const userIds = new Set<string>();
  const intentIds = new Set<string>();
  for (const d of decisions) {
    if (!d) continue;
    userIds.add(d.userId);
    for (const m of d.matches) {
      userIds.add(m.counterpartUserId);
      intentIds.add(m.intentId);
      intentIds.add(m.counterpartIntentId);
    }
  }
  const [people, statements] = await Promise.all([names.namesOf([...userIds]), names.statementsOf([...intentIds])]);
  return messages.map((message, index) => {
    const d = decisions[index];
    const name = d ? people.get(d.userId) : undefined;
    if (!d || !name) return message;
    const matches = d.matches.flatMap((m) => {
      const withName = people.get(m.counterpartUserId);
      const wants = statements.get(m.intentId);
      const theirs = statements.get(m.counterpartIntentId);
      return withName && wants && theirs ? [{ wants, with: { userId: m.counterpartUserId, name: withName }, theirs }] : [];
    });
    return { ...message, about: { userId: d.userId, name, decision: d.decision, reason: d.reason, matches } };
  });
}
