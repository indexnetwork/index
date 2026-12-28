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

export type DashboardBucket = 'minute' | 'hour' | 'day' | 'week' | 'month';

/** The period every card reads, in the viewer's time zone. */
export interface DashboardRange {
  from: Date;
  to: Date;
  bucket: DashboardBucket;
  /** IANA zone the buckets and the heat map follow. */
  tz: string;
  /** When the network started: nothing exists before it. */
  min: Date;
}

export type DashboardPreset =
  | 'realtime' | 'today' | 'yesterday' | '24h' | '7d' | '28d' | '91d'
  | 'mtd' | 'lastmonth' | 'ytd' | '12mo' | 'all' | 'custom';

export const DASHBOARD_PRESETS: DashboardPreset[] = ['realtime', 'today', 'yesterday', '24h', '7d', '28d', '91d', 'mtd', 'lastmonth', 'ytd', '12mo', 'all', 'custom'];

export interface DashboardBucketRow {
  /** Local start of the bucket, YYYY-MM-DDTHH:MI. */
  at: string;
  intents: number;
  negotiations: number;
  agreed: number;
  /** Opportunities that got their first yes from a person, whether or not the other said yes too. */
  firstYes: number;
  opportunities: number;
  feesCents: number;
}

export interface DashboardActivityRow {
  series: DashboardBucketRow[];
  totals: {
    intents: number; negotiations: number; agreed: number; firstYes: number; opportunities: number; feesCents: number;
    membersJoined: number; agentsActive: number;
  };
  timing: { medianAgreeSeconds: number | null; medianTurns: number | null; medianIntentToAgreedSeconds: number | null };
  /** 168 cells, Monday 00:00 in the viewer's zone first, one per hour of the week. */
  heat: number[];
  outcomes: { agreed: number; declined: number; closed: number };
  /** Opportunities in the 30 days before each bucket's end per 100 intents open then. */
  index: Array<{ at: string; value: number }>;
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
    th: number; supply: number; negotiations: number; agreed: number;
    opportunities: number; opportunitiesAll: number; feesCents: number;
  }>;
  /** Opportunities per theme per slice of the period: slice 0 is the oldest of eight. */
  slices: Array<{ th: number; sl: number; n: number }>;
  /** When each intent's agents first agreed with someone, if ever. */
  firsts: Array<{ id: string; at: string | null }>;
  /** Negotiations between two themes' intents started in the period, both directions. */
  flows: Array<{ a: number; b: number; agreed: number; opportunities: number }>;
}

/** Timestamps stored without a zone hold UTC wall time; read them as instants. */
const utc = (column: SQL): SQL => sql`(${column} at time zone 'UTC')`;

const BUCKETS: Record<DashboardBucket, string> = { minute: 'minute', hour: 'hour', day: 'day', week: 'week', month: 'month' };
const unit = (bucket: DashboardBucket): SQL => sql.raw(`'${BUCKETS[bucket]}'`);
const step = (bucket: DashboardBucket): SQL => sql.raw(`interval '1 ${BUCKETS[bucket]}'`);

/** The span decides the bucket: a chart keeps between about 24 and 100 bars. */
export function bucketFor(from: Date, to: Date): DashboardBucket {
  const hours = (to.getTime() - from.getTime()) / 3_600_000;
  if (hours <= 2) return 'minute';
  if (hours <= 49) return 'hour';
  if (hours <= 24 * 92) return 'day';
  if (hours <= 24 * 400) return 'week';
  return 'month';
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

  /**
   * The period a preset names, in the viewer's zone. Days start at local
   * midnight, so "last 7 days" is today and the six days before it.
   * @param custom - First and last day, YYYY-MM-DD, for the custom preset.
   */
  async resolveRange(networkId: string, preset: DashboardPreset, tz: string, custom?: { from: string; to: string }): Promise<DashboardRange | null> {
    const day = sql`date_trunc('day', now() at time zone ${tz})`;
    const month = sql`date_trunc('month', now() at time zone ${tz})`;
    const local = (x: SQL) => sql`((${x}) at time zone ${tz})`;
    const daysBack = (n: number) => local(sql`${day} - ${sql.raw(`interval '${n} days'`)}`);
    let from: SQL;
    let to: SQL = sql`now()`;
    switch (preset) {
      case 'realtime': from = sql`now() - interval '30 minutes'`; break;
      case 'today': from = local(day); break;
      case 'yesterday': from = daysBack(1); to = local(day); break;
      case '24h': from = sql`now() - interval '24 hours'`; break;
      case '7d': from = daysBack(6); break;
      case '28d': from = daysBack(27); break;
      case '91d': from = daysBack(90); break;
      case 'mtd': from = local(month); break;
      case 'lastmonth': from = local(sql`${month} - interval '1 month'`); to = local(month); break;
      case 'ytd': from = local(sql`date_trunc('year', now() at time zone ${tz})`); break;
      case '12mo': from = daysBack(364); break;
      case 'all': from = utc(sql`n.created_at`); break;
      case 'custom':
        if (!custom) return null;
        from = sql`(${custom.from}::date)::timestamp at time zone ${tz}`;
        to = sql`least(now(), ((${custom.to}::date + 1)::timestamp at time zone ${tz}))`;
        break;
    }
    const [row] = rowsOf(await db.execute(sql`
      select ${from} as from_at, ${to} as to_at, ${utc(sql`n.created_at`)} as min_at
      from networks n where n.id = ${networkId}
    `));
    if (!row) return null;
    const min = new Date(row.min_at as string);
    // Nothing happened before the network existed: a longer range starts with it.
    const start = new Date(Math.max(new Date(row.from_at as string).getTime(), min.getTime()));
    const end = new Date(row.to_at as string);
    if (!(end > start)) return null;
    return { from: start, to: end, bucket: bucketFor(start, end), tz, min };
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

  async activity(networkId: string, r: DashboardRange): Promise<DashboardActivityRow> {
    const from = r.from.toISOString(), to = r.to.toISOString();
    const inRange = (ts: SQL) => sql`${ts} >= ${from}::timestamptz and ${ts} < ${to}::timestamptz`;
    const [series, totals, timing, heat, outcomes, index] = await Promise.all([
      db.execute(sql`
        with b as (
          select generate_series(date_trunc(${unit(r.bucket)}, ${from}::timestamptz at time zone ${r.tz}), (${to}::timestamptz - interval '1 millisecond') at time zone ${r.tz}, ${step(r.bucket)}) as s
        ),
        net as (${netOpps(networkId)}),
        ev as (
          select e.type as kind, e.at as ts, 0::bigint as v from opportunity_events e join net on net.id = e.opportunity_id
            where e.type in ('opened', 'agreed') and ${inRange(sql`e.at`)}
          union all
          select 'first_yes', min(e.at), 0 from opportunity_events e join net on net.id = e.opportunity_id
            where e.type = 'committed' group by e.opportunity_id having ${inRange(sql`min(e.at)`)}
          union all
          select 'accepted', max(e.at), 0 from opportunity_events e
            join net on net.id = e.opportunity_id and net.status = 'accepted'
            where e.type = 'committed' group by e.opportunity_id having ${inRange(sql`max(e.at)`)}
          union all
          select 'intent', ${utc(sql`n.created_at`)}, 0 from intent_networks n
            where n.network_id = ${networkId} and ${inRange(utc(sql`n.created_at`))}
          union all
          select 'fee', s.created_at, s.amount_cents from agent_spend s join net on net.id = s.opportunity_id
            where ${inRange(sql`s.created_at`)}
        ),
        bucketed as (select date_trunc(${unit(r.bucket)}, ts at time zone ${r.tz}) as s, kind, v from ev)
        select to_char(b.s, 'YYYY-MM-DD"T"HH24:MI') as at,
          count(x.kind) filter (where x.kind = 'intent') as intents,
          count(x.kind) filter (where x.kind = 'opened') as negotiations,
          count(x.kind) filter (where x.kind = 'agreed') as agreed,
          count(x.kind) filter (where x.kind = 'first_yes') as first_yes,
          count(x.kind) filter (where x.kind = 'accepted') as opportunities,
          coalesce(sum(x.v) filter (where x.kind = 'fee'), 0) as fees
        from b left join bucketed x on x.s = b.s
        group by b.s order by b.s
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)})
        select
          (select count(*) from network_members m join users u on u.id = m.user_id
            where m.network_id = ${networkId} and m.deleted_at is null and u.deleted_at is null
              and ${inRange(utc(sql`m.created_at`))}) as members,
          (select count(distinct t.seat_user_id) from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where ${inRange(sql`t.created_at`)}) as agents
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        agreed as (
          select g.id, g.created_at, g.settled_at from negotiations g join net on net.id = g.opportunity_id
          where g.outcome = 'agreed' and ${inRange(sql`g.settled_at`)}
        )
        select
          (select percentile_cont(0.5) within group (order by extract(epoch from settled_at - created_at)) from agreed) as agree_secs,
          (select percentile_cont(0.5) within group (order by turns) from (
            select (select count(*) from negotiation_turns t where t.negotiation_id = agreed.id) as turns from agreed
          ) x) as turns,
          (select percentile_cont(0.5) within group (order by extract(epoch from f.first_at - ${utc(sql`i.created_at`)}))
            from intent_networks n join intents i on i.id = n.intent_id
            join lateral (
              select min(g.settled_at) as first_at from negotiations g
              where g.outcome = 'agreed' and (g.initiator_intent_id = i.id or g.responder_intent_id = i.id)
                and g.opportunity_id in (select id from net)
            ) f on f.first_at is not null and f.first_at >= ${utc(sql`i.created_at`)}
            -- Live intents written in the period, the same population the market board's "first match" reads.
            where ${liveIntent(networkId)} and ${inRange(utc(sql`i.created_at`))}) as intent_secs
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)}),
        t as (
          select t.created_at as ts from negotiation_turns t
            join negotiations g on g.id = t.negotiation_id join net on net.id = g.opportunity_id
            where ${inRange(sql`t.created_at`)}
          union all
          select ${utc(sql`n.created_at`)} from intent_networks n where n.network_id = ${networkId} and ${inRange(utc(sql`n.created_at`))}
        )
        select ((extract(isodow from ts at time zone ${r.tz})::int - 1) * 24 + extract(hour from ts at time zone ${r.tz})::int) as cell,
          count(*) as n
        from t group by 1
      `),
      db.execute(sql`
        with net as (${netOpps(networkId)})
        select g.outcome, count(*) as n from negotiations g join net on net.id = g.opportunity_id
        where ${inRange(sql`g.settled_at`)} and g.outcome is not null
        group by 1
      `),
      db.execute(sql`
        with b as (
          select generate_series(date_trunc(${unit(r.bucket)}, ${from}::timestamptz at time zone ${r.tz}), (${to}::timestamptz - interval '1 millisecond') at time zone ${r.tz}, ${step(r.bucket)}) as s
        ),
        pts as (select s, least((s + ${step(r.bucket)}) at time zone ${r.tz}, ${to}::timestamptz) as e from b),
        net as (${netOpps(networkId)}),
        acc as (
          select max(e.at) as at from opportunity_events e
          join net on net.id = e.opportunity_id and net.status = 'accepted'
          where e.type = 'committed' group by e.opportunity_id
        ),
        nets as (
          select ${utc(sql`i.created_at`)} as c, ${utc(sql`i.archived_at`)} as a
          from intent_networks n join intents i on i.id = n.intent_id
          where n.network_id = ${networkId} and i.is_private = false
        )
        select to_char(s, 'YYYY-MM-DD"T"HH24:MI') as at,
          (select count(*) from acc where acc.at > e - interval '30 days' and acc.at <= e) as opps,
          (select count(*) from nets where c <= e and (a is null or a > e)) as live
        from pts order by s
      `),
    ]);

    const rows = rowsOf(series).map((x) => ({
      at: String(x.at),
      intents: num(x.intents),
      negotiations: num(x.negotiations),
      agreed: num(x.agreed),
      firstYes: num(x.first_yes),
      opportunities: num(x.opportunities),
      feesCents: num(x.fees),
    }));
    const sum = (k: keyof Omit<DashboardBucketRow, 'at'>) => rows.reduce((s2, x) => s2 + x[k], 0);
    const cells = new Array<number>(168).fill(0);
    for (const x of rowsOf(heat)) {
      const cell = num(x.cell);
      if (cell >= 0 && cell < 168) cells[cell] = num(x.n);
    }
    const tot = rowsOf(totals)[0] ?? {};
    const t = rowsOf(timing)[0] ?? {};
    const outcomeCount = (name: string) => num(rowsOf(outcomes).find((x) => x.outcome === name)?.n);
    return {
      series: rows,
      totals: {
        intents: sum('intents'), negotiations: sum('negotiations'), agreed: sum('agreed'),
        firstYes: sum('firstYes'), opportunities: sum('opportunities'), feesCents: sum('feesCents'),
        membersJoined: num(tot.members), agentsActive: num(tot.agents),
      },
      timing: {
        medianAgreeSeconds: numOrNull(t.agree_secs),
        medianTurns: numOrNull(t.turns),
        medianIntentToAgreedSeconds: numOrNull(t.intent_secs),
      },
      heat: cells,
      outcomes: { agreed: outcomeCount('agreed'), declined: outcomeCount('declined'), closed: outcomeCount('closed') },
      index: rowsOf(index).map((x) => ({ at: String(x.at), value: num(x.live) > 0 ? (num(x.opps) / num(x.live)) * 100 : 0 })),
    };
  }

  /**
   * The market behind each theme: who the agents found on the other side,
   * how much negotiating, what cleared, what it cost, and which themes trade
   * with which. Only negotiations inside this network count.
   * @param members - Each theme's intents: `th` is the theme's index.
   */
  async themeMarket(networkId: string, members: Array<{ id: string; th: number }>, r: DashboardRange): Promise<DashboardThemeMarketRow> {
    if (members.length === 0) return { themes: [], slices: [], firsts: [], flows: [] };
    const from = r.from.toISOString(), to = r.to.toISOString();
    const inRange = (ts: SQL) => sql`${ts} >= ${from}::timestamptz and ${ts} < ${to}::timestamptz`;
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
        where ${inRange(sql`s.created_at`)} group by 1
      )
      select
        (select coalesce(json_agg(x), '[]') from (
          select g.th,
            -- Supply: people the agents reached agreement with. Nearly everyone gets negotiated with.
            count(distinct g.other) filter (where g.outcome = 'agreed' and ${inRange(sql`g.settled_at`)}) as supply,
            count(*) filter (where ${inRange(sql`g.created_at`)}) as negotiations,
            count(*) filter (where g.outcome = 'agreed' and ${inRange(sql`g.settled_at`)}) as agreed,
            count(distinct g.id) filter (where g.status = 'accepted' and ${inRange(sql`g.settled_at`)}) as opportunities,
            count(distinct g.id) filter (where g.status = 'accepted') as opportunities_all,
            coalesce(max(f.cents), 0) as fees
          from g left join fees f on f.th = g.th group by g.th
        ) x) as themes,
        (select coalesce(json_agg(x), '[]') from (
          select th, least(7, floor(extract(epoch from settled_at - ${from}::timestamptz) / greatest(1, extract(epoch from ${to}::timestamptz - ${from}::timestamptz)) * 8))::int as sl,
            count(distinct id) as n
          from g where status = 'accepted' and ${inRange(sql`settled_at`)} group by 1, 2
        ) x) as slices,
        (select coalesce(json_agg(x), '[]') from (
          select t.id, min(g.settled_at) filter (where g.outcome = 'agreed') as at
          from t left join g on g.intent_id = t.id group by t.id
        ) x) as firsts,
        (select coalesce(json_agg(x), '[]') from (
          select g.th as a, t2.th as b,
            count(distinct g.id) filter (where g.outcome = 'agreed') as agreed,
            count(distinct g.id) filter (where g.status = 'accepted') as opportunities
          from g join t t2 on t2.id = g.other_intent
          where ${inRange(sql`g.created_at`)}
          group by 1, 2
        ) x) as flows
    `));
    const parse = <T>(value: unknown): T[] => (typeof value === 'string' ? JSON.parse(value) : (value as T[] | null)) ?? [];
    type R = Record<string, unknown>;
    return {
      themes: parse<R>(row?.themes).map((x) => ({
        th: num(x.th), supply: num(x.supply), negotiations: num(x.negotiations), agreed: num(x.agreed),
        opportunities: num(x.opportunities), opportunitiesAll: num(x.opportunities_all), feesCents: num(x.fees),
      })),
      slices: parse<R>(row?.slices).map((x) => ({ th: num(x.th), sl: num(x.sl), n: num(x.n) })),
      firsts: parse<R>(row?.firsts).map((x) => ({ id: String(x.id), at: x.at == null ? null : iso(x.at) })),
      flows: parse<R>(row?.flows).map((x) => ({ a: num(x.a), b: num(x.b), agreed: num(x.agreed), opportunities: num(x.opportunities) })),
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
