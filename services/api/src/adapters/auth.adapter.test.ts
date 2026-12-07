import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { handleOAuthUserInfo } from 'better-auth/oauth2';

const holder = vi.hoisted(() => ({ database: null as ReturnType<typeof drizzle> | null }));
vi.mock('../lib/drizzle/drizzle', () => ({
  default: { transaction: (...args: Parameters<ReturnType<typeof drizzle>['transaction']>) => holder.database!.transaction(...args) },
}));
import { AuthDatabaseAdapter } from './auth.adapter';

const pg = new PGlite();
const adapter = new AuthDatabaseAdapter();
const email = 'person@example.com';
const accessTables = ['accounts', 'sessions', 'apikey', 'oauth_access_token', 'oauth_application', 'oauth_consent', 'device_code'];

beforeAll(async () => {
  holder.database = drizzle(pg);
  await pg.exec(`create table users (
    id text primary key, email text unique not null, email_verified boolean not null default false,
    created_at timestamp not null default now(), updated_at timestamp not null default now(), deleted_at timestamp
  )`);
  for (const table of accessTables) {
    await pg.exec(`create table ${table} (${table === 'apikey' ? 'reference_id' : 'user_id'} text references users(id))`);
  }
});
afterAll(async () => { await pg.close(); });
beforeEach(async () => {
  await pg.exec('truncate users cascade');
  await pg.query('insert into users (id, email) values ($1, $2)', ['original-user', email]);
});
async function user() {
  return (await pg.query<{ id: string; email: string; email_verified: boolean; created_at: Date; updated_at: Date }>('select * from users')).rows[0];
}

it('verifies a domain-only user in place, and is idempotent', async () => {
  const before = await user();
  await adapter.verifyUnclaimedGoogleEmail(email);
  const after = await user();
  expect(after.email_verified).toBe(true);
  expect(after.id).toBe(before.id);
  expect(after.created_at).toEqual(before.created_at);
  await adapter.verifyUnclaimedGoogleEmail(email);
  expect((await user()).updated_at).toEqual(after.updated_at);
});

it.each(accessTables)('does not verify a user with existing access in %s', async (table) => {
  await pg.query(`insert into ${table} (${table === 'apikey' ? 'reference_id' : 'user_id'}) values ($1)`, ['original-user']);
  const before = await user();
  await adapter.verifyUnclaimedGoogleEmail(email);
  expect(await user()).toEqual(before);
});

it('does not claim deleted users or a different email', async () => {
  await adapter.verifyUnclaimedGoogleEmail('someone-else@example.com');
  expect((await user()).email_verified).toBe(false);
  await pg.exec('update users set deleted_at = now()');
  await adapter.verifyUnclaimedGoogleEmail(email);
  expect((await user()).email_verified).toBe(false);
});

it('allows Better Auth to link Google after recovery while retaining its default guard', async () => {
  const linkAccount = vi.fn(async () => ({}));
  const createSession = vi.fn(async () => ({ id: 'session' }));
  const ctx = { context: {
    options: {}, trustedProviders: [],
    internalAdapter: {
      findOAuthUser: async () => {
        const row = await user();
        return { user: { id: row.id, email: row.email, emailVerified: row.email_verified }, accounts: [] };
      },
      linkAccount, createSession,
    },
  } } as unknown as Parameters<typeof handleOAuthUserInfo>[0];
  const info = { userInfo: { id: 'google-sub', email, name: 'Person', emailVerified: true }, account: { providerId: 'google', accountId: 'google-sub' } };
  expect((await handleOAuthUserInfo(ctx, info)).error).toBe('account not linked');
  expect(createSession).not.toHaveBeenCalled();
  await adapter.verifyUnclaimedGoogleEmail(email);
  const result = await handleOAuthUserInfo(ctx, info);
  expect(result.error).toBeNull();
  expect(result.data?.user.id).toBe('original-user');
  expect(linkAccount).toHaveBeenCalledOnce();
  expect(createSession).toHaveBeenCalledWith('original-user');
});
