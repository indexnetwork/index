import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * The kinds of opportunity an intent can form.
 *
 * - `peer`: another member's agent matches it directly.
 * - `introducer`: someone introduces its owner to one of their contacts.
 * - `ghost`: the other side is someone not on Index yet.
 *
 * An intent's `allowed_seats` lists the ones it accepts. Null means all of
 * them, and the owner's agent decides case by case, as before the flag.
 */
export const SEATS = ['peer', 'introducer', 'ghost'] as const;
export type Seat = (typeof SEATS)[number];

/** Whether an intent with these allowed seats accepts every seat named. */
export function allowsSeats(allowed: readonly string[] | null | undefined, needed: readonly Seat[]): boolean {
  if (!allowed) return true;
  return needed.every((seat) => allowed.includes(seat));
}

/** SQL: the intent column (e.g. sql`i.allowed_seats`) accepts this seat. */
export function allowsSeatSql(column: SQL | AnyColumn, seat: Seat): SQL {
  return sql`(${column} is null or ${seat} = any(${column}))`;
}

/** Normalize input: dedupe, keep known seats in a stable order; null stays null. */
export function normalizeSeats(seats: readonly Seat[] | null): Seat[] | null {
  if (seats === null) return null;
  return SEATS.filter((seat) => seats.includes(seat));
}
