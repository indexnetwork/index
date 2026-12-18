import { sql } from 'drizzle-orm';

import db from '../lib/drizzle/drizzle';

/** Read-only queries behind a person's Wrapped character. */

type Row = Record<string, unknown>;
const rowsOf = (result: unknown): Row[] => (result as { rows?: Row[] }).rows ?? (result as Row[]);

/** The window a Wrapped covers: `from` inclusive, `to` exclusive. */
export interface WrappedWindow {
  from: Date;
  to: Date;
}

export class WrappedDatabaseAdapter {
  /** What the person asked for inside the window, archived intents included, oldest first. */
  async intentTexts(userId: string, window: WrappedWindow, limit: number): Promise<string[]> {
    const from = window.from.toISOString();
    const to = window.to.toISOString();
    const rows = rowsOf(await db.execute(sql`
      select payload from intents
      where user_id = ${userId}
        and created_at >= ${from}::timestamptz and created_at < ${to}::timestamptz
      order by created_at asc
      limit ${limit}
    `));
    return rows.map((row) => String(row.payload ?? '').trim()).filter((text) => text.length > 0);
  }
}

export const wrappedDatabaseAdapter = new WrappedDatabaseAdapter();
