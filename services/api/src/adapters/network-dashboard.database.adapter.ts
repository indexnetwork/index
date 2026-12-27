import { sql, type SQL } from 'drizzle-orm';

import db from '../lib/drizzle/drizzle';

/**
 * Read-only queries behind a network's public dashboard. Every query returns
 * counts or timestamps only: no names, ids or text leave this file, except the
 * intent samples the theme labeler reads (never sent to the page).
 */

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? (result as Row[]);
const num = (value: unknown): number => (value == null ? 0 : Number(value));
const numOrNull = (value: unknown): number | null => (value == null ? null : Number(value));
const iso = (value: unknown): string => new Date(value as string).toISOString();

/** Opportunities that involve the network: one of their actors came through it. */
const netOpps = (networkId: string): SQL => sql`
  select o.id, o.status from opportunities o
  where exists (select 1 from jsonb_array_elements(o.actors) a where a->>'networkId' = ${networkId})
`;

/** An intent the network can see: open, not private, owner still a member. */
const liveIntent = (networkId: string): SQL => sql`
  n.network_id = ${networkId}
  and i.archived_at is null
  and i.is_private = false
  and n.visibility = 'networks_only'
  and (i.status is null or i.status = 'active')
  and exists (
    select 1 from network_members m join users u on u.id = m.user_id
    where m.network_id = ${networkId} and m.user_id = i.user_id
      and m.deleted_at is null and u.deleted_at is null
  )
`;

export type DashboardFeedKind = 'joined' | 'intent' | 'opened' | 'agreed' | 'accepted';

export interface DashboardLiveRow {
  members: number;
  liveIntents: number;
  opportunities7d: number;
  opportunitiesPrev7d: number;
  negotiatingNow: number;
  agentsActiveHour: number;
  outsideAgentsHour: number;
  /** The second line under each number. */
  membersJoined7d: number;
  intentsWritten7d: number;
  negotiationsStarted24h: number;
  agentsActiveDay: number;
  outsideAgentsDay: number;
  feed: Array<{ kind: DashboardFeedKind; at: string }>;
}

export interface DashboardActivityRow {
  daily: Array<{ day: string; intents: number; negotiations: number; agreed: number; opportunities: number }>;
  path: { intents: number; negotiations: number; agreed: number; opportunities: number };
  timing: { medianAgreeSeconds: number | null; medianTurns: number | null; medianIntentToAgreedSeconds: number | null };
  /** 168 cells, Monday 00:00 UTC first, one per hour of the week, last 30 days. */
  heat: number[];
  market: {
    feesTodayCents: number;
    feesDaily: Array<{ day: string; cents: number }>;
    feesWeekCents: number;
    feesPrevWeekCents: number;
  };
  outcomes: { agreed: number; declined: number; closed: number };
  /** Intents open at the end of each of the last 90 days, for the opportunity index. */
  liveByDay: Array<{ day: string; live: number }>;
}

export interface DashboardThemeIntent {
  id: string;
  userId: string;
  text: string;
  createdAt: Date;
  offering: boolean;
  matched: boolean;
  vector: number[];
}

export interface DashboardThemeMarketRow {
  themes: Array<{
    th: number; supply: number; volume7d: number; negotiations30: number; agreed30: number;
    opportunities30: number; opportunitiesAll: number; fees30Cents: number;
  }>;
  /** Opportunities per theme per week; week 0 is the last 7 days. */
  weekly: Array<{ th: number; wk: number; n: number }>;
  /** When each intent's agents first agreed with someone, if ever. */
  firsts: Array<{ id: string; at: string | null }>;
  /** Negotiations between two themes' intents, last 90 days, both directions. */
  flows: Array<{ a: number; b: number; agreed: number; opportunities: number }>;
}

export class NetworkDashboardDatabaseAdapter {
  /**
   * Whether the network exists, whether its owners share the dashboard with
   * anyone, and whether this person is a member or an owner.
   */
  async access(networkId: string, userId: string | null): Promise<{ exists: boolean; shared: boolean; member: boolean; owner: boolean }> {
    const [row] = rowsOf(await db.execute(sql`
      select coalesce((n.metadata->>'publicDashboard')::boolean, false) as shared,
        ${userId ? sql`(select array_to_string(m.permissions, ',') from network_members m where m.network_id = n.id and m.user_id = ${userId} and m.deleted_at is null)` : sql`null`} as perms
      from networks n where n.id = ${networkId} and n.deleted_at is null
    `));
    if (!row) return { exists: false, shared: false, member: false, owner: false };
    const perms = row.perms == null ? null : String(row.perms).split(',');
    return { exists: true, shared: row.shared === true, member: perms !== null, owner: !!perms?.includes('owner') };
  }

  /** Share the dashboard with anyone, or with members only. */
  async setShared(networkId: string, shared: boolean): Promise<void> {
    await db.execute(sql`
      update networks set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('publicDashboard', ${shared}::boolean), updated_at = now()
      where id = ${networkId} and deleted_at is null
    `);
  }

  async live(networkId: string): Promise<DashboardLiveRow> {
    const [counts, feed] = await Promise.all([
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        acc as (
          select max(e.at) as at from opportunity_events e
          join net on net.id = e.opportunity_id and net.status = 'accepted'
          where e.type = 'committed' group by e.opportunity_id
        )
        select
          (select count(*) from network_members m join users u on u.id = m.user_id
            where m.network_id = ${networkId} and m.deleted_at is null and u.deleted_at is null) as members,
          (select count(*) from intent_networks n join intents i on i.id = n.intent_id where ${liveIntent(networkId)}) as live_intents,
          (select count(*) from acc where at > now() - interval '7 days') as opp_7d,
          (select count(*) from acc where at > now() - interval '14 days' and at <= now() - interval '7 days') as opp_prev_7d,
          (select count(*) from net where status = 'negotiating') as negotiating,
          (select count(*) from network_members m join users u on u.id = m.user_id
            where m.network_id = ${networkId} and m.deleted_at is null and u.deleted_at is null
              and m.created_at > now() - interval '7 days') as members_7d,
          (select count(*) from intent_networks n join intents i on i.id = n.intent_id
            where ${liveIntent(networkId)} and n.created_at > now() - interval '7 days') as intents_7d,
          (select count(*) from opportunity_events e join net on net.id = e.opportunity_id
            where e.type = 'opened' and e.at > now() - interval '24 hours') as opened_24h,
          (select count(distinct t.seat_user_id) filter (where t.created_at > now() - interval '1 hour') from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where t.created_at > now() - interval '24 hours') as agents_hour,
          (select count(distinct t.seat_user_id) from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where t.created_at > now() - interval '24 hours') as agents_day,
          (select count(*) filter (where a.last_seen_at > now() - interval '1 hour') from agents a join network_members m on m.user_id = a.owner_id
            and m.network_id = ${networkId} and m.deleted_at is null
            where a.type = 'external' and a.deleted_at is null and a.last_seen_at > now() - interval '24 hours') as outside_hour,
          (select count(*) from agents a join network_members m on m.user_id = a.owner_id
            and m.network_id = ${networkId} and m.deleted_at is null
            where a.type = 'external' and a.deleted_at is null and a.last_seen_at > now() - interval '24 hours') as outside_day
      `),
      // The latest few of each kind, so one burst of negotiations doesn't hide everything else.
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        ev as (
          (select e.type as kind, e.at from opportunity_events e join net on net.id = e.opportunity_id
            where e.type = 'opened' order by e.at desc limit 8)
          union all
          (select e.type as kind, e.at from opportunity_events e join net on net.id = e.opportunity_id
            where e.type = 'agreed' order by e.at desc limit 8)
          union all
          (select 'accepted', max(e.at) as at from opportunity_events e
            join net on net.id = e.opportunity_id and net.status = 'accepted'
            where e.type = 'committed' group by e.opportunity_id order by at desc limit 8)
          union all
          (select 'joined', m.created_at from network_members m
            where m.network_id = ${networkId} and m.deleted_at is null order by m.created_at desc limit 8)
          union all
          (select 'intent', n.created_at from intent_networks n join intents i on i.id = n.intent_id
            where ${liveIntent(networkId)} order by n.created_at desc limit 8)
        )
        select kind, at from ev order by at desc limit 40
      `),
    ]);
    const c = rowsOf(counts)[0] ?? {};
    return {
      members: num(c.members),
      liveIntents: num(c.live_intents),
      opportunities7d: num(c.opp_7d),
      opportunitiesPrev7d: num(c.opp_prev_7d),
      negotiatingNow: num(c.negotiating),
      agentsActiveHour: num(c.agents_hour),
      outsideAgentsHour: num(c.outside_hour),
      membersJoined7d: num(c.members_7d),
      intentsWritten7d: num(c.intents_7d),
      negotiationsStarted24h: num(c.opened_24h),
      agentsActiveDay: num(c.agents_day),
      outsideAgentsDay: num(c.outside_day),
      feed: rowsOf(feed).map((r) => ({ kind: String(r.kind) as DashboardFeedKind, at: iso(r.at) })),
    };
  }

  async activity(networkId: string): Promise<DashboardActivityRow> {
    const [daily, timing, heat, fees, outcomes, liveByDay] = await Promise.all([
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        ev as (
          select e.type as kind, e.at from opportunity_events e join net on net.id = e.opportunity_id
            where e.type in ('opened', 'agreed') and e.at > now() - interval '90 days'
          union all
          select 'accepted', max(e.at) from opportunity_events e
            join net on net.id = e.opportunity_id and net.status = 'accepted'
            where e.type = 'committed' group by e.opportunity_id having max(e.at) > now() - interval '90 days'
          union all
          select 'intent', n.created_at from intent_networks n join intents i on i.id = n.intent_id
            where n.network_id = ${networkId} and n.created_at > now() - interval '90 days'
        )
        select to_char(date_trunc('day', at at time zone 'UTC'), 'YYYY-MM-DD') as day,
          count(*) filter (where kind = 'intent') as intents,
          count(*) filter (where kind = 'opened') as negotiations,
          count(*) filter (where kind = 'agreed') as agreed,
          count(*) filter (where kind = 'accepted') as opportunities
        from ev group by 1 order by 1
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        agreed as (
          select g.id, g.created_at, g.settled_at from negotiations g join net on net.id = g.opportunity_id
          where g.outcome = 'agreed' and g.settled_at > now() - interval '30 days'
        )
        select
          (select percentile_cont(0.5) within group (order by extract(epoch from settled_at - created_at)) from agreed) as agree_secs,
          (select percentile_cont(0.5) within group (order by turns) from (
            select (select count(*) from negotiation_turns t where t.negotiation_id = agreed.id) as turns from agreed
          ) x) as turns,
          (select percentile_cont(0.5) within group (order by extract(epoch from f.first_at - i.created_at))
            from intent_networks n join intents i on i.id = n.intent_id
            join lateral (
              select min(g.settled_at) as first_at from negotiations g
              where g.outcome = 'agreed' and (g.initiator_intent_id = i.id or g.responder_intent_id = i.id)
                and g.opportunity_id in (select id from net)
            ) f on f.first_at is not null and f.first_at >= i.created_at
            -- Live intents only, the same population the market board's "first match" reads.
            where ${liveIntent(networkId)} and i.created_at > now() - interval '90 days') as intent_secs
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        t as (
          select t.created_at as at from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where t.created_at > now() - interval '30 days'
          union all
          select n.created_at from intent_networks n where n.network_id = ${networkId} and n.created_at > now() - interval '30 days'
        )
        select ((extract(isodow from at at time zone 'UTC')::int - 1) * 24 + extract(hour from at at time zone 'UTC')::int) as cell,
          count(*) as n
        from t group by 1
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)})
        select to_char(date_trunc('day', s.created_at at time zone 'UTC'), 'YYYY-MM-DD') as day, sum(s.amount_cents) as cents
        from agent_spend s join net on net.id = s.opportunity_id
        where s.created_at > now() - interval '30 days'
        group by 1 order by 1
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)})
        select g.outcome, count(*) as n from negotiations g join net on net.id = g.opportunity_id
        where g.settled_at > now() - interval '30 days' and g.outcome is not null
        group by 1
      `),
      db.execute(sql`
        with days as (
          select generate_series(date_trunc('day', now() at time zone 'UTC') - interval '89 days', date_trunc('day', now() at time zone 'UTC'), interval '1 day') as d
        ),
        nets as (
          select i.created_at, i.archived_at from intent_networks n join intents i on i.id = n.intent_id
          where n.network_id = ${networkId} and i.is_private = false
        )
        select to_char(d, 'YYYY-MM-DD') as day,
          (select count(*) from nets where created_at < d + interval '1 day' and (archived_at is null or archived_at >= d + interval '1 day')) as live
        from days order by d
      `),
    ]);

    const dailyRows = rowsOf(daily).map((r) => ({
      day: String(r.day),
      intents: num(r.intents),
      negotiations: num(r.negotiations),
      agreed: num(r.agreed),
      opportunities: num(r.opportunities),
    }));
    const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const path = dailyRows.filter((d) => d.day > since30).reduce(
      (sum, d) => ({
        intents: sum.intents + d.intents,
        negotiations: sum.negotiations + d.negotiations,
        agreed: sum.agreed + d.agreed,
        opportunities: sum.opportunities + d.opportunities,
      }),
      { intents: 0, negotiations: 0, agreed: 0, opportunities: 0 },
    );

    const cells = new Array<number>(168).fill(0);
    for (const r of rowsOf(heat)) {
      const cell = num(r.cell);
      if (cell >= 0 && cell < 168) cells[cell] = num(r.n);
    }

    const feesDaily = rowsOf(fees).map((r) => ({ day: String(r.day), cents: num(r.cents) }));
    const today = new Date().toISOString().slice(0, 10);
    const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const sumFees = (from: string, to: string) => feesDaily.filter((f) => f.day > from && f.day <= to).reduce((s, f) => s + f.cents, 0);

    const t = rowsOf(timing)[0] ?? {};
    const outcomeCount = (name: string) => num(rowsOf(outcomes).find((r) => r.outcome === name)?.n);
    return {
      daily: dailyRows,
      path,
      timing: {
        medianAgreeSeconds: numOrNull(t.agree_secs),
        medianTurns: numOrNull(t.turns),
        medianIntentToAgreedSeconds: numOrNull(t.intent_secs),
      },
      heat: cells,
      market: {
        feesTodayCents: feesDaily.find((f) => f.day === today)?.cents ?? 0,
        feesDaily,
        feesWeekCents: sumFees(dayAgo(7), today),
        feesPrevWeekCents: sumFees(dayAgo(14), dayAgo(7)),
      },
      outcomes: { agreed: outcomeCount('agreed'), declined: outcomeCount('declined'), closed: outcomeCount('closed') },
      liveByDay: rowsOf(liveByDay).map((r) => ({ day: String(r.day), live: num(r.live) })),
    };
  }

  /**
   * The market behind each theme: who the agents found on the other side,
   * how much negotiating, what cleared, what it cost, and which themes trade
   * with which. Only negotiations inside this network count.
   * @param members - Each theme's intents: `th` is the theme's index.
   */
  async themeMarket(networkId: string, members: Array<{ id: string; th: number }>): Promise<DashboardThemeMarketRow> {
    if (members.length === 0) return { themes: [], weekly: [], firsts: [], flows: [] };
    const [row] = rowsOf(await db.execute(sql`
      with t as (select * from jsonb_to_recordset(${JSON.stringify(members)}::jsonb) as t(id text, th int)),
      net as (${netOpps(networkId)}),
      g as materialized (
        select t.th, t.id as intent_id, g.id, g.created_at, g.outcome, g.settled_at,
          g.responder_user_id as other, g.responder_intent_id as other_intent, net.status
        from t join negotiations g on g.initiator_intent_id = t.id join net on net.id = g.opportunity_id
        union all
        select t.th, t.id, g.id, g.created_at, g.outcome, g.settled_at,
          g.initiator_user_id, g.initiator_intent_id, net.status
        from t join negotiations g on g.responder_intent_id = t.id join net on net.id = g.opportunity_id
      ),
      fees as (
        select t.th, sum(s.amount_cents) as cents from agent_spend s
        join t on t.id = s.intent_id join net on net.id = s.opportunity_id
        where s.created_at > now() - interval '30 days' group by 1
      )
      select
        (select coalesce(json_agg(x), '[]') from (
          select g.th,
            -- Supply: people the agents reached agreement with. Nearly everyone gets negotiated with.
            count(distinct g.other) filter (where g.outcome = 'agreed') as supply,
            count(*) filter (where g.created_at > now() - interval '7 days') as volume7d,
            count(*) filter (where g.created_at > now() - interval '30 days') as negotiations30,
            count(*) filter (where g.outcome = 'agreed' and g.settled_at > now() - interval '30 days') as agreed30,
            count(distinct g.id) filter (where g.status = 'accepted' and g.settled_at > now() - interval '30 days') as opportunities30,
            count(distinct g.id) filter (where g.status = 'accepted') as opportunities_all,
            coalesce(max(f.cents), 0) as fees30
          from g left join fees f on f.th = g.th group by g.th
        ) x) as themes,
        (select coalesce(json_agg(x), '[]') from (
          select th, floor(extract(epoch from now() - settled_at) / 604800)::int as wk, count(distinct id) as n
          from g where status = 'accepted' and settled_at > now() - interval '56 days' group by 1, 2
        ) x) as weekly,
        (select coalesce(json_agg(x), '[]') from (
          select t.id, min(g.settled_at) filter (where g.outcome = 'agreed') as at
          from t left join g on g.intent_id = t.id group by t.id
        ) x) as firsts,
        (select coalesce(json_agg(x), '[]') from (
          select g.th as a, t2.th as b,
            count(distinct g.id) filter (where g.outcome = 'agreed') as agreed,
            count(distinct g.id) filter (where g.status = 'accepted') as opportunities
          from g join t t2 on t2.id = g.other_intent
          where g.created_at > now() - interval '90 days'
          group by 1, 2
        ) x) as flows
    `));
    const parse = <T>(value: unknown): T[] => (typeof value === 'string' ? JSON.parse(value) : (value as T[] | null)) ?? [];
    type R = Record<string, unknown>;
    return {
      themes: parse<R>(row?.themes).map((r) => ({
        th: num(r.th), supply: num(r.supply), volume7d: num(r.volume7d), negotiations30: num(r.negotiations30),
        agreed30: num(r.agreed30), opportunities30: num(r.opportunities30), opportunitiesAll: num(r.opportunities_all),
        fees30Cents: num(r.fees30),
      })),
      weekly: parse<R>(row?.weekly).map((r) => ({ th: num(r.th), wk: num(r.wk), n: num(r.n) })),
      firsts: parse<R>(row?.firsts).map((r) => ({ id: String(r.id), at: r.at == null ? null : iso(r.at) })),
      flows: parse<R>(row?.flows).map((r) => ({ a: num(r.a), b: num(r.b), agreed: num(r.agreed), opportunities: num(r.opportunities) })),
    };
  }

  /** Live intents with a shortened embedding, for clustering into themes. */
  async themeIntents(networkId: string, limit = 2000): Promise<DashboardThemeIntent[]> {
    const rows = rowsOf(await db.execute(sql`
      select i.id, i.user_id, coalesce(nullif(i.summary, ''), i.payload) as text,
        -- created_at has no time zone; read it as epoch so the server's local zone can't shift it.
        extract(epoch from i.created_at) * 1000 as created_ms,
        i.speech_act_type = 'COMMISSIVE' as offering,
        exists (
          select 1 from negotiations g
          where g.outcome = 'agreed' and (g.initiator_intent_id = i.id or g.responder_intent_id = i.id)
        ) as matched,
        subvector(i.embedding, 1, 256)::text as vec
      from intent_networks n join intents i on i.id = n.intent_id
      where ${liveIntent(networkId)} and i.embedding is not null
      order by n.created_at desc
      limit ${limit}
    `));
    return rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      text: String(r.text ?? ''),
      createdAt: new Date(Number(r.created_ms)),
      offering: r.offering === true,
      matched: r.matched === true,
      vector: JSON.parse(String(r.vec)) as number[],
    }));
  }
}

export const networkDashboardDatabaseAdapter = new NetworkDashboardDatabaseAdapter();
