import { sql } from 'drizzle-orm';

import db from '../lib/drizzle/drizzle';

/**
 * Read-only queries behind the staff funnel page. Every number on that page is
 * folded from these rows, so a step means exactly what the SQL below says.
 *
 * A "seat" is one person's side of one opportunity (a match). Steps, per seat:
 * found (the opportunity exists), agents agreed (an `agreed` event), said yes
 * (their own `committed` event), intro (status `accepted`: both said yes), and
 * talked (both wrote in their direct conversation after the intro).
 */

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? (result as Row[]);

/** One person in one scope (`all`, or a network id) with the first time they reached each step. */
export interface FunnelPersonRow {
  scope: string;
  userId: string;
  name: string;
  username: string | null;
  email: string;
  joinedAt: Date;
  /** How they arrived: `mcp` when an agent connected for them within an hour of joining Index, else `web`. */
  source: FunnelSource;
  firstIntentAt: Date | null;
  /** Has an intent shared with at least one network. */
  shared: boolean;
  /** At least one intent finished its first discovery run. */
  discovered: boolean;
  /** At least one intent is neither archived nor paused. */
  active: boolean;
  firstFoundAt: Date | null;
  firstAgreedAt: Date | null;
  firstYesAt: Date | null;
  firstIntroAt: Date | null;
  firstTalkAt: Date | null;
  nFound: number;
  nAgentDeclined: number;
  nExpiredUnagreed: number;
  nNegotiating: number;
  nAgreed: number;
  nWaitingMe: number;
  nPassed: number;
  nExpiredUnanswered: number;
  nMyYes: number;
  nOtherPending: number;
  nOtherPassed: number;
  nYesExpired: number;
  nIntros: number;
  nIntroNone: number;
  nIntroOne: number;
  nIntroBoth: number;
  msgsAfterIntro: number;
}

/** One of a single person's matches, for the person lens. */
export interface FunnelSeatRow {
  opportunityId: string;
  status: string;
  otherId: string | null;
  otherName: string | null;
  otherUsername: string | null;
  network: string | null;
  foundAt: Date;
  agreedAt: Date | null;
  myYesAt: Date | null;
  otherYes: boolean;
  introAt: Date | null;
  meWroteAt: Date | null;
  otherWroteAt: Date | null;
  talkAt: Date | null;
  msgs: number;
}

export type FunnelSource = 'web' | 'mcp';

export interface FunnelNetworkRow { id: string; title: string; members: number }
export interface FunnelUserHit { id: string; name: string; username: string | null; email: string }

const SNAPSHOT_SQL = `
with
u as (select id, name, key as username, email, created_at from users where deleted_at is null),
-- Sign-up always happens in a browser, so "came through MCP" means an agent
-- connected for them within an hour of joining: its first MCP call, an MCP
-- app's OAuth token, or an API key that was then used.
src as (
  select u.id as user_id,
    case when least(
      (select (x.onboarding->>'mcpOnboardedAt')::timestamptz from users x where x.id = u.id),
      (select min(t.created_at) from oauth_access_token t where t.user_id = u.id) at time zone 'UTC',
      (select min(k.created_at) from apikey k where k.reference_id = u.id and k.last_request is not null)
    ) < (u.created_at at time zone 'UTC') + interval '1 hour' then 'mcp' else 'web' end as source
  from u
),
scopes as (
  select 'all'::text as scope, u.id as user_id, u.created_at as joined_at from u
  union all
  select m.network_id, m.user_id, m.created_at
  from network_members m
  join u on u.id = m.user_id
  join networks n on n.id = m.network_id and n.deleted_at is null and n.request_status is null
  where m.deleted_at is null
),
shared as (select distinct intent_id from intent_networks),
it as (
  select 'all'::text as scope, i.user_id, min(i.created_at) as first_intent_at,
    bool_or(sh.intent_id is not null) as shared,
    bool_or(i.first_discovery_succeeded_at is not null) as discovered,
    bool_or(i.archived_at is null and coalesce(i.status::text, 'active') = 'active') as active
  from intents i left join shared sh on sh.intent_id = i.id
  group by i.user_id
  union all
  select x.network_id, i.user_id, min(i.created_at), true,
    bool_or(i.first_discovery_succeeded_at is not null),
    bool_or(i.archived_at is null and coalesce(i.status::text, 'active') = 'active')
  from intents i join intent_networks x on x.intent_id = i.id
  group by x.network_id, i.user_id
),
t as (
  select opportunity_id,
    min(at) filter (where type = 'opened') as opened_at,
    min(at) filter (where type = 'agreed') as agreed_at,
    max(at) filter (where type = 'committed') as last_commit_at
  from opportunity_events group by opportunity_id
),
seat as (
  select o.id as opp_id, o.status::text as status, a->>'userId' as user_id, a->>'networkId' as network_id,
    (select b->>'userId' from jsonb_array_elements(o.actors) b where b->>'userId' is distinct from a->>'userId' limit 1) as other_id,
    coalesce(t.opened_at, o.created_at) as found_at, t.agreed_at,
    case when o.status = 'accepted' then t.last_commit_at end as intro_at
  from opportunities o
  cross join lateral jsonb_array_elements(o.actors) a
  left join t on t.opportunity_id = o.id
),
yes as (select opportunity_id, actor_user_id, at from opportunity_events where type = 'committed'),
seat2 as (
  select s.*, my.at as my_yes_at
  from seat s left join yes my on my.opportunity_id = s.opp_id and my.actor_user_id = s.user_id
),
talk as (
  select s.opp_id, s.user_id,
    (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_id = s.user_id and m.created_at >= s.intro_at) as me_at,
    (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_id = s.other_id and m.created_at >= s.intro_at) as other_at,
    (select count(*) from messages m where m.conversation_id = c.id and m.created_at >= s.intro_at) as msgs
  from seat2 s
  join conversations c on c.dm_pair = least(s.user_id, s.other_id) || ':' || greatest(s.user_id, s.other_id)
  where s.intro_at is not null
),
seat3 as (
  select s.*, tk.me_at, tk.other_at, coalesce(tk.msgs, 0) as msgs,
    case when tk.me_at is not null and tk.other_at is not null then greatest(tk.me_at, tk.other_at) end as talk_at
  from seat2 s left join talk tk on tk.opp_id = s.opp_id and tk.user_id = s.user_id
),
scoped_seat as (
  select 'all'::text as scope, s.* from seat3 s
  union all
  select s.network_id, s.* from seat3 s where s.network_id is not null
),
agg as (
  select scope, user_id,
    min(found_at) as first_found_at, min(agreed_at) as first_agreed_at, min(my_yes_at) as first_yes_at,
    min(intro_at) as first_intro_at, min(talk_at) as first_talk_at,
    count(*) as n_found,
    count(*) filter (where agreed_at is null and status = 'rejected') as n_agent_declined,
    count(*) filter (where agreed_at is null and status = 'expired') as n_expired_unagreed,
    count(*) filter (where agreed_at is null and status not in ('rejected', 'expired')) as n_negotiating,
    count(*) filter (where agreed_at is not null) as n_agreed,
    count(*) filter (where agreed_at is not null and my_yes_at is null and status = 'pending') as n_waiting_me,
    count(*) filter (where agreed_at is not null and my_yes_at is null and status = 'rejected') as n_passed,
    count(*) filter (where agreed_at is not null and my_yes_at is null and status = 'expired') as n_expired_unanswered,
    count(*) filter (where my_yes_at is not null) as n_my_yes,
    count(*) filter (where my_yes_at is not null and status = 'pending') as n_other_pending,
    count(*) filter (where my_yes_at is not null and status = 'rejected') as n_other_passed,
    count(*) filter (where my_yes_at is not null and status = 'expired') as n_yes_expired,
    count(*) filter (where intro_at is not null) as n_intros,
    count(*) filter (where intro_at is not null and me_at is null and other_at is null) as n_intro_none,
    count(*) filter (where intro_at is not null and (me_at is null) <> (other_at is null)) as n_intro_one,
    count(*) filter (where talk_at is not null) as n_intro_both,
    coalesce(sum(msgs) filter (where intro_at is not null), 0) as msgs_after_intro
  from scoped_seat group by scope, user_id
)
select sc.scope, sc.user_id, u.name, u.username, u.email, sc.joined_at, src.source,
  it.first_intent_at, it.shared, it.discovered, it.active,
  agg.first_found_at, agg.first_agreed_at, agg.first_yes_at, agg.first_intro_at, agg.first_talk_at,
  agg.n_found, agg.n_agent_declined, agg.n_expired_unagreed, agg.n_negotiating,
  agg.n_agreed, agg.n_waiting_me, agg.n_passed, agg.n_expired_unanswered,
  agg.n_my_yes, agg.n_other_pending, agg.n_other_passed, agg.n_yes_expired,
  agg.n_intros, agg.n_intro_none, agg.n_intro_one, agg.n_intro_both, agg.msgs_after_intro
from scopes sc
join u on u.id = sc.user_id
join src on src.user_id = sc.user_id
left join it on it.scope = sc.scope and it.user_id = sc.user_id
left join agg on agg.scope = sc.scope and agg.user_id = sc.user_id
`;

const date = (v: unknown): Date | null => (v == null ? null : v instanceof Date ? v : new Date(String(v)));
const num = (v: unknown): number => Number(v ?? 0);

function toPerson(r: Row): FunnelPersonRow {
  return {
    scope: String(r.scope),
    userId: String(r.user_id),
    name: String(r.name ?? ''),
    username: (r.username as string | null) ?? null,
    email: String(r.email ?? ''),
    joinedAt: date(r.joined_at) ?? new Date(0),
    source: r.source === 'mcp' ? 'mcp' : 'web',
    firstIntentAt: date(r.first_intent_at),
    shared: r.shared === true,
    discovered: r.discovered === true,
    active: r.active === true,
    firstFoundAt: date(r.first_found_at),
    firstAgreedAt: date(r.first_agreed_at),
    firstYesAt: date(r.first_yes_at),
    firstIntroAt: date(r.first_intro_at),
    firstTalkAt: date(r.first_talk_at),
    nFound: num(r.n_found),
    nAgentDeclined: num(r.n_agent_declined),
    nExpiredUnagreed: num(r.n_expired_unagreed),
    nNegotiating: num(r.n_negotiating),
    nAgreed: num(r.n_agreed),
    nWaitingMe: num(r.n_waiting_me),
    nPassed: num(r.n_passed),
    nExpiredUnanswered: num(r.n_expired_unanswered),
    nMyYes: num(r.n_my_yes),
    nOtherPending: num(r.n_other_pending),
    nOtherPassed: num(r.n_other_passed),
    nYesExpired: num(r.n_yes_expired),
    nIntros: num(r.n_intros),
    nIntroNone: num(r.n_intro_none),
    nIntroOne: num(r.n_intro_one),
    nIntroBoth: num(r.n_intro_both),
    msgsAfterIntro: num(r.msgs_after_intro),
  };
}

export class FunnelDatabaseAdapter {
  /** Every person, once for all of Index and once per live network they belong to. */
  async snapshot(): Promise<FunnelPersonRow[]> {
    return rowsOf(await db.execute(sql.raw(SNAPSHOT_SQL))).map(toPerson);
  }

  /** Live networks with their member counts. */
  async networks(): Promise<FunnelNetworkRow[]> {
    const rows = rowsOf(await db.execute(sql`
      select n.id, n.title, count(m.user_id) as members
      from networks n
      left join network_members m on m.network_id = n.id and m.deleted_at is null
        and exists (select 1 from users u where u.id = m.user_id and u.deleted_at is null)
      where n.deleted_at is null and n.request_status is null
      group by n.id, n.title
      order by count(m.user_id) desc, n.title
    `));
    return rows.map((r) => ({ id: String(r.id), title: String(r.title), members: num(r.members) }));
  }

  /** People whose name, email or handle contains the query. */
  async searchUsers(q: string, limit = 10): Promise<FunnelUserHit[]> {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = rowsOf(await db.execute(sql`
      select id, name, key as username, email from users
      where deleted_at is null and (name ilike ${like} or email ilike ${like} or key ilike ${like})
      order by (name ilike ${q + '%'}) desc, name
      limit ${limit}
    `));
    return rows.map((r) => ({ id: String(r.id), name: String(r.name ?? ''), username: (r.username as string | null) ?? null, email: String(r.email ?? '') }));
  }

  async user(id: string): Promise<FunnelUserHit | null> {
    const [r] = rowsOf(await db.execute(sql`select id, name, key as username, email from users where id = ${id} and deleted_at is null`));
    return r ? { id: String(r.id), name: String(r.name ?? ''), username: (r.username as string | null) ?? null, email: String(r.email ?? '') } : null;
  }

  /** Every match one person has a seat in, with how far it got. */
  async seatsFor(userId: string): Promise<FunnelSeatRow[]> {
    const rows = rowsOf(await db.execute(sql`
      with seat as (
        select o.id as opp_id, o.status::text as status, a->>'networkId' as network_id,
          (select b->>'userId' from jsonb_array_elements(o.actors) b where b->>'userId' is distinct from a->>'userId' limit 1) as other_id,
          o.created_at
        from opportunities o
        cross join lateral jsonb_array_elements(o.actors) a
        where a->>'userId' = ${userId}
      ),
      t as (
        select e.opportunity_id,
          min(e.at) filter (where e.type = 'opened') as opened_at,
          min(e.at) filter (where e.type = 'agreed') as agreed_at,
          max(e.at) filter (where e.type = 'committed') as last_commit_at,
          min(e.at) filter (where e.type = 'committed' and e.actor_user_id = ${userId}) as my_yes_at,
          bool_or(e.type = 'committed' and e.actor_user_id is distinct from ${userId}) as other_yes
        from opportunity_events e
        where e.opportunity_id in (select opp_id from seat)
        group by e.opportunity_id
      ),
      s as (
        select seat.*, coalesce(t.opened_at, seat.created_at) as found_at, t.agreed_at, t.my_yes_at,
          coalesce(t.other_yes, false) as other_yes,
          case when seat.status = 'accepted' then t.last_commit_at end as intro_at
        from seat left join t on t.opportunity_id = seat.opp_id
      )
      select s.opp_id, s.status, s.other_id, ou.name as other_name, ou.key as other_username, n.title as network,
        s.found_at, s.agreed_at, s.my_yes_at, s.other_yes, s.intro_at,
        tk.me_at, tk.other_at, coalesce(tk.msgs, 0) as msgs
      from s
      left join users ou on ou.id = s.other_id
      left join networks n on n.id = s.network_id
      left join lateral (
        select
          (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_id = ${userId} and m.created_at >= s.intro_at) as me_at,
          (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_id = s.other_id and m.created_at >= s.intro_at) as other_at,
          (select count(*) from messages m where m.conversation_id = c.id and m.created_at >= s.intro_at) as msgs
        from conversations c
        where s.intro_at is not null
          and c.dm_pair = least(${userId}, s.other_id) || ':' || greatest(${userId}, s.other_id)
        limit 1
      ) tk on true
      order by s.found_at desc
    `));
    return rows.map((r) => {
      const me = date(r.me_at), other = date(r.other_at);
      return {
        opportunityId: String(r.opp_id),
        status: String(r.status),
        otherId: (r.other_id as string | null) ?? null,
        otherName: (r.other_name as string | null) ?? null,
        otherUsername: (r.other_username as string | null) ?? null,
        network: (r.network as string | null) ?? null,
        foundAt: date(r.found_at) ?? new Date(0),
        agreedAt: date(r.agreed_at),
        myYesAt: date(r.my_yes_at),
        otherYes: r.other_yes === true,
        introAt: date(r.intro_at),
        meWroteAt: me,
        otherWroteAt: other,
        talkAt: me && other ? (me > other ? me : other) : null,
        msgs: num(r.msgs),
      };
    });
  }
}

export const funnelDatabaseAdapter = new FunnelDatabaseAdapter();
