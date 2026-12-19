import { Memory } from '@mastra/memory';
import { PgVector } from '@mastra/pg';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';

import { sql } from './db';
import { env } from './env';
import { storage } from './storage';

/**
 * What the steward remembers about the people in its networks. Only its own
 * decisions and the owner's: who got in, how, why. Never intent text, never
 * anything a member did.
 *
 * Layout in the `steward` schema:
 * - one resource per member, id `${networkId}:${userId}`, holding the working
 *   memory (the template below) and a structured record in `metadata.steward`;
 * - one notes thread per member, id `notes:${networkId}:${userId}`, whose
 *   messages are the dated notes, embedded for semantic recall;
 * - one owner chat thread per network, id `steward:${networkId}`.
 */

/** OpenRouter embedding model; the same id and size as the API's (`services/api/src/lib/embedding/embedding.config.ts`). */
const EMBEDDING_MODEL = 'openai/text-embedding-3-large';
const EMBEDDING_DIMENSIONS = 2000;

/**
 * Mastra names the message index `memory_messages` for 1536 dimensions and
 * `memory_messages_<n>` for any other size (`MastraMemory.getEmbeddingIndexName`).
 */
const MESSAGE_INDEX = `memory_messages_${EMBEDDING_DIMENSIONS}`;

/** The steward's schema; every Mastra table and vector index lives here. */
const SCHEMA = 'steward';

/** Thread metadata `kind` of a member's notes thread; copied onto its vector rows by Mastra. */
const NOTES_KIND = 'member-notes';

export const WORKING_MEMORY_TEMPLATE = '# Member\n- Joined:\n- How they got in:\n- Owner decisions:';

const embedder = createOpenRouter({ apiKey: env.OPENROUTER_API_KEY }).textEmbeddingModel(EMBEDDING_MODEL, {
  extraBody: { dimensions: EMBEDDING_DIMENSIONS },
});

export const vector = new PgVector({
  id: 'steward-vector',
  connectionString: env.DATABASE_URL,
  schemaName: SCHEMA,
});

export const memory = new Memory({
  storage,
  vector,
  embedder,
  embeddingDimension: EMBEDDING_DIMENSIONS,
  options: {
    lastMessages: 20,
    semanticRecall: { topK: 5, messageRange: 1, scope: 'resource' },
    workingMemory: { enabled: true, scope: 'resource', template: WORKING_MEMORY_TEMPLATE },
  },
});

/** A member's resource id. */
export function memberResourceId(networkId: string, userId: string): string {
  return `${networkId}:${userId}`;
}

/** The network's owner chat thread. */
export function stewardThreadId(networkId: string): string {
  return `steward:${networkId}`;
}

function notesThreadId(networkId: string, userId: string): string {
  return `notes:${networkId}:${userId}`;
}

/** One owner decision, as kept in the record. */
export interface OwnerDecision {
  /** Day of the decision, `YYYY-MM-DD`. */
  on: string;
  /** What the owner decided, e.g. `admit`, `waitlist`, `block`, `unblock`. */
  decision: string;
  why?: string;
  /** The owner chat message the decision came from. */
  source?: string;
}

/** The structured record behind a member's working memory, in `resource.metadata.steward`. */
interface MemberRecord {
  networkId: string;
  userId: string;
  /** Day they got in, `YYYY-MM-DD`. */
  joinedOn?: string;
  /** How they got in, or why they wait. */
  how?: string;
  ownerDecisions: OwnerDecision[];
  /** True while the owner's latest word on this person is a block. */
  ownerBlocked: boolean;
}

/** What a note changes in the working memory. Only decisions: never intent text or behavior. */
export interface MemberFacts {
  /** They are in as of this note: "Joined" becomes today. */
  joined?: boolean;
  /** Replaces "How they got in". */
  how?: string;
  /** An owner decision, added to "Owner decisions"; `block` sets the structured block flag, any other clears it. */
  ownerDecision?: { decision: string; why?: string; source?: string };
}

/** Owner decisions kept per member; older ones drop off the working memory. */
const MAX_OWNER_DECISIONS = 20;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function renderWorkingMemory(record: MemberRecord): string {
  const decisions = record.ownerDecisions
    .map((d) => `${d.on} ${d.decision}${d.why ? ` (${d.why})` : ''}`)
    .join('; ');
  return [
    '# Member',
    `- Joined:${record.joinedOn ? ` ${record.joinedOn}` : ''}`,
    `- How they got in:${record.how ? ` ${record.how}` : ''}`,
    `- Owner decisions:${decisions ? ` ${decisions}` : ''}`,
  ].join('\n');
}

function readRecord(networkId: string, userId: string, metadata: Record<string, unknown> | undefined): MemberRecord {
  const stored = metadata?.steward as Partial<MemberRecord> | undefined;
  return {
    networkId,
    userId,
    joinedOn: typeof stored?.joinedOn === 'string' ? stored.joinedOn : undefined,
    how: typeof stored?.how === 'string' ? stored.how : undefined,
    ownerDecisions: Array.isArray(stored?.ownerDecisions) ? stored.ownerDecisions : [],
    ownerBlocked: stored?.ownerBlocked === true,
  };
}

async function memoryStore() {
  const store = await storage.getStore('memory');
  if (!store) throw new Error('steward memory storage is unavailable');
  return store;
}

/** Writes and deletes per resource, one at a time: a forget never interleaves with a note. */
const resourceLocks = new Map<string, Promise<unknown>>();

function withResourceLock<T>(resourceId: string, work: () => Promise<T>): Promise<T> {
  const previous = resourceLocks.get(resourceId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const settled = next.catch(() => {});
  resourceLocks.set(resourceId, settled);
  void settled.then(() => { if (resourceLocks.get(resourceId) === settled) resourceLocks.delete(resourceId); });
  return next;
}

/**
 * When an applicant was last trial-matched here (ISO), the next recheck's
 * `since`: a recheck screens only counterparts it has not screened before.
 * Undefined when never checked.
 */
export async function lastCheckedAt(networkId: string, userId: string): Promise<string | undefined> {
  const [row] = await sql<{ at: Date }[]>`
    SELECT checked_at AS at FROM steward.applicant_checks WHERE network_id = ${networkId} AND user_id = ${userId}
  `;
  return row ? new Date(row.at).toISOString() : undefined;
}

/**
 * Record that an applicant was trial-matched as of `at` (the API's `checkedAt`).
 * Never moves back, and writes nothing for a deleted account or once `signal` has aborted.
 */
export async function recordChecked(networkId: string, userId: string, at: string, signal?: AbortSignal): Promise<void> {
  await withResourceLock(memberResourceId(networkId, userId), async () => {
    if (signal?.aborted) return;
    await sql`
      INSERT INTO steward.applicant_checks AS c (network_id, user_id, checked_at)
      SELECT ${networkId}, ${userId}, ${at}::timestamptz
      WHERE NOT EXISTS (SELECT 1 FROM steward.forgotten_members WHERE network_id = ${networkId} AND user_id = ${userId})
      ON CONFLICT (network_id, user_id) DO UPDATE SET checked_at = GREATEST(c.checked_at, EXCLUDED.checked_at)
    `;
  });
}

/**
 * Append a dated note to a member's notes and update their working memory.
 * `note` says what was decided and why, never what the person wrote or did.
 * Nothing is written once `signal` has aborted.
 */
export async function remember(
  networkId: string,
  userId: string,
  note: string,
  options: { facts?: MemberFacts; signal?: AbortSignal } = {},
): Promise<void> {
  const { facts, signal } = options;
  const resourceId = memberResourceId(networkId, userId);
  const threadId = notesThreadId(networkId, userId);

  await withResourceLock(resourceId, async () => {
    if (signal?.aborted) return;
    if (await isForgotten(networkId, userId)) return; // a deleted account: a late note must not bring them back
    // They left and came back before the forget finished: finish it now, so the old
    // notes go and the new one stays. A later retry finds no row and does nothing.
    const [pending] = await sql<{ created: string }[]>`
      SELECT created_at::text AS created FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId}
    `;
    if (pending) {
      if (signal?.aborted) return;
      await forgetMemberLocked(networkId, userId);
      await sql`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId} AND created_at::text = ${pending.created}`;
    }
    const store = await memoryStore();
    const now = new Date();

    if (!(await memory.getThreadById({ threadId }))) {
      if (signal?.aborted) return;
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: 'Steward notes',
          metadata: { kind: NOTES_KIND, networkId, userId },
          createdAt: now,
          updatedAt: now,
        },
      });
    }

    if (signal?.aborted) return;
    // Embedded on save (semantic recall is on); the vector row carries the thread's metadata.
    await memory.saveMessages({
      messages: [{
        id: crypto.randomUUID(),
        role: 'assistant',
        type: 'text',
        createdAt: now,
        threadId,
        resourceId,
        content: { format: 2, parts: [{ type: 'text', text: `${today()}: ${oneLine(note)}` }] },
      }],
    });

    const record = readRecord(networkId, userId, (await store.getResourceById({ resourceId }))?.metadata);
    if (facts?.joined && !record.joinedOn) record.joinedOn = today();
    if (facts?.how) record.how = oneLine(facts.how);
    if (facts?.ownerDecision) {
      const { decision, why, source } = facts.ownerDecision;
      record.ownerDecisions = [...record.ownerDecisions, {
        on: today(),
        decision: oneLine(decision),
        ...(why && { why: oneLine(why) }),
        ...(source && { source }),
      }].slice(-MAX_OWNER_DECISIONS);
      record.ownerBlocked = /^block(ed)?$/i.test(decision.trim());
    }

    if (signal?.aborted) return;
    await store.updateResource({ resourceId, workingMemory: renderWorkingMemory(record), metadata: { steward: record } });
  });
}

/**
 * Semantic search over a network's notes, or one member's. Best matches first.
 * Only notes threads are searched, never the owner chat.
 */
export async function recall(networkId: string, query: string, userId?: string, signal?: AbortSignal): Promise<string[]> {
  if (!query.trim()) return [];
  if (!(await vector.listIndexes()).includes(MESSAGE_INDEX)) return []; // nothing remembered yet
  const { embeddings } = await embedder.doEmbed({ values: [query], abortSignal: signal });
  const queryVector = embeddings[0];
  if (!queryVector) return [];
  const results = await vector.query({
    indexName: MESSAGE_INDEX,
    queryVector,
    topK: 10,
    filter: userId
      ? { kind: NOTES_KIND, resource_id: memberResourceId(networkId, userId) }
      : { kind: NOTES_KIND, networkId },
  });
  return results
    .map((result) => result.metadata?.content)
    .filter((content): content is string => typeof content === 'string' && content.length > 0);
}

/**
 * True when the owner's latest decision on this member is a block. Only the
 * structured flag counts, set by `remember` with `facts.ownerDecision`; free
 * text in the working memory never does.
 */
export async function ownerBlocked(networkId: string, userId: string): Promise<boolean> {
  const resource = await (await memoryStore()).getResourceById({ resourceId: memberResourceId(networkId, userId) });
  return readRecord(networkId, userId, resource?.metadata).ownerBlocked;
}

/** True when this member's account was deleted: nothing about them is written again here. */
async function isForgotten(networkId: string, userId: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM steward.forgotten_members WHERE network_id = ${networkId} AND user_id = ${userId} LIMIT 1`;
  return rows.length > 0;
}

/** Tables in the steward schema, with their columns. */
async function schemaColumns(): Promise<Map<string, Set<string>>> {
  const rows = await sql<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = ${SCHEMA}
  `;
  const tables = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!tables.has(row.table_name)) tables.set(row.table_name, new Set());
    tables.get(row.table_name)!.add(row.column_name);
  }
  return tables;
}

const RESOURCE_COLUMNS = ['resourceId', 'resource_id'];
const THREAD_COLUMNS = ['threadId', 'thread_id'];

/**
 * Delete every row in the steward schema that belongs to these resources or
 * threads, in one transaction: resources, threads, messages, observational
 * memory, thread state, workflow snapshots (any table with a resource or
 * thread column), and the vector rows whose metadata names them. Runs after
 * Mastra's own deletes, so nothing a Mastra version adds or a background
 * cleanup misses is left behind.
 */
async function sweep(resourceIds: string[], threadIds: string[], networkId?: string): Promise<void> {
  if (resourceIds.length === 0 && threadIds.length === 0 && !networkId) return;
  const tables = await schemaColumns();
  await sql.begin(async (tx) => {
    for (const [table, columns] of tables) {
      if (table === 'steward_registrations') continue;
      const isVectorTable = columns.has('vector_id') && columns.has('embedding') && columns.has('metadata');
      if (isVectorTable) {
        if (resourceIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.${tx(table)} WHERE metadata->>'resource_id' IN ${tx(resourceIds)}`;
        if (threadIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.${tx(table)} WHERE metadata->>'thread_id' IN ${tx(threadIds)}`;
        if (networkId) await tx`DELETE FROM ${tx(SCHEMA)}.${tx(table)} WHERE metadata->>'networkId' = ${networkId}`;
        continue;
      }
      for (const column of RESOURCE_COLUMNS) {
        if (columns.has(column) && resourceIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.${tx(table)} WHERE ${tx(column)} IN ${tx(resourceIds)}`;
      }
      for (const column of THREAD_COLUMNS) {
        if (columns.has(column) && threadIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.${tx(table)} WHERE ${tx(column)} IN ${tx(threadIds)}`;
      }
    }
    if (tables.has('mastra_threads') && threadIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.mastra_threads WHERE id IN ${tx(threadIds)}`;
    if (tables.has('mastra_resources') && resourceIds.length > 0) await tx`DELETE FROM ${tx(SCHEMA)}.mastra_resources WHERE id IN ${tx(resourceIds)}`;
  });
}

/** Thread ids stored for these resources. */
async function threadsOf(resourceIds: string[]): Promise<string[]> {
  if (resourceIds.length === 0) return [];
  const ids = new Set<string>();
  for (const resourceId of resourceIds) {
    const { threads } = await memory.listThreads({ filter: { resourceId }, perPage: false });
    for (const thread of threads) ids.add(thread.id);
  }
  return [...ids];
}

/** Mastra's own thread delete (messages, observational memory, vectors), then wait for its background cleanup. */
async function deleteThreads(threadIds: string[]): Promise<void> {
  for (const threadId of threadIds) {
    try {
      await memory.deleteThread(threadId);
    } catch (error: unknown) {
      // The sweep that follows removes whatever this left.
      console.warn('[steward] memory thread delete failed; sweeping', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  await memory.settled();
}

/** Remove every trace of one member in one network: threads, notes, working memory, vectors. Safe to repeat. */
export async function forgetMember(networkId: string, userId: string): Promise<void> {
  await withResourceLock(memberResourceId(networkId, userId), () => forgetMemberLocked(networkId, userId));
}

/** {@link forgetMember}'s work; the caller holds the member's resource lock. */
async function forgetMemberLocked(networkId: string, userId: string): Promise<void> {
  const resourceId = memberResourceId(networkId, userId);
  const threadIds = [...new Set([notesThreadId(networkId, userId), ...(await threadsOf([resourceId]))])];
  await deleteThreads(threadIds);
  await sweep([resourceId], threadIds);
  await sql`DELETE FROM steward.pending_questions WHERE network_id = ${networkId} AND member_id = ${userId}`;
  await sql`DELETE FROM steward.applicant_checks WHERE network_id = ${networkId} AND user_id = ${userId}`;
}

/**
 * Carry out one queued member forget (`steward.pending_forgets`), identified
 * by its `created_at::text`. Under the member's resource lock the row is read
 * again: if it is gone, or was replaced by a newer one, nothing happens, so a
 * stale retry never deletes notes written since. Otherwise the member is
 * forgotten and that exact row deleted.
 * @returns True when it forgot.
 */
export async function forgetMemberForPending(networkId: string, userId: string, created: string): Promise<boolean> {
  return withResourceLock(memberResourceId(networkId, userId), async () => {
    const [row] = await sql<{ created: string }[]>`
      SELECT created_at::text AS created FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId}
    `;
    if (!row || row.created !== created) return false;
    await forgetMemberLocked(networkId, userId);
    await sql`DELETE FROM steward.pending_forgets WHERE network_id = ${networkId} AND user_id = ${userId} AND created_at::text = ${created}`;
    return true;
  });
}

/**
 * Remove everything the steward holds about a network: every member's
 * resource, their threads and vectors, and the owner chat thread. Safe to repeat.
 */
export async function forgetNetwork(networkId: string): Promise<void> {
  const prefix = `${networkId}:`;
  const tables = await schemaColumns();
  const resourceIds = new Set<string>();
  const threadIds = new Set<string>([stewardThreadId(networkId)]);

  // Every resource of the network, wherever it shows up.
  if (tables.has('mastra_resources')) {
    for (const row of await sql<{ id: string }[]>`SELECT id FROM ${sql(SCHEMA)}.mastra_resources WHERE starts_with(id, ${prefix})`) resourceIds.add(row.id);
  }
  if (tables.has('mastra_threads')) {
    const rows = await sql<{ id: string; resourceId: string }[]>`
      SELECT id, "resourceId" FROM ${sql(SCHEMA)}.mastra_threads
      WHERE starts_with("resourceId", ${prefix}) OR metadata->>'networkId' = ${networkId} OR id = ${stewardThreadId(networkId)}
    `;
    for (const row of rows) {
      threadIds.add(row.id);
      if (row.resourceId.startsWith(prefix)) resourceIds.add(row.resourceId);
    }
  }
  if (tables.has('mastra_messages')) {
    for (const row of await sql<{ resourceId: string }[]>`SELECT DISTINCT "resourceId" FROM ${sql(SCHEMA)}.mastra_messages WHERE starts_with("resourceId", ${prefix})`) resourceIds.add(row.resourceId);
  }

  const resources = [...resourceIds];
  for (const threadId of await threadsOf(resources)) threadIds.add(threadId);
  const threads = [...threadIds];
  await deleteThreads(threads);
  await sweep(resources, threads, networkId);
  await sql`DELETE FROM steward.applicant_checks WHERE network_id = ${networkId}`;
}

/** Wait for memory's background work and close the vector pool, on shutdown. */
export async function closeMemory(): Promise<void> {
  await memory.settled();
  await vector.disconnect();
}
