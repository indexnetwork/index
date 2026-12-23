import pg from "pg";

import { STORAGE_LOCK_KEY_SQL } from "./locking.ts";
import { nodePostgresDatabase } from "./node.ts";
import { PostgresStorage } from "./storage.ts";
import type { PostgresDatabase } from "./database.ts";

/** pi's state lives here by default, apart from every table Index owns. Drizzle never manages it. */
export const PI_DURABLE_SCHEMA = "pi_durable";
/** Lets `pg_stat_activity` find pi's connection. */
const APPLICATION_NAME = "pi-durable";
const LOCK_RETRY_MS = 2_000;

export interface OpenPiStorageOptions {
  /** The app's Postgres URL. A Neon pooler host is swapped for its direct endpoint, since a transaction pooler breaks the session lock. */
  url: string;
  /** Who writes this schema: `main`, `dev`, `local`. State another environment left is wiped. */
  environment: string;
  /** Which schema to own. Default {@link PI_DURABLE_SCHEMA}; each schema has one owner, apart from the others. */
  schema?: string;
  /** How long to wait for the previous owner (the process a deploy replaces) to let go. Default 120s; `Infinity` stands by until it does. */
  lockWaitMs?: number;
  /** Finished tasks older than this are deleted on open. Default 7 days. */
  keepFinishedMs?: number;
  log?: (line: string, meta?: Record<string, unknown>) => void;
}

export interface PiStorage {
  storage: PostgresStorage;
  /** The pinned connection pi writes through. Maintenance needs it closed. */
  database: PostgresDatabase;
}

/**
 * The URL pi connects with. Neon's `-pooler` host is a transaction pooler,
 * which would drop the session lock between queries, so it becomes the
 * direct endpoint (same host without `-pooler`). pg already treats
 * `sslmode=require` as `verify-full` and warns that it will stop doing so;
 * say `verify-full` outright to keep that behaviour, quietly.
 */
function connectUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hostname = parsed.hostname.replace("-pooler.", ".");
  return parsed.toString().replace(/([?&])sslmode=(require|prefer|verify-ca)\b/, "$1sslmode=verify-full");
}

/** @returns A pool on pi's schema: one connection, named, so the session lock and every write share it. */
export function piPool(url: string, schema = PI_DURABLE_SCHEMA): pg.Pool {
  return new pg.Pool({
    connectionString: connectUrl(url),
    options: `-c search_path=${schema}`,
    application_name: APPLICATION_NAME,
    max: 1,
  });
}

/** @returns Whether this failure is another process holding the schema. */
function held(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Storage is in use");
}

/**
 * Delete tasks that ended before `before`, with the documents they owned.
 *
 * Finished tasks are history nobody reads: Index keeps the record of what was
 * done. Only top-level tasks are written here, so none owns or waits on
 * another. Runs under the maintenance lock, with no Harness open.
 *
 * @returns How many tasks were deleted.
 */
async function purgeFinished(client: pg.PoolClient, before: number): Promise<number> {
  // No storage has run its migrations yet on a fresh schema.
  const { rows: [exists] } = await client.query<{ found: boolean }>("SELECT to_regclass('tasks') IS NOT NULL AS found");
  if (!exists?.found) return 0;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM tasks WHERE status = 'terminal' AND COALESCE(substring(record from '"startedAt":([0-9]+)')::bigint, 0) BETWEEN 1 AND $1`,
    [before],
  );
  if (!rows.length) return 0;
  const ids = rows.map((row) => Number(row.id));
  const { rows: documents } = await client.query<{ id: string }>(
    "SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id = ANY($1)",
    [ids],
  );
  const documentIds = documents.map((row) => Number(row.id));
  if (documentIds.length) {
    await client.query("DELETE FROM document_revisions WHERE document_id = ANY($1)", [documentIds]);
    await client.query("DELETE FROM documents WHERE id = ANY($1)", [documentIds]);
  }
  await client.query("DELETE FROM tasks WHERE id = ANY($1)", [ids]);
  await client.query("DELETE FROM record_ids WHERE id = ANY($1)", [[...ids, ...documentIds]]);
  return ids.length;
}

/**
 * Make sure the schema belongs to this environment before anyone writes it.
 *
 * A dev branch reset from prod copies prod's pending pi work along with
 * everything else. Running it on dev would act on prod's tasks with dev's
 * data, so state another environment left is dropped here and Index's own
 * records rebuild what is owed. Runs under the maintenance lock, which fails
 * while any owner holds the schema.
 */
async function guardEnvironment(url: string, schema: string, environment: string, keepFinishedMs: number, log: NonNullable<OpenPiStorageOptions["log"]>): Promise<void> {
  const admin = piPool(url, schema);
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${STORAGE_LOCK_KEY_SQL}) AS acquired`);
    if (!lock?.acquired) throw new Error(`Storage is in use; another process owns ${schema}`);
    await client.query(`CREATE TABLE IF NOT EXISTS environment (name text PRIMARY KEY, claimed_at timestamptz NOT NULL)`);
    const { rows } = await client.query<{ name: string }>("SELECT name FROM environment");
    const found = rows.find((row) => row.name !== environment);
    if (found) {
      const { rows: tables } = await client.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'environment'",
        [schema],
      );
      log(`${schema} belongs to another environment; wiping`, { found: found.name, environment, tables: tables.length });
      for (const { tablename } of tables) await client.query(`DROP TABLE IF EXISTS "${tablename}" CASCADE`);
    }
    await client.query("DELETE FROM environment WHERE name <> $1", [environment]);
    await client.query("INSERT INTO environment (name, claimed_at) VALUES ($1, now()) ON CONFLICT (name) DO UPDATE SET claimed_at = now()", [environment]);
    if (!found) {
      const purged = await purgeFinished(client, Date.now() - keepFinishedMs);
      if (purged) log(`${schema} purged finished tasks`, { tasks: purged });
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await admin.end();
  }
}

/**
 * Open pi's storage on Index's Postgres.
 *
 * Creates the schema on first use, waits for the process a deploy replaces to
 * release it, drops state another environment left and finished tasks past
 * their keep, then claims the schema and applies the storage's migrations. One process owns it until `close()`.
 *
 * @throws When the schema is still held after `lockWaitMs`, or Postgres refuses.
 */
export async function openPiStorage(options: OpenPiStorageOptions): Promise<PiStorage> {
  const { url, environment, schema = PI_DURABLE_SCHEMA, lockWaitMs = 120_000, keepFinishedMs = 7 * 24 * 3600_000, log = () => {} } = options;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Not a schema name: ${schema}`);
  const bootstrap = new pg.Pool({ connectionString: connectUrl(url), application_name: APPLICATION_NAME, max: 1 });
  try {
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  } finally {
    await bootstrap.end();
  }

  const deadline = Date.now() + lockWaitMs;
  let waited = false;
  for (;;) {
    try {
      await guardEnvironment(url, schema, environment, keepFinishedMs, log);
      const database = nodePostgresDatabase(piPool(url, schema));
      const storage = await PostgresStorage.open(database);
      log(`${schema} opened`, { environment, ...(waited ? { waited: true } : {}) });
      return { storage, database };
    } catch (error) {
      if (!held(error) || Date.now() >= deadline) throw error;
      if (!waited) log(`${schema} is held by another process; waiting`, { environment });
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}
