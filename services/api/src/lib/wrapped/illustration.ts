import { log } from '../log';

const logger = log.lib.from('wrapped/illustration');

/** The image model that draws a character; override with WRAPPED_IMAGE_MODEL. */
const DEFAULT_IMAGE_MODEL = 'google/gemini-3.1-flash-image';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
/**
 * Appended to every prompt. Image models cannot make a transparent picture; asked for one,
 * they paint a grey-and-white checkerboard into it. The card is this grey, so the edge disappears.
 */
const BACKGROUND = 'Background: one solid, flat, light grey (#f3f3f1) fill across the whole square canvas, with a little empty margin around the character. Do not draw a checkerboard, a transparency grid, a frame, a shadow box or any pattern behind the character.';

/** The prompt without any request for transparency, and with the one background every picture shares. */
export function withBackground(prompt: string): string {
  const cleaned = prompt
    .replace(/\b(?:on|with|against|over)\s+(?:an?\s+)?(?:fully\s+|completely\s+)?transparent\s+background\b/gi, '')
    .replace(/\btransparent\s+(?:background|backdrop|canvas|png)\b/gi, '')
    .replace(/\s+([,.;])/g, '$1')
    .replace(/,\s*,/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return `${cleaned}\n\n${BACKGROUND}`;
}

/** A picture takes ten to twenty seconds; past this the visit goes on without one. */
const TIMEOUT_MS = 60_000;

export interface Illustration {
  buffer: Buffer;
  contentType: string;
}

interface ImageResponse {
  choices?: Array<{ message?: { images?: Array<{ image_url?: { url?: string } }> } }>;
  error?: { message?: string };
}

/**
 * Draw one character from its illustration prompt.
 *
 * @param prompt - A complete, standalone illustration prompt.
 * @returns The picture, or null when the model fails or returns no image.
 */
export async function drawCharacter(prompt: string): Promise<Illustration | null> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey || !prompt.trim()) return null;
  try {
    const response = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://index.network/wrapped',
        'X-Title': 'Index Wrapped',
      },
      body: JSON.stringify({
        model: process.env.WRAPPED_IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
        modalities: ['image', 'text'],
        messages: [{ role: 'user', content: withBackground(prompt) }],
        // The prompt is derived from a person's intents: no provider may keep or train on it.
        provider: { data_collection: 'deny' },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await response.json() as ImageResponse;
    if (!response.ok) {
      logger.warn('Drawing a Wrapped character was refused', { status: response.status, error: json.error?.message });
      return null;
    }
    const url = json.choices?.[0]?.message?.images?.[0]?.image_url?.url ?? '';
    const match = url.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
    if (!match) {
      logger.warn('Drawing a Wrapped character returned no image');
      return null;
    }
    return { contentType: match[1], buffer: Buffer.from(match[2], 'base64') };
  } catch (error) {
    logger.warn('Drawing a Wrapped character failed', { error: String(error) });
    return null;
  }
}
