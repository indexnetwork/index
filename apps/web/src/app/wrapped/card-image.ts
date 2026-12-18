import type { WrappedCharacter } from "@/services/wrapped";

/**
 * The whole card as a picture, for sharing: the window on the blue desktop
 * with the character, its name and its line. Drawn by hand on a canvas so it
 * needs no screenshot library and looks the same on every device.
 */

const SANS = '"IBM Plex Sans", "Helvetica Neue", -apple-system, system-ui, sans-serif';
const MONO = '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace';
const BULBS = ["#ff8a00", "#E8C84A", "#C9518B", "#2E8B7A"];

/** Layout is worked out at this width, then drawn larger so it stays sharp. */
const WIDTH = 520;
const SCALE = 2.5;
const MARGIN = 40;
const WINDOW = WIDTH - MARGIN * 2;
const PAD = 24;
const INNER = WINDOW - PAD * 2;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The character picture did not load"));
    image.src = src;
  });
}

/** Break text into lines no wider than `max`, measured with the context's current font. */
function wrap(ctx: CanvasRenderingContext2D, text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > max) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** The old desktop blue with its fine white dots. */
function desktop(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.fillStyle = "#0055aa";
  ctx.fillRect(0, 0, width, height);
  const tile = document.createElement("canvas");
  tile.width = 4;
  tile.height = 4;
  const dots = tile.getContext("2d");
  if (!dots) return;
  dots.fillStyle = "rgba(255, 255, 255, 0.22)";
  dots.fillRect(1, 1, 1.4, 1.4);
  const pattern = ctx.createPattern(tile, "repeat");
  if (!pattern) return;
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, width, height);
}

/**
 * Draw the card.
 *
 * @param character - The person's character; its picture is used when there is one.
 * @param year - The year in the title bar.
 * @returns A PNG of the whole card.
 */
export async function renderCard(character: WrappedCharacter, year: number): Promise<Blob> {
  const nameFont = `700 36px ${SANS}`;
  const bodyFont = `400 17px ${SANS}`;
  const monoFont = `500 12px ${MONO}`;
  // Canvas text falls back silently when a face has not loaded yet.
  await Promise.all([nameFont, bodyFont, monoFont].map((font) => document.fonts.load(font).catch(() => undefined)));
  const picture = character.image ? await loadImage(character.image).catch(() => null) : null;

  const probe = document.createElement("canvas").getContext("2d");
  if (!probe) throw new Error("This browser cannot draw the card");
  probe.font = nameFont;
  const nameLines = wrap(probe, character.name, INNER);
  probe.font = bodyFont;
  const bodyLines = wrap(probe, character.description, INNER);

  const TITLE = 24;
  const LIGHTS = 20;
  const LABEL = 16;
  const PORTRAIT = picture ? INNER : 0;
  const NAME_LINE = 40;
  const BODY_LINE = 25;
  const FOOT = 40;
  const top = MARGIN + TITLE + LIGHTS + PAD;
  const portraitY = top + LABEL + 12;
  const nameY = portraitY + PORTRAIT + (picture ? 22 : 4);
  const bodyY = nameY + nameLines.length * NAME_LINE + 10;
  const footY = bodyY + bodyLines.length * BODY_LINE + PAD;
  const windowHeight = footY + FOOT - MARGIN;
  const height = windowHeight + MARGIN * 2;

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(WIDTH * SCALE);
  canvas.height = Math.round(height * SCALE);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot draw the card");
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = "alphabetic";

  desktop(ctx, WIDTH, height);

  // The window: hard shadow, white sheet, black frame.
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.fillRect(MARGIN + 4, MARGIN + 4, WINDOW, windowHeight);
  ctx.fillStyle = "#fff";
  ctx.fillRect(MARGIN, MARGIN, WINDOW, windowHeight);
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 2;
  ctx.strokeRect(MARGIN, MARGIN, WINDOW, windowHeight);

  // Title bar: close box, stripes, title.
  ctx.fillStyle = "#000";
  for (let y = MARGIN + 4; y < MARGIN + TITLE - 2; y += 6) ctx.fillRect(MARGIN + TITLE, y, WINDOW - TITLE, 2);
  ctx.fillRect(MARGIN, MARGIN + TITLE - 1, WINDOW, 2);
  ctx.fillRect(MARGIN + TITLE - 1, MARGIN, 2, TITLE);
  ctx.strokeRect(MARGIN + 5, MARGIN + 5, TITLE - 10, TITLE - 10);
  ctx.fillRect(MARGIN + 9, MARGIN + 9, TITLE - 18, TITLE - 18);
  ctx.font = monoFont;
  const title = `index wrapped ${year}`;
  const titleWidth = ctx.measureText(title).width;
  ctx.fillStyle = "#fff";
  ctx.fillRect(MARGIN + TITLE + 4, MARGIN + 1, titleWidth + 20, TITLE - 2);
  ctx.fillStyle = "#000";
  ctx.fillText(title, MARGIN + TITLE + 12, MARGIN + 16);

  // Holiday lights.
  const lightsY = MARGIN + TITLE;
  ctx.fillStyle = "#e3e3e0";
  ctx.fillRect(MARGIN + 1, lightsY + LIGHTS, WINDOW - 2, 1);
  const count = 14;
  for (let i = 0; i < count; i += 1) {
    const x = MARGIN + 10 + ((WINDOW - 20) / count) * (i + 0.5) - 4;
    const y = lightsY + (i % 2 === 0 ? 6 : 4);
    ctx.fillStyle = "#000";
    ctx.fillRect(x + 3, y - 3, 2, 3);
    ctx.fillStyle = BULBS[i % BULBS.length];
    ctx.fillRect(x, y, 8, 11);
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, 7, 10);
  }

  // Label.
  ctx.font = monoFont;
  ctx.fillStyle = "#777";
  ctx.fillText("Your character this year", MARGIN + PAD, top + 12);

  // Portrait.
  if (picture) {
    const x = MARGIN + PAD;
    ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
    ctx.fillRect(x + 4, portraitY + 4, PORTRAIT, PORTRAIT);
    ctx.fillStyle = "#f3f3f1";
    ctx.fillRect(x, portraitY, PORTRAIT, PORTRAIT);
    const fit = Math.min(PORTRAIT / picture.naturalWidth, PORTRAIT / picture.naturalHeight);
    const w = picture.naturalWidth * fit;
    const h = picture.naturalHeight * fit;
    ctx.drawImage(picture, x + (PORTRAIT - w) / 2, portraitY + (PORTRAIT - h) / 2, w, h);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#000";
    ctx.strokeRect(x, portraitY, PORTRAIT, PORTRAIT);
  }

  // Name, with its last word marked in orange.
  ctx.font = nameFont;
  const lastLine = nameLines.length - 1;
  nameLines.forEach((line, i) => {
    const baseline = nameY + i * NAME_LINE + 32;
    if (i === lastLine) {
      const words = line.split(" ");
      const last = words.pop() ?? "";
      const before = words.length ? `${words.join(" ")} ` : "";
      const startX = MARGIN + PAD + ctx.measureText(before).width;
      ctx.fillStyle = "#ff8a00";
      ctx.fillRect(startX - 5, baseline - 31, ctx.measureText(last).width + 10, 40);
    }
    ctx.fillStyle = "#141414";
    ctx.fillText(line, MARGIN + PAD, baseline);
  });

  // The line about you.
  ctx.font = bodyFont;
  ctx.fillStyle = "#141414";
  bodyLines.forEach((line, i) => ctx.fillText(line, MARGIN + PAD, bodyY + i * BODY_LINE + 18));

  // Footer: where to get yours.
  ctx.fillStyle = "#000";
  ctx.fillRect(MARGIN, footY, WINDOW, 2);
  ctx.font = monoFont;
  ctx.fillStyle = "#555";
  ctx.fillText("made from your intents", MARGIN + 12, footY + 25);
  const site = "index.network/wrapped";
  ctx.fillStyle = "#000";
  ctx.fillText(site, MARGIN + WINDOW - 12 - ctx.measureText(site).width, footY + 25);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The card could not be saved"))), "image/png");
  });
}

/** What a post about the card says, short enough for X with a link after it. */
export function postText(character: WrappedCharacter): string {
  const lead = `My Index Wrapped character: ${character.name}.`;
  // 280, less the link (always counted as 23), the spaces and the quote marks.
  const room = 280 - 23 - lead.length - 5;
  const line = character.description.length > room ? `${character.description.slice(0, Math.max(0, room - 1)).trimEnd()}…` : character.description;
  return room > 20 ? `${lead} “${line}”` : lead;
}
