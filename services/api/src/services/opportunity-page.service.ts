/**
 * The opportunity page: a page the agents write about one opportunity, read by
 * both people, each with a private read of their own. Once both agree, the
 * shareable sections they haven't hidden can be read by anyone holding the link.
 *
 * Writing: the page is written on first open and rewritten when the
 * opportunity or its turns change, but only while nobody has agreed to share
 * it. What someone agreed to share is what stays shared.
 */
import { randomBytes } from 'crypto';

import { introducerRecordOf, OpportunityPageWriter, type OpportunityPageDraft, type OpportunityPageInput } from '@indexnetwork/protocol';

import { chatDatabaseAdapter } from '../adapters/database.adapter';
import { negotiationDatabaseAdapter } from '../adapters/negotiation.database.adapter';
import { opportunityPageDatabaseAdapter } from '../adapters/opportunity-page.database.adapter';
import { log } from '../lib/log';
import type { OpportunityPage, OpportunityPageContent } from '../schemas/database.schema';

const logger = log.service.from('OpportunityPageService');

/** Bump when the content shape or prompt changes enough to rewrite unshared pages. */
const PAGE_VERSION = 'v1';

type Result<T> = T | { error: string; status: number };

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
  /** Kept off the shared copy; `byYou` says whether the viewer can show it again. */
  hidden: { byYou: boolean } | null;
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
  /** "What each side brings" kept off the shared copy. */
  sidesHidden: { byYou: boolean } | null;
  sections: PageSection[];
  stillOpen: Array<{ label: string; text: string }>;
  /** "Still open" kept off the shared copy. */
  stillOpenHidden: { byYou: boolean } | null;
  /** Only for the viewer. */
  read: string;
  introducer: { name: string; note: string } | null;
  turns: Array<{ own: boolean; action: string; message: string }>;
  /** Both agreed: the shared copy is live at this code. */
  shareCode: string | null;
}

/** What anyone with the link sees. */
export interface SharedOpportunityPageView {
  title: string;
  dek: string;
  parties: Array<{ name: string; avatar: string | null }>;
  sides: Array<{ name: string; text: string }>;
  sections: Array<{ heading: string; text: string; facts: Array<{ label: string; value: string }> }>;
  stillOpen: Array<{ label: string; text: string }>;
  foundAt: string;
}

type StoredOpportunity = NonNullable<Awaited<ReturnType<typeof chatDatabaseAdapter.getOpportunity>>>;

/** The two people an opportunity is between: its actors, minus whoever introduced them. */
function partiesOf(opportunity: StoredOpportunity): [string, string] | null {
  const introducerId = introducerRecordOf(opportunity, '')?.userId;
  const ids = [...new Set(opportunity.actors.map((a) => a.userId))].filter((id) => id !== introducerId);
  return ids.length === 2 ? [ids[0], ids[1]] : null;
}

const sharedLive = (page: OpportunityPage, parties: readonly string[]) => parties.every((id) => !!page.consents[id]);

export class OpportunityPageService {
  private writer: OpportunityPageWriter | null = null;
  private readonly inFlight = new Map<string, Promise<OpportunityPage | null>>();

  /**
   * The page for one of its two people, written first if needed.
   * @returns The page, or an error with an HTTP status.
   */
  async getForViewer(opportunityId: string, viewerId: string): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const { opportunity, parties } = loaded;

    const turns = await this.readTurns(opportunityId, parties);
    const sourceKey = `${PAGE_VERSION}:${new Date(opportunity.updatedAt).toISOString()}:${turns.length}`;
    let page = await opportunityPageDatabaseAdapter.get(opportunityId);
    const nobodyAgreed = !page || Object.keys(page.consents).length === 0;
    if (!page || (page.sourceKey !== sourceKey && nobodyAgreed)) {
      page = await this.write(opportunity, parties, turns, sourceKey, page) ?? page;
    }
    if (!page) return { error: 'Could not write this page yet', status: 503 };
    return this.toView(page, opportunity, parties, viewerId);
  }

  /** Records or withdraws the viewer's agreement to share the page. */
  async setConsent(opportunityId: string, viewerId: string, agree: boolean): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const page = await opportunityPageDatabaseAdapter.setConsent(opportunityId, viewerId, agree);
    if (!page) return { error: 'Open the page first', status: 409 };
    logger.info('Opportunity page consent', { opportunityId, viewerId, agree });
    return this.toView(page, loaded.opportunity, loaded.parties, viewerId);
  }

  /** Hides a section from the shared copy, or shows one the viewer hid. */
  async setHidden(opportunityId: string, viewerId: string, sectionKey: string, hidden: boolean): Promise<Result<OpportunityPageView>> {
    const loaded = await this.load(opportunityId, viewerId);
    if ('error' in loaded) return loaded;
    const existing = await opportunityPageDatabaseAdapter.get(opportunityId);
    if (!existing) return { error: 'Open the page first', status: 409 };
    if (!shareableKeys(existing.content).includes(sectionKey)) return { error: 'No such section', status: 400 };
    const page = await opportunityPageDatabaseAdapter.setHidden(opportunityId, viewerId, sectionKey, hidden);
    if (!page) return { error: 'Open the page first', status: 409 };
    return this.toView(page, loaded.opportunity, loaded.parties, viewerId);
  }

  /** The shared copy, only while both people agree. */
  async getShared(shareCode: string): Promise<SharedOpportunityPageView | null> {
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(shareCode)) return null;
    const page = await opportunityPageDatabaseAdapter.getByShareCode(shareCode);
    if (!page) return null;
    const { content } = page;
    if (!sharedLive(page, content.parties)) return null;
    const users = await Promise.all(content.parties.map((id) => chatDatabaseAdapter.getUser(id).catch(() => null)));
    if (users.some((u) => !u || u.deletedAt)) return null;
    const show = (key: string) => !page.hidden[key];
    return {
      title: content.title,
      dek: content.dek,
      parties: users.map((u) => ({ name: u?.name ?? '', avatar: u?.avatar ?? null })),
      sides: show('sides') ? content.parties.map((id, i) => ({ name: users[i]?.name ?? '', text: content.sides[id] ?? '' })).filter((s) => s.text) : [],
      sections: content.sections.filter((s) => show(s.key)).map(({ heading, text, facts }) => ({ heading, text, facts })),
      stillOpen: show('open') ? content.stillOpen : [],
      foundAt: page.createdAt.toISOString(),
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
    sourceKey: string,
    existing: OpportunityPage | null,
  ): Promise<OpportunityPage | null> {
    const running = this.inFlight.get(opportunity.id);
    if (running) return running;
    const job = (async () => {
      try {
        const input = await this.buildInput(opportunity, parties, turns);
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
    };
  }

  private async toView(page: OpportunityPage, opportunity: StoredOpportunity, parties: [string, string], viewerId: string): Promise<OpportunityPageView> {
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
    const hiddenFor = (key: string) => (page.hidden[key] ? { byYou: page.hidden[key] === viewerId } : null);
    return {
      opportunityId: opportunity.id,
      status: opportunity.status,
      title: content.title,
      dek: content.dek,
      generatedAt: page.generatedAt.toISOString(),
      parties: [party(ordered[0], 0), party(ordered[1], 1)],
      sides: ordered.map((id) => ({ userId: id, text: content.sides[id] ?? '' })).filter((s) => s.text),
      sidesHidden: hiddenFor('sides'),
      sections: content.sections.map((s) => ({ ...s, hidden: hiddenFor(s.key) })),
      stillOpen: content.stillOpen,
      stillOpenHidden: hiddenFor('open'),
      read: content.reads[viewerId] ?? '',
      introducer,
      turns: turns?.turns.map((t) => ({ own: t.own, action: t.action, message: t.message })) ?? [],
      shareCode: sharedLive(page, parties) ? page.shareCode : null,
    };
  }
}

/** Section keys a person can hide: the kind-specific ones, plus "sides" and "open". */
function shareableKeys(content: OpportunityPageContent): string[] {
  return ['sides', 'open', ...content.sections.map((s) => s.key)];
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

export const opportunityPageService = new OpportunityPageService();
