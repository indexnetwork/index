/**
 * Serve the ChatGPT-like preview: the host page, the host script (bundled on
 * request), and the real widget pages from dist/. `bun run preview`.
 */
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const port = Number(process.env.PORT ?? 4319);

async function hostScript(): Promise<Response> {
  const built = await Bun.build({ entrypoints: [join(root, 'preview/host.ts')], target: 'browser', format: 'esm' });
  if (!built.success) return new Response(built.logs.join('\n'), { status: 500 });
  return new Response(await built.outputs[0]!.text(), { headers: { 'content-type': 'text/javascript' } });
}

Bun.serve({
  port,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/' || pathname === '/index.html') return new Response(Bun.file(join(root, 'preview/index.html')));
    if (pathname === '/host.js') return hostScript();
    if (pathname === '/icon.svg') return new Response(Bun.file(join(root, '../chatgpt-plugin/assets/icon.svg')));
    const widget = pathname.match(/^\/widgets\/([a-z]+)\.html$/);
    // Stamp what the MCP server stamps, with a stand-in plugin id so cards deep-link.
    if (widget) {
      const html = (await Bun.file(join(root, 'dist', `${widget[1]}.html`)).text()).replace('<body ', '<body data-web="https://index.network" data-plugin="index-preview" ');
      return new Response(html, { headers: { 'content-type': 'text/html' } });
    }
    return new Response('not found', { status: 404 });
  },
});
console.log(`Index × ChatGPT preview on http://localhost:${port}`);
