/**
 * The opportunity page: a page the agents write about one opportunity, read by
 * both people, each with a private read of their own. It is also a shared
 * space: either person can add notes and files. Each item is either for the two
 * of them, or also for anyone with the link.
 *
 * Either person can make the page public on their own; then anyone holding the
 * link reads everything but the private parts (reads, introducer note, turns,
 * items kept between the two).
 *
 * Writing: the page is written on first open and rewritten when the
 * opportunity, its turns, or its public notes change. Only notes marked for
 * anyone with the link reach the writer, so a note kept between the two never
 * ends up in text that may be shared.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import path from 'path';

import { introducerRecordOf, OpportunityPageWriter, type OpportunityPageDraft, type OpportunityPageInput } from '@indexnetwork/protocol';

import { chatDatabaseAdapter } from '../adapters/database.adapter';
import { negotiationDatabaseAdapter } from '../adapters/negotiation.database.adapter';
import { opportunityPageDatabaseAdapter } from '../adapters/opportunity-page.database.adapter';
import { log } from '../lib/log';
import { validateFileByMetadata } from '../lib/uploads.config';
import type { OpportunityPage, OpportunityPageContent, OpportunityPageItem } from '../schemas/database.schema';

const logger = log.service.from('OpportunityPageService');

/** Bump when the content shape or prompt changes enough to rewrite unshared pages. */
const PAGE_VERSION = 'v1';

type Result<T> = T | { error: string; status: number };

/** Where page files live. */
export interface PageFileStore {
  uploadBuffer(buffer: Buffer, key: string, contentType: string): Promise<string>;
  downloadFile(key: string): Promise<Buffer>;
}

/** A note or file on the page, as one of the two sees it. */
export interface PageItem {
  id: string;
  kind: 'note' | 'file';
  text: string;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  /** Also on the public copy, when the page is shared. */
  public: boolean;
  byYou: boolean;
  byName: string;
  createdAt: string;
}

/** A file ready to send. */
export interface PageFile {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
}

const MAX_NOTE_LENGTH = 4000;
const MAX_ITEMS = 50;

export interface PageParty {
  userId: string;
  name: string;
  avatar: string | null;
  agreed: boolean;
}

export interface PageSection {
  key: string;
  heading: string;
  text: string;
  facts: Array<{ label: string; value: string }>;
}

/** The page as one of its two people sees it. */
export interface OpportunityPageView {
  opportunityId: string;
  status: string;
  title: string;
  dek: string;
  generatedAt: string;
  /** The viewer first, then the other person. */
  parties: [PageParty, PageParty];
  sides: Array<{ userId: string; text: string }>;
  sections: PageSection[];
  stillOpen: Array<{ label: string; text: string }>;
  /** Only for the viewer. */
  read: string;
  introducer: { name: string; note: string } | null;
  turns: Array<{ own: boolean; action: string; message: string }>;
  /** Someone shared it: the public copy is live at this code. */
  shareCode: string | null;
  /** Notes and files the two added, oldest first. */
  items: PageItem[];
}

/** What anyone with the link sees. */
export interface SharedOpportunityPageView {
  /** Who made it public. */
  sharedBy: string[];
  title: string;
  dek: string;
  parties: Array<{ name: string; avatar: string | null }>;
  sides: Array<{ name: string; text: string }>;
  sections: Array<{ heading: string; text: string; facts: Array<{ label: string; value: string }> }>;
  stillOpen: Array<{ label: string; text: string }>;
  foundAt: string;
  /** Notes and files marked for anyone with the link. */
  items: Array<{ id: string; kind: 'note' | 'file'; text: string; fileName: string | null; mimeType: string | null; sizeBytes: number | null; byName: string; createdAt: string }>;
}

type StoredOpportunity = NonNullable<Awaited<ReturnType<typeof chatDatabaseAdapter.getOpportunity>>>;

/** The two people an opportunity is between: its actors, minus whoever introduced them. */
function partiesOf(opportunity: StoredOpportunity): [string, string] | null {
  const introducerId = introducerRecordOf(opportunity, '')?.userId;
  const ids = [...new Set(opportunity.actors.map((a) => a.userId))].filter((id) => id !== introducerId);
  return ids.length === 2 ? [ids[0], ids[1]] : null;
}

/** Public once either person shares it. */
const sharedLive = (page: OpportunityPage, parties: readonly string[]) => parties.some((id) => !!page.consents[id]);

export class OpportunityPageService {
  private writer: OpportunityPageWriter | null = null;
  private readonly inFlight = new Map<string, Promise<OpportunityPage | null>>();

  constructor(private readonly files: PageFileStore) {}

  /**
   * The page for one of its two people, written first if needed.
   * @returns The page, or an error with an HTTP status.
   */
  async getForViewer(opportunityId: string, viewerId: string): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const { opportunity, parties } = loaded;

    const [turns, items] = await Promise.all([
      this.readTurns(opportunityId, parties),
      opportunityPageDatabaseAdapter.listItems(opportunityId),
    ]);
    const notes = items.filter((i) => i.public && (i.text.trim() || i.fileName));
    const notesKey = notes.length ? createHash('sha1').update(notes.map((n) => n.id).join(',')).digest('hex').slice(0, 12) : '0';
    const sourceKey = `${PAGE_VERSION}:${new Date(opportunity.updatedAt).toISOString()}:${turns.length}:${notesKey}`;
    let page = await opportunityPageDatabaseAdapter.get(opportunityId);
    if (!page || page.sourceKey !== sourceKey) {
      page = await this.write(opportunity, parties, turns, notes, sourceKey, page) ?? page;
    }
    if (!page) return { error: 'Could not write this page yet', status: 503 };
    return this.toView(page, opportunity, parties, viewerId, items);
  }

  /** Adds a note from the viewer; the page is rewritten with it when it is public. */
  async addNote(opportunityId: string, viewerId: string, text: string, isPublic: boolean): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const clean = text.trim().slice(0, MAX_NOTE_LENGTH);
    if (!clean) return { error: 'Write something first', status: 400 };
    const full = await this.checkRoom(opportunityId);
    if (full) return full;
    await opportunityPageDatabaseAdapter.addItem({ opportunityId, userId: viewerId, text: clean, public: isPublic });
    logger.info('Opportunity page note added', { opportunityId, viewerId, isPublic });
    return this.getForViewer(opportunityId, viewerId);
  }

  /** Stores a file from the viewer on the page. */
  async addFile(
    opportunityId: string,
    viewerId: string,
    file: { filename: string; mimeType: string; buffer: Buffer },
    caption: string,
    isPublic: boolean,
  ): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const check = validateFileByMetadata(file.filename, file.mimeType, file.buffer.length, 'general');
    if (!check.isValid) return { error: check.message ?? 'This file type is not supported', status: 400 };
    const full = await this.checkRoom(opportunityId);
    if (full) return full;
    const ext = path.extname(file.filename).toLowerCase().replace(/[^.a-z0-9]/g, '');
    const key = `opportunity-files/${opportunityId}/${randomUUID()}${ext}`;
    await this.files.uploadBuffer(file.buffer, key, file.mimeType);
    await opportunityPageDatabaseAdapter.addItem({
      opportunityId,
      userId: viewerId,
      text: caption.trim().slice(0, MAX_NOTE_LENGTH),
      fileKey: key,
      fileName: path.basename(file.filename).slice(0, 200),
      mimeType: file.mimeType,
      sizeBytes: file.buffer.length,
      public: isPublic,
    });
    logger.info('Opportunity page file added', { opportunityId, viewerId, isPublic, sizeBytes: file.buffer.length });
    return this.getForViewer(opportunityId, viewerId);
  }

  /** Changes who can see one of the viewer's own items. */
  async setItemPublic(opportunityId: string, viewerId: string, itemId: string, isPublic: boolean): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const row = await opportunityPageDatabaseAdapter.setItemPublic(opportunityId, itemId, viewerId, isPublic);
    if (!row) return { error: 'Only whoever added it can change it', status: 404 };
    return this.getForViewer(opportunityId, viewerId);
  }

  /** Removes one of the viewer's own items. */
  async removeItem(opportunityId: string, viewerId: string, itemId: string): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const removed = await opportunityPageDatabaseAdapter.removeItem(opportunityId, itemId, viewerId);
    if (!removed) return { error: 'Only whoever added it can remove it', status: 404 };
    return this.getForViewer(opportunityId, viewerId);
  }

  /** A file on the page, for either of the two. */
  async getFileForViewer(opportunityId: string, viewerId: string, itemId: string): Promise<Result<PageFile>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const item = await opportunityPageDatabaseAdapter.getItem(opportunityId, itemId);
    return this.readFile(item);
  }

  /** A public file on a shared page, for anyone with the link. */
  async getSharedFile(shareCode: string, itemId: string): Promise<Result<PageFile>> {
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(shareCode)) return { error: 'Not found', status: 404 };
    const page = await opportunityPageDatabaseAdapter.getByShareCode(shareCode);
    if (!page || !sharedLive(page, page.content.parties)) return { error: 'Not found', status: 404 };
    const item = await opportunityPageDatabaseAdapter.getItem(page.opportunityId, itemId);
    if (!item?.public) return { error: 'Not found', status: 404 };
    return this.readFile(item);
  }

  private async readFile(item: OpportunityPageItem | null): Promise<Result<PageFile>> {
    if (!item?.fileKey) return { error: 'File not found', status: 404 };
    const buffer = await this.files.downloadFile(item.fileKey);
    return { buffer, fileName: item.fileName ?? 'file', mimeType: item.mimeType ?? 'application/octet-stream' };
  }

  private async checkRoom(opportunityId: string): Promise<{ error: string; status: number } | null> {
    const items = await opportunityPageDatabaseAdapter.listItems(opportunityId);
    return items.length >= MAX_ITEMS ? { error: 'This page is full; remove something first', status: 409 } : null;
  }

  /** Makes the page public from the viewer's side, or stops sharing it from their side. */
  async setConsent(opportunityId: string, viewerId: string, agree: boolean): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const page = await opportunityPageDatabaseAdapter.setConsent(opportunityId, viewerId, agree);
    if (!page) return { error: 'Open the page first', status: 409 };
    logger.info('Opportunity page consent', { opportunityId, viewerId, agree });
    const items = await opportunityPageDatabaseAdapter.listItems(opportunityId);
    return this.toView(page, loaded.opportunity, loaded.parties, viewerId, items);
  }

  /** The public copy, while at least one person shares it. */
  async getShared(shareCode: string): Promise<SharedOpportunityPageView | null> {
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(shareCode)) return null;
    const page = await opportunityPageDatabaseAdapter.getByShareCode(shareCode);
    if (!page) return null;
    const { content } = page;
    if (!sharedLive(page, content.parties)) return null;
    const users = await Promise.all(content.parties.map((id) => chatDatabaseAdapter.getUser(id).catch(() => null)));
    if (users.some((u) => !u || u.deletedAt)) return null;
    const items = await opportunityPageDatabaseAdapter.listItems(page.opportunityId);
    const nameOf = (userId: string) => users[content.parties.indexOf(userId)]?.name ?? '';
    return {
      sharedBy: content.parties.map((id, i) => (page.consents[id] ? users[i]?.name ?? '' : '')).filter(Boolean),
      title: content.title,
      dek: content.dek,
      parties: users.map((u) => ({ name: u?.name ?? '', avatar: u?.avatar ?? null })),
      sides: content.parties.map((id, i) => ({ name: users[i]?.name ?? '', text: content.sides[id] ?? '' })).filter((s) => s.text),
      sections: content.sections.map(({ heading, text, facts }) => ({ heading, text, facts })),
      stillOpen: content.stillOpen,
      foundAt: page.createdAt.toISOString(),
      items: items.filter((i) => i.public).map((i) => ({
        id: i.id,
        kind: i.fileKey ? 'file' as const : 'note' as const,
        text: i.text,
        fileName: i.fileName,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
        byName: nameOf(i.userId),
        createdAt: i.createdAt.toISOString(),
      })),
    };
  }

  private async load(opportunityId: string, viewerId: string): Promise<Result<{ opportunity: StoredOpportunity; parties: [string, string] }>> {
    const opportunity = await chatDatabaseAdapter.getOpportunity(opportunityId);
    if (!opportunity) return { error: 'Opportunity not found', status: 404 };
    const parties = partiesOf(opportunity);
    if (!parties) return { error: 'This opportunity has no page', status: 404 };
    if (!parties.includes(viewerId)) return { error: 'Not authorized to view this opportunity', status: 403 };
    return { opportunity, parties };
  }

  /** The agents' turns, marked by which of the two parties took each. */
  private async readTurns(opportunityId: string, parties: [string, string]): Promise<Array<{ seat: string; action: string; message: string }>> {
    for (const seat of parties) {
      const context = await negotiationDatabaseAdapter.readNegotiationContext(opportunityId, seat);
      if (context) {
        const other = seat === parties[0] ? parties[1] : parties[0];
        return context.turns.map((t) => ({ seat: t.own ? seat : other, action: t.action, message: t.message }));
      }
    }
    return [];
  }

  private async write(
    opportunity: StoredOpportunity,
    parties: [string, string],
    turns: Array<{ seat: string; action: string; message: string }>,
    notes: OpportunityPageItem[],
    sourceKey: string,
    existing: OpportunityPage | null,
  ): Promise<OpportunityPage | null> {
    const running = this.inFlight.get(opportunity.id);
    if (running) return running;
    const job = (async () => {
      try {
        const input = await this.buildInput(opportunity, parties, turns, notes);
        this.writer ??= new OpportunityPageWriter();
        const draft = await this.writer.invoke(input);
        if (!draft) return null;
        const content = toContent(draft, parties);
        const shareCode = existing?.shareCode ?? randomBytes(9).toString('base64url');
        return await opportunityPageDatabaseAdapter.saveContent(opportunity.id, content, sourceKey, shareCode);
      } catch (error) {
        logger.error('Could not write opportunity page', { opportunityId: opportunity.id, error });
        return null;
      } finally {
        this.inFlight.delete(opportunity.id);
      }
    })();
    this.inFlight.set(opportunity.id, job);
    return job;
  }

  private async buildInput(
    opportunity: StoredOpportunity,
    parties: [string, string],
    turns: Array<{ seat: string; action: string; message: string }>,
    notes: OpportunityPageItem[],
  ): Promise<OpportunityPageInput> {
    const party = async (userId: string) => {
      const [profile, intents] = await Promise.all([
        chatDatabaseAdapter.getProfile(userId),
        chatDatabaseAdapter.getActiveIntents(userId),
      ]);
      return {
        name: profile?.identity?.name ?? 'Unknown',
        bio: profile?.identity?.bio ?? '',
        location: profile?.identity?.location ?? '',
        context: profile?.context ?? '',
        intents: intents.map((i) => i.payload),
      };
    };
    const [a, b] = await Promise.all(parties.map(party));
    const record = introducerRecordOf(opportunity, '');
    const introducerUser = record ? await chatDatabaseAdapter.getUser(record.userId).catch(() => null) : null;
    return {
      a,
      b,
      matchReasoning: opportunity.interpretation?.reasoning ?? '',
      category: opportunity.interpretation?.category ?? 'connection',
      turns: turns.map((t) => ({ party: t.seat === parties[0] ? 'a' : 'b', action: t.action, message: t.message })),
      ...(record && introducerUser?.name ? { introducer: { name: introducerUser.name, note: record.context } } : {}),
      ...(notes.length ? {
        notes: notes.map((n) => ({
          party: n.userId === parties[0] ? 'a' as const : 'b' as const,
          text: n.text,
          ...(n.fileName ? { fileName: n.fileName } : {}),
        })),
      } : {}),
    };
  }

  private async toView(
    page: OpportunityPage,
    opportunity: StoredOpportunity,
    parties: [string, string],
    viewerId: string,
    items: OpportunityPageItem[],
  ): Promise<OpportunityPageView> {
    const { content } = page;
    const ordered: [string, string] = parties[0] === viewerId ? [parties[0], parties[1]] : [parties[1], parties[0]];
    const [users, turns, introducer] = await Promise.all([
      Promise.all(ordered.map((id) => chatDatabaseAdapter.getUser(id).catch(() => null))),
      negotiationDatabaseAdapter.readNegotiationContext(opportunity.id, viewerId).catch(() => null),
      (async () => {
        const record = introducerRecordOf(opportunity, viewerId);
        if (!record) return null;
        const user = await chatDatabaseAdapter.getUser(record.userId).catch(() => null);
        return user?.name ? { name: user.name, note: record.context } : null;
      })(),
    ]);
    const party = (id: string, i: number): PageParty => ({
      userId: id,
      name: users[i]?.name ?? 'Unknown',
      avatar: users[i]?.avatar ?? null,
      agreed: !!page.consents[id],
    });
    return {
      opportunityId: opportunity.id,
      status: opportunity.status,
      title: content.title,
      dek: content.dek,
      generatedAt: page.generatedAt.toISOString(),
      parties: [party(ordered[0], 0), party(ordered[1], 1)],
      sides: ordered.map((id) => ({ userId: id, text: content.sides[id] ?? '' })).filter((s) => s.text),
      sections: content.sections,
      stillOpen: content.stillOpen,
      read: content.reads[viewerId] ?? '',
      introducer,
      turns: turns?.turns.map((t) => ({ own: t.own, action: t.action, message: t.message })) ?? [],
      shareCode: sharedLive(page, parties) ? page.shareCode : null,
      items: items.map((i) => ({
        id: i.id,
        kind: i.fileKey ? 'file' : 'note',
        text: i.text,
        fileName: i.fileName,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
        public: i.public,
        byYou: i.userId === viewerId,
        byName: users[ordered.indexOf(i.userId)]?.name ?? '',
        createdAt: i.createdAt.toISOString(),
      })),
    };
  }
}


function toContent(draft: OpportunityPageDraft, parties: [string, string]): OpportunityPageContent {
  return {
    title: draft.title,
    dek: draft.dek,
    parties,
    sides: { [parties[0]]: draft.sides.a, [parties[1]]: draft.sides.b },
    sections: draft.sections,
    stillOpen: draft.stillOpen,
    reads: { [parties[0]]: draft.reads.a, [parties[1]]: draft.reads.b },
  };
}
