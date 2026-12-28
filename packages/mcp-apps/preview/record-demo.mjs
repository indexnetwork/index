/**
 * Films the preview's demo scene (?scene=demo) for index.network/chatgpt:
 * CDP screencast frames with timestamps, then a concat list for ffmpeg.
 *
 *   bun run preview            # in another shell
 *   node preview/record-demo.mjs /tmp/demo
 *   ffmpeg -f concat -safe 0 -i /tmp/demo/list.txt -vf "fps=30,scale=1920:-2:flags=lanczos,format=yuv420p" \
 *     -c:v libx264 -crf 21 -preset slow -movflags +faststart -an apps/web/public/site/chatgpt-demo-2.mp4
 *
 * Needs playwright-core (repo node_modules) and Chrome at CHROME or the macOS default.
 */
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const require = createRequire(new URL('../../../package.json', import.meta.url));
const { chromium } = require('playwright-core');

const OUT = process.argv[2] ?? '/tmp/index-chatgpt-demo';
const W = 1440, H = 900, DPR = 2;
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/frames`, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--window-size=1440,900', '--force-device-scale-factor=2'] });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DPR });
// Every frame: one fixed greeting line, and the app's slow polls (20s reload, 10s chat) quickened.
await context.addInitScript(() => {
  Math.random = () => 0.5;
  const real = window.setInterval.bind(window);
  window.setInterval = (fn, ms, ...rest) => real(fn, ms >= 10000 ? 900 : ms, ...rest);
});
const page = await context.newPage();
await page.goto('http://localhost:4319/?scene=demo&shot');
const app = page.frameLocator('#thread .widget iframe');
await page.locator('.demo-hello').waitFor();
await page.waitForTimeout(800);

// A cursor drawn in the page (headless screencasts have none).
await page.addStyleTag({ content: `
  #cur { position: fixed; z-index: 9999; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none;
    transform: translate(${W * 0.62}px, ${H * 0.8}px); transition: transform .75s cubic-bezier(.45,.05,.25,1); }
  #cur svg { filter: drop-shadow(0 1px 2px rgba(0,0,0,.35)); transition: transform .12s; }
  #cur.down svg { transform: scale(.82); }` });
await page.evaluate(() => {
  const c = document.createElement('div');
  c.id = 'cur';
  c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 8.2-6.3 1.3 3.7 7-2.6 1.3-3.6-7L3 17.5z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  document.body.append(c);
});
const moveTo = async (x, y) => { await page.evaluate(([x, y]) => { document.getElementById('cur').style.transform = `translate(${x - 3}px, ${y - 2}px)`; }, [x, y]); await page.waitForTimeout(850); };
const press = async () => { await page.evaluate(() => document.getElementById('cur').classList.add('down')); await page.waitForTimeout(130); await page.evaluate(() => document.getElementById('cur').classList.remove('down')); };
async function clickOn(locator, dx = 0.5, dy = 0.5) {
  const b = await locator.boundingBox();
  const x = b.x + b.width * dx, y = b.y + b.height * dy;
  await moveTo(x, y);
  await press();
  await page.mouse.click(x, y);
}

// Start filming.
const cdp = await context.newCDPSession(page);
const frames = [];
let n = 0;
cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
  const file = `${OUT}/frames/${String(n++).padStart(5, '0')}.jpg`;
  writeFileSync(file, Buffer.from(data, 'base64'));
  frames.push({ file, t: metadata.timestamp });
  void cdp.send('Page.screencastFrameAck', { sessionId });
});
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W * DPR, maxHeight: H * DPR, everyNthFrame: 1 });
await page.waitForTimeout(1600);

// 1. Say what you're working on, in ChatGPT's composer.
const composer = page.locator('.composer');
await clickOn(composer, 0.3, 0.5);
const ask = 'Find me a technical cofounder for my climate data startup, someone who has built data pipelines for grid companies';
for (let i = 1; i <= ask.length; i += 2) {
  await page.evaluate((t) => window.indexDemo.type(t), ask.slice(0, i));
  await page.waitForTimeout(38);
}
await page.evaluate((t) => window.indexDemo.type(t), ask);
await page.waitForTimeout(700);
await clickOn(page.locator('.composer .send'));
await page.evaluate(() => window.indexDemo.send());
// 2. ChatGPT makes the intent; Index opens beside the chat on it.
await app.locator('.ix-empty', { hasText: 'nothing for this intent yet' }).waitFor();
await moveTo(W * 0.4, H * 0.62);
await page.waitForTimeout(2600);
await page.evaluate(() => window.indexDemo.stage(1));
await app.getByText('your agent is talking with 2 people').waitFor();
await page.waitForTimeout(2600);
// 3. Lena's agent and yours agree.
await page.evaluate(() => window.indexDemo.stage(2));
await app.getByText('agents agreed. your call', { exact: false }).waitFor();
await page.waitForTimeout(1800);
await clickOn(app.locator('.ix-card, [class*="card"]').filter({ hasText: 'Lena Ortiz' }).first(), 0.3, 0.3);
await page.waitForTimeout(2400);
// 4. Accept; the chat opens.
const pane = app.locator('.ix-pane');
await clickOn(pane.getByRole('button', { name: 'accept' }).first());
await app.locator('.ix-chat-box textarea').waitFor();
await page.waitForTimeout(1200);
const box = app.locator('.ix-chat-box textarea');
await clickOn(box, 0.3, 0.5);
await box.pressSequentially('Hi Lena! Our agents think you could own the data platform. Free for a call Thursday?', { delay: 30 });
await page.waitForTimeout(500);
await box.press('Enter');
await app.getByText('Thursday works', { exact: false }).waitFor({ timeout: 8000 });
await page.waitForTimeout(3200);

await cdp.send('Page.stopScreencast');
await page.screenshot({ path: `${OUT}/last.png` });
await browser.close();

// Frames → constant 30fps video, each frame held until the next one.
const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.t ?? f.t + 0.5) - f.t).toFixed(4)}`).join('\n') + `\nfile '${frames.at(-1).file}'\n`;
writeFileSync(`${OUT}/list.txt`, list);
console.log(frames.length, 'frames,', (frames.at(-1).t - frames[0].t).toFixed(1), 's');
