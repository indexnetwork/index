// Same-origin pass-through for /api, so the browser app never reads a
// cross-site response. Proxies such as Zscaler can strip the CORS headers those
// reads need, which leaves a signed-in user stuck on the sign-in page.

// Headers that describe one connection, not the message; never forwarded.
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** True for the paths the web server hands to the API. */
export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * Creates a handler that forwards a request to `target` unchanged and returns
 * the API's response unchanged.
 *
 * - Redirects are returned to the browser, never followed here: sign-in sets
 *   its cookies on the redirect response itself.
 * - Bodies stay encoded. Bun's fetch decompresses by default but keeps the
 *   `Content-Encoding` header, which would make the browser decode twice.
 * - `x-forwarded-for` and the rest of the incoming headers pass through, so
 *   the API still records the visitor's IP on sessions and consents.
 * - Every `Set-Cookie` passes through; none carries a Domain, so the browser
 *   stores them on this origin.
 */
export function createApiProxy(target: string, request: typeof fetch = fetch) {
  const base = new URL(target);

  return async (req: Request): Promise<Response> => {
    const incoming = new URL(req.url);
    const upstream = new URL(incoming.pathname + incoming.search, base);

    const headers = new Headers(req.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    headers.delete("host");
    headers.set("x-forwarded-host", incoming.host);
    if (!headers.has("x-forwarded-proto")) headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let response: Response;
    try {
      response = await request(upstream, {
        method: req.method,
        headers,
        body: hasBody ? req.body : undefined,
        redirect: "manual",
        signal: req.signal,
        // Bun-only option; see the note above.
        decompress: false,
      } as RequestInit);
    } catch (error) {
      if (req.signal.aborted) return new Response(null, { status: 499 });
      console.error("[web] /api proxy could not reach the API", { path: incoming.pathname, error: String(error) });
      return new Response("Bad Gateway", {
        status: 502,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    const out = new Headers(response.headers);
    for (const name of HOP_BY_HOP) out.delete(name);

    return new Response(req.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: out,
    });
  };
}
