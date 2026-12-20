import { COLLECTIVE_ID_KEY, and, db, eq, inArray, intentNetworks, intents, isNull, networkJoinRequests, networkMembers, networks, schema, sql, users } from './database.shared';

/** The Better Auth provider id Agent Village sign-ins are recorded under. */
export const AGENT_VILLAGE_PROVIDER = 'agent-village';
/** The name Agent Village gives the API key it creates for a member's agent. */
export const AGENT_VILLAGE_KEY_NAME = 'agentvillage';
/** An account made by an Agent Village sign-in is created within this of its user row. */
const CREATED_TOGETHER_MS = 60_000;

export interface Collective {
  id: string;
  name: string | null;
}

/** What an erase came to: the whole account, or only what Agent Village brought to an account of the person's own. */
export type EraseResult =
  | { kind: 'erased'; sessionTokens: string[] }
  | { kind: 'detached'; sessionTokens: string[]; networkIds: string[] };

/**
 * Agent Village's side of the database: one invite-only network per collective
 * (tagged in `networks.metadata` by COLLECTIVE_ID_KEY), the person behind an
 * Agent Village `sub`, and erasing a person when Agent Village asks.
 */
export class AgentVillageDatabaseAdapter {
  /** The live network of each collective id that has one. */
  async collectiveNetworks(collectiveIds: string[]): Promise<Map<string, { networkId: string; title: string }>> {
    if (collectiveIds.length === 0) return new Map();
    const rows = await db
      .select({ networkId: networks.id, title: networks.title, collectiveId: sql<string>`${networks.metadata} ->> ${COLLECTIVE_ID_KEY}` })
      .from(networks)
      .where(and(isNull(networks.deletedAt), inArray(sql<string>`${networks.metadata} ->> ${COLLECTIVE_ID_KEY}`, collectiveIds)));
    return new Map(rows.map((row) => [row.collectiveId, { networkId: row.networkId, title: row.title }]));
  }

  /**
   * Make sure each collective has its network: an invite-only one is created for
   * a collective without one, titled by its name (or its id until a name is
   * known), and an existing one takes a collective's new name.
   */
  async ensureCollectiveNetworks(collectives: Collective[]): Promise<void> {
    if (collectives.length === 0) return;
    const existing = await this.collectiveNetworks(collectives.map((c) => c.id));
    for (const collective of collectives) {
      const found = existing.get(collective.id);
      if (found) {
        if (collective.name && collective.name !== found.title) {
          await db.update(networks).set({ title: collective.name, updatedAt: new Date() }).where(eq(networks.id, found.networkId));
        }
        continue;
      }
      // One transaction per collective, under a lock on its id, so two sign-ins at once make one network.
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`agent-village-collective:${collective.id}`}, 0))`);
        const [again] = await tx
          .select({ id: networks.id })
          .from(networks)
          .where(and(isNull(networks.deletedAt), sql`${networks.metadata} ->> ${COLLECTIVE_ID_KEY} = ${collective.id}`))
          .limit(1);
        if (again) return;
        await tx.insert(networks).values({
          title: collective.name || collective.id,
          permissions: { joinPolicy: 'invite_only', invitationLink: { code: crypto.randomUUID() } },
          metadata: { [COLLECTIVE_ID_KEY]: collective.id },
        });
      });
    }
  }

  /** The Index user an Agent Village `sub` signed in as, if any. */
  async userIdForSubject(sub: string): Promise<string | null> {
    const [row] = await db
      .select({ userId: schema.accounts.userId })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.providerId, AGENT_VILLAGE_PROVIDER), eq(schema.accounts.accountId, sub)))
      .limit(1);
    return row?.userId ?? null;
  }

  /**
   * Erase a person for Agent Village. When the account exists only because of
   * Agent Village (made by its sign-in, no other way in), it goes entirely: the
   * user row and everything about them, their opportunities and conversations
   * included. When it is the person's own Index account that an Agent Village
   * sign-in joined by email, only what Agent Village brought goes: its sign-in,
   * its key, the collective networks' memberships and every intent made in one.
   *
   * @returns The kind of erase, and the session tokens to clear from the session cache.
   */
  async erase(userId: string): Promise<EraseResult> {
    return db.transaction(async (tx) => {
      const [user] = await tx.select({ id: users.id, email: users.email, createdAt: users.createdAt }).from(users).where(eq(users.id, userId)).for('update');
      if (!user) return { kind: 'erased', sessionTokens: [] };
      const accounts = await tx.select({ providerId: schema.accounts.providerId, createdAt: schema.accounts.createdAt }).from(schema.accounts).where(eq(schema.accounts.userId, userId));
      const ours = accounts.find((a) => a.providerId === AGENT_VILLAGE_PROVIDER);
      const onlyOurs =
        !!ours &&
        accounts.every((a) => a.providerId === AGENT_VILLAGE_PROVIDER) &&
        Math.abs(ours.createdAt.getTime() - user.createdAt.getTime()) <= CREATED_TOGETHER_MS;

      if (!onlyOurs) {
        const collectiveNetworkIds = sql`select id from ${networks} where ${networks.metadata} ? ${COLLECTIVE_ID_KEY}`;
        const left = await tx.delete(networkMembers)
          .where(and(eq(networkMembers.userId, userId), sql`${networkMembers.networkId} in (${collectiveNetworkIds})`))
          .returning({ networkId: networkMembers.networkId });
        await tx.delete(networkJoinRequests)
          .where(and(eq(networkJoinRequests.userId, userId), sql`${networkJoinRequests.networkId} in (${collectiveNetworkIds})`));
        // Intents made in a collective, wherever else they were linked since.
        const made = sql`select ${intentNetworks.intentId} from ${intentNetworks} where ${intentNetworks.networkId} in (${collectiveNetworkIds})`;
        const collectiveIntents = await tx.select({ id: intents.id }).from(intents).where(and(eq(intents.userId, userId), sql`${intents.id} in (${made})`));
        await deleteIntents(tx, collectiveIntents.map((i) => i.id));
        await tx.delete(schema.apikeys).where(and(eq(schema.apikeys.referenceId, userId), eq(schema.apikeys.name, AGENT_VILLAGE_KEY_NAME)));
        await tx.delete(schema.accounts).where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, AGENT_VILLAGE_PROVIDER)));
        return { kind: 'detached', sessionTokens: [], networkIds: left.map((row) => row.networkId) };
      }

      const sessions = await tx.select({ token: schema.sessions.token }).from(schema.sessions).where(eq(schema.sessions.userId, userId));
      const agentIds = (await tx.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.ownerId, userId))).map((a) => a.id);
      const parties = [userId, ...agentIds];

      // Conversations: a DM or a chat with at most one other person goes whole; in a larger group only their part goes.
      const theirs = await tx.execute(sql`
        select p.conversation_id as id,
          (c.dm_pair is not null or (select count(*) from conversation_participants o
             where o.conversation_id = p.conversation_id and o.participant_type = 'user' and o.participant_id <> ${userId}) <= 1) as whole
        from conversation_participants p join conversations c on c.id = p.conversation_id
        where p.participant_id in ${parties}
      `) as unknown as Array<{ id: string; whole: boolean }>;
      const whole = [...new Set(theirs.filter((c) => c.whole).map((c) => c.id))];
      if (whole.length > 0) await tx.execute(sql`delete from conversations where id in ${whole}`);
      await tx.execute(sql`delete from messages where sender_id in ${parties}`);
      await tx.execute(sql`delete from conversation_participants where participant_id in ${parties}`);

      // Opportunities and proposals they are part of: what was found about them is theirs too.
      const party = JSON.stringify([{ userId }]);
      await tx.execute(sql`delete from opportunities where actors @> ${party}::jsonb`);
      await tx.execute(sql`delete from opportunity_proposals where actors @> ${party}::jsonb`);

      const own = await tx.select({ id: intents.id }).from(intents).where(eq(intents.userId, userId));
      await deleteIntents(tx, own.map((i) => i.id));
      await tx.delete(networkMembers).where(eq(networkMembers.userId, userId));
      await tx.delete(networkJoinRequests).where(eq(networkJoinRequests.userId, userId));
      await tx.execute(sql`delete from email_events where user_id = ${userId}`);
      await tx.execute(sql`delete from mcp_tool_calls where user_id = ${userId}`);
      await tx.execute(sql`delete from verifications where identifier = ${user.email}`);
      // The rest (sessions, keys, accounts, agents, negotiations, contacts, socials, settings, budgets) goes with the row.
      await tx.delete(users).where(eq(users.id, userId));
      return { kind: 'erased', sessionTokens: sessions.map((s) => s.token) };
    });
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Delete intents and the rows that point at them without a cascade. */
async function deleteIntents(tx: Tx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.delete(intentNetworks).where(inArray(intentNetworks.intentId, ids));
  await tx.execute(sql`delete from question_group_members where intent_id in ${ids}`);
  await tx.delete(intents).where(inArray(intents.id, ids));
}

export const agentVillageDatabaseAdapter = new AgentVillageDatabaseAdapter();
