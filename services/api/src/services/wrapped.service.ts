import { cacheAdapter, isRedisConfigured } from '../adapters/cache.adapter';
import { wrappedDatabaseAdapter, type WrappedDatabaseAdapter, type WrappedWindow } from '../adapters/wrapped.database.adapter';
import { log } from '../lib/log';
import { createCharacter, type WrappedCharacter } from '../lib/wrapped/character';
import { drawCharacter, type Illustration } from '../lib/wrapped/illustration';

const logger = log.service.from('WrappedService');

/** The year this Wrapped covers. */
export const WRAPPED_YEAR = 2026;

/** A character is made once and kept, so a person sees the same one every visit. */
const CHARACTER_TTL_SECONDS = 60 * 60 * 24 * 90;
/** Raise this when the prompts change, so everyone's character is made again under the new ones. */
const CHARACTER_VERSION = 'v2';
/** How many intents the character is read from; more adds cost, not signal. */
const MAX_INTENTS = 60;

/** Where character pictures are kept. */
export interface WrappedImageStore {
  uploadBuffer(buffer: Buffer, key: string, contentType: string): Promise<string>;
  downloadFile(key: string): Promise<Buffer>;
}

/** A character as kept between visits: its words, and where its picture is. */
interface KeptCharacter extends WrappedCharacter {
  image: { key: string; contentType: string } | null;
}

export interface Wrapped {
  year: number;
  /** Null when the person has no intents in the window, or the character could not be made. */
  character: {
    name: string;
    description: string;
    /** The picture as a data URL; null when it could not be drawn yet. */
    image: string | null;
  } | null;
}

type CharacterReader = (intents: string[]) => Promise<WrappedCharacter | null>;
type CharacterDrawer = (prompt: string) => Promise<Illustration | null>;

/**
 * One person's Wrapped: the character their intents add up to, with its
 * picture. Reads only the caller's own intents.
 */
export class WrappedService {
  /** Characters made on this instance when Redis is not configured. */
  private readonly local = new Map<string, KeptCharacter>();
  private readonly inflight = new Map<string, Promise<KeptCharacter | null>>();

  constructor(
    private readonly images: WrappedImageStore,
    private readonly db: WrappedDatabaseAdapter = wrappedDatabaseAdapter,
    private readonly readCharacter: CharacterReader = createCharacter,
    private readonly draw: CharacterDrawer = drawCharacter,
  ) {}

  /**
   * The caller's Wrapped for the current year.
   *
   * @param userId - The person asking; only their own intents are read.
   * @returns Their character with its picture, or a null character.
   */
  async forUser(userId: string): Promise<Wrapped> {
    const key = `wrapped:${WRAPPED_YEAR}:character:${CHARACTER_VERSION}:${userId}`;
    let running = this.inflight.get(key);
    if (!running) {
      running = this.character(userId, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, running);
    }
    const character = await running;
    return {
      year: WRAPPED_YEAR,
      character: character && {
        name: character.name,
        description: character.description,
        image: await this.picture(character),
      },
    };
  }

  /** The kept character, or a new one; a character kept without a picture gets another try at one. */
  private async character(userId: string, key: string): Promise<KeptCharacter | null> {
    let kept = await this.read(key);
    if (!kept) {
      const window: WrappedWindow = {
        from: new Date(Date.UTC(WRAPPED_YEAR, 0, 1)),
        to: new Date(Date.UTC(WRAPPED_YEAR + 1, 0, 1)),
      };
      const made = await this.readCharacter(await this.db.intentTexts(userId, window, MAX_INTENTS));
      // A failure is not kept, so the next visit tries again.
      if (!made) return null;
      kept = { ...made, image: null };
      await this.keep(key, kept);
    }
    if (!kept.image) {
      const drawn = await this.draw(kept.imagePrompt);
      if (drawn) {
        const extension = drawn.contentType.split('/')[1] || 'png';
        try {
          const imageKey = await this.images.uploadBuffer(drawn.buffer, `wrapped/${WRAPPED_YEAR}/${userId}/${crypto.randomUUID()}.${extension}`, drawn.contentType);
          kept = { ...kept, image: { key: imageKey, contentType: drawn.contentType } };
          await this.keep(key, kept);
        } catch (error) {
          logger.warn('Storing a Wrapped picture failed', { error: String(error) });
        }
      }
    }
    return kept;
  }

  private async picture(character: KeptCharacter): Promise<string | null> {
    if (!character.image) return null;
    try {
      const buffer = await this.images.downloadFile(character.image.key);
      return `data:${character.image.contentType};base64,${buffer.toString('base64')}`;
    } catch (error) {
      logger.warn('Reading a Wrapped picture failed', { error: String(error) });
      return null;
    }
  }

  private async read(key: string): Promise<KeptCharacter | null> {
    if (!isRedisConfigured()) return this.local.get(key) ?? null;
    return cacheAdapter.get<KeptCharacter>(key);
  }

  private async keep(key: string, character: KeptCharacter): Promise<void> {
    if (!isRedisConfigured()) {
      this.local.set(key, character);
      return;
    }
    try {
      await cacheAdapter.set(key, character, { ttl: CHARACTER_TTL_SECONDS });
    } catch (error) {
      logger.warn('Keeping a Wrapped character failed', { error: String(error) });
    }
  }
}
