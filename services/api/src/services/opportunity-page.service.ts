/**
 * The opportunity page: a shared space for the two people an opportunity is
 * between. It shows who they are, from their own profiles, and the notes and
 * files either of them added. Nothing on it is written by a model: before two
 * people have met, a summary of terms or "what each side brings" is a guess.
 *
 * Each item is either kept between the two or shown to anyone with the link.
 * Either person can share the page on their own; then anyone holding the link
 * sees both people and the items marked for anyone with the link. Private
 * parts (the agents' turns, an introducer's note, items kept between the two)
 * never leave the two.
 */
import { randomBytes, randomUUID } from 'crypto';
import path from 'path';

import { introducerRecordOf } from '@indexnetwork/protocol';

import { chatDatabaseAdapter } from '../adapters/database.adapter';
import { negotiationDatabaseAdapter } from '../adapters/negotiation.database.adapter';
import { opportunityPageDatabaseAdapter } from '../adapters/opportunity-page.database.adapter';
import { log } from '../lib/log';
import { validateFileByMetadata } from '../lib/uploads.config';
import type { OpportunityPage, OpportunityPageItem } from '../schemas/database.schema';

const logger = log.service.from('OpportunityPageService');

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

/** One of the two people, as their own profile describes them. */
export interface PageParty {
  userId: string;
  name: string;
  avatar: string | null;
  bio: string;
  location: string;
  /** They shared the page. */
  agreed: boolean;
}

/** The page as one of its two people sees it. */
export interface OpportunityPageView {
  opportunityId: string;
  status: string;
  /** When the agents found it. */
  foundAt: string;
  /** The viewer first, then the other person. */
  parties: [PageParty, PageParty];
  /** Only for the two. */
  introducer: { name: string; note: string } | null;
  /** Only for the two. */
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
  parties: Array<{ name: string; avatar: string | null; bio: string; location: string }>;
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
  constructor(private readonly files: PageFileStore) {}

  /**
   * The page for one of its two people, made on first open.
   * @returns The page, or an error with an HTTP status.
   */
  async getForViewer(opportunityId: string, viewerId: string): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const { opportunity, parties } = loaded;
    const [page, items] = await Promise.all([
      opportunityPageDatabaseAdapter.ensure(opportunityId, parties, randomBytes(9).toString('base64url')),
      opportunityPageDatabaseAdapter.listItems(opportunityId),
    ]);
    return this.toView(page, opportunity, parties, viewerId, items);
  }

  /** Adds a note from the viewer. */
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
    const { parties } = page.content;
    if (!sharedLive(page, parties)) return null;
    const people = await Promise.all(parties.map((id) => this.person(id)));
    if (people.some((p) => !p)) return null;
    const items = await opportunityPageDatabaseAdapter.listItems(page.opportunityId);
    const nameOf = (userId: string) => people[parties.indexOf(userId)]?.name ?? '';
    const opportunity = await chatDatabaseAdapter.getOpportunity(page.opportunityId);
    return {
      sharedBy: parties.map((id, i) => (page.consents[id] ? people[i]?.name ?? '' : '')).filter(Boolean),
      parties: people.map((p) => ({ name: p?.name ?? '', avatar: p?.avatar ?? null, bio: p?.bio ?? '', location: p?.location ?? '' })),
      foundAt: new Date(opportunity?.createdAt ?? page.createdAt).toISOString(),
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

  /** A person as their own profile describes them; null when the account is gone. */
  private async person(userId: string): Promise<{ name: string; avatar: string | null; bio: string; location: string } | null> {
    const [user, profile] = await Promise.all([
      chatDatabaseAdapter.getUser(userId).catch(() => null),
      chatDatabaseAdapter.getProfile(userId).catch(() => null),
    ]);
    if (!user || user.deletedAt) return null;
    return {
      name: user.name ?? profile?.identity?.name ?? '',
      avatar: user.avatar ?? null,
      bio: profile?.identity?.bio ?? '',
      location: profile?.identity?.location ?? '',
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

  private async toView(
    page: OpportunityPage,
    opportunity: StoredOpportunity,
    parties: [string, string],
    viewerId: string,
    items: OpportunityPageItem[],
  ): Promise<OpportunityPageView> {
    const ordered: [string, string] = parties[0] === viewerId ? [parties[0], parties[1]] : [parties[1], parties[0]];
    const [people, turns, introducer] = await Promise.all([
      Promise.all(ordered.map((id) => this.person(id))),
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
      name: people[i]?.name || 'Unknown',
      avatar: people[i]?.avatar ?? null,
      bio: people[i]?.bio ?? '',
      location: people[i]?.location ?? '',
      agreed: !!page.consents[id],
    });
    return {
      opportunityId: opportunity.id,
      status: opportunity.status,
      foundAt: new Date(opportunity.createdAt).toISOString(),
      parties: [party(ordered[0], 0), party(ordered[1], 1)],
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
        byName: people[ordered.indexOf(i.userId)]?.name ?? '',
        createdAt: i.createdAt.toISOString(),
      })),
    };
  }
}
