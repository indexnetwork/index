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
}

export interface DashboardThemeIntent {
  userId: string;
  text: string;
  createdAt: Date;
  offering: boolean;
  matched: boolean;
  vector: number[];
}

export class NetworkDashboardDatabaseAdapter {
  /** Whether the network exists and anyone may join it, and whether this person is a member. */
  async access(networkId: string, userId: string | null): Promise<{ exists: boolean; open: boolean; member: boolean }> {
    const [row] = rowsOf(await db.execute(sql`
      select n.permissions->>'joinPolicy' as join_policy,
        ${userId ? sql`exists (select 1 from network_members m where m.network_id = n.id and m.user_id = ${userId} and m.deleted_at is null)` : sql`false`} as member
      from networks n where n.id = ${networkId} and n.deleted_at is null
    `));
    if (!row) return { exists: false, open: false, member: false };
    return { exists: true, open: row.join_policy === 'anyone', member: row.member === true };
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
          (select count(distinct t.seat_user_id) from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where t.created_at > now() - interval '1 hour') as agents_hour,
          (select count(*) from agents a join network_members m on m.user_id = a.owner_id
            and m.network_id = ${networkId} and m.deleted_at is null
            where a.type = 'external' and a.deleted_at is null and a.last_seen_at > now() - interval '1 hour') as outside_hour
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
      feed: rowsOf(feed).map((r) => ({ kind: String(r.kind) as DashboardFeedKind, at: iso(r.at) })),
    };
  }

  async activity(networkId: string): Promise<DashboardActivityRow> {
    const [daily, timing, heat, fees, outcomes] = await Promise.all([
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
            ) f on f.first_at is not null and f.first_at >= i.created_at
            where n.network_id = ${networkId} and i.created_at > now() - interval '90 days') as intent_secs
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
    };
  }

  /** Live intents with a shortened embedding, for clustering into themes. */
  async themeIntents(networkId: string, limit = 2000): Promise<DashboardThemeIntent[]> {
    const rows = rowsOf(await db.execute(sql`
      select i.user_id, coalesce(nullif(i.summary, ''), i.payload) as text, i.created_at,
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
      userId: String(r.user_id),
      text: String(r.text ?? ''),
      createdAt: new Date(r.created_at as string),
      offering: r.offering === true,
      matched: r.matched === true,
      vector: JSON.parse(String(r.vec)) as number[],
    }));
  }
}

export const networkDashboardDatabaseAdapter = new NetworkDashboardDatabaseAdapter();
