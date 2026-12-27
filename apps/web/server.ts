import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import { createApiProxy, isApiPath } from "./api-proxy";
import { buildMetaMap, resolvePageMeta, ORIGIN, type PageMeta } from "./meta.config";
import { createProfilePreview } from "./profile-preview";
import { escapeMarkup } from "./profile-thumbnail";

const DEFAULT_DIST = join(dirname(fileURLToPath(import.meta.url)), "dist");
const HTML_CACHE_CONTROL = "no-store";
const HASHED_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
const STATIC_FILE_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const NOT_FOUND_CACHE_CONTROL = "no-store";
// Reserved root routes from src/routes.tsx; don't delay app navigation with a
// public-profile lookup. Marketing routes are also covered by the meta map.
const APP_ROOT_PATHS = new Set([
  "/about", "/waitlist", "/9db20a5fbe", "/communities", "/blog", "/chat", "/negotiations",
  "/onboarding", "/agents", "/networks", "/settings", "/profile", "/cli-auth", "/device", "/login",
]);
// Apple app-site-association (universal links). Served directly — Apple
// rejects redirects and requires an extensionless JSON response.
const AASA_PATH = "/.well-known/apple-app-site-association";
const AASA_CACHE_CONTROL = "no-store";
const MAC_APP_BUNDLE_ID = "network.index.system6";
const APPLE_TEAM_ID_PLACEHOLDER = "TEAMIDPLACEHOLDER";

function appleAppSiteAssociation(): string {
  const teamId = process.env.APPLE_TEAM_ID || APPLE_TEAM_ID_PLACEHOLDER;
  return JSON.stringify({
    applinks: {
      details: [
        {
          appIDs: [`${teamId}.${MAC_APP_BUNDLE_ID}`],
          // Order matters: the system uses the first component that matches,
          // and `*` matches path separators too. Require at least one character
          // after the second slash so the exclusion leaves `/u/<id>` claimed
          // while keeping real web-only routes like `/u/<id>/chat` in-browser.
          // The app only routes 2-segment paths (apps/mac/api/deeplink.mjs).
          components: [
            { "/": "/o/*" },
            { "/": "/l/*" },
            {
              "/": "/u/*/?*",
              exclude: true,
              comment: "Deeper /u/ paths (e.g. /u/<id>/chat) are web-only; do not open the app.",
            },
            { "/": "/u/*" },
            {
              "/": "/i/new",
              exclude: true,
              comment: "Intent composer is web-only.",
            },
            {
              "/": "/i/*/?*",
              exclude: true,
              comment: "Deeper /i/ paths are web-only; do not open the app.",
            },
            { "/": "/i/*" },
          ],
        },
      ],
    },
  });
}

// ChatGPT desktop opens index.network match and intent links in the Index
// sidebar app without asking when this file names the MCP server behind it
// (the deepLink entrypoint on open_index, services/api/src/lib/mcp/apps).
const OPENAI_DEEP_LINK_PATH = "/.well-known/openai-deep-link-association.json";
const OPENAI_DEEP_LINK_ASSOCIATION = JSON.stringify({
  targets: [
    { mcpUrl: "https://protocol.index.network/mcp" },
    { mcpUrl: "https://protocol.dev.index.network/mcp" },
    // ChatGPT runs Index as a hosted app, so its links verify by app id (prod Index, dev Index App).
    { appId: "asdk_app_6ac83fbcbe088191a4b895b608aa315f" },
    { appId: "asdk_app_6b2f4116c5dc8191bcd175b07fe1753d" },
  ],
});

interface WebHandlerOptions {
  distDir?: string;
  template?: string;
  metaMap?: Record<string, PageMeta>;
  profilePreview?: ReturnType<typeof createProfilePreview>;
  /** Handles /api when set (API_PROXY_URL); otherwise /api is not special. */
  apiProxy?: (req: Request) => Promise<Response>;
}

function replaceMeta(html: string, attr: string, key: string, value: string): string {
  return html.replace(
    new RegExp(`(<meta\\s+${attr}="${key}"\\s+content=")[^"]*(")`, "i"),
    (_match, before, after) => `${before}${escapeMarkup(value)}${after}`,
  );
}

function injectMeta(template: string, meta: PageMeta, pathname: string): string {
  let html = template.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeMarkup(meta.title)}</title>`);
  html = replaceMeta(html, "name", "description", meta.description);
  html = replaceMeta(html, "property", "og:type", meta.type ?? "website");
  html = replaceMeta(html, "property", "og:url", `${ORIGIN}${pathname}`);
  html = replaceMeta(html, "property", "og:title", meta.title);
  html = replaceMeta(html, "property", "og:description", meta.description);
  html = replaceMeta(html, "property", "og:image", meta.image);
  html = replaceMeta(html, "name", "twitter:title", meta.title);
  html = replaceMeta(html, "name", "twitter:description", meta.description);
  html = replaceMeta(html, "name", "twitter:image", meta.image);
  return html;
}

// Static copy for SPA routes, for readers that do not run JavaScript.
const NOSCRIPT_FRAGMENTS: Record<string, string> = {
  "/": "noscript-home.html",
  "/pages/privacy-policy": "noscript-privacy-policy.html",
  "/pages/terms-of-use": "noscript-terms-of-use.html",
};

// Legal text goes inside `#root`, which `createRoot` clears on mount, so text
// extractors that drop `<noscript>` still read it. The root stays `<noscript>`:
// signed-in users must not see marketing copy flash before the app renders.
function injectFragment(html: string, fragment: string, pathname: string): string {
  return html.replace(
    '<div id="root"></div>',
    pathname === "/"
      ? `<div id="root"></div>\n    <noscript>${fragment}</noscript>`
      : `<div id="root">${fragment}</div>`,
  );
}

function stripPreviewSurface(html: string): string {
  return html
    .replace(
      /<meta\s+(?:property|name)="(?:og:[^"]+|twitter:[^"]+)"[^>]*>\s*/gi,
      "",
    )
    .replace(/<meta\s+name="description"[^>]*>\s*/gi, "")
    .replace(/<title>[^<]*<\/title>\s*/i, "<title></title>");
}

// A missing hashed chunk must fail as a 404 rather than resolve to the SPA
// shell, otherwise stale-chunk recovery (lazy-route-recovery.ts) reloads into
// HTML served as JavaScript.
function looksLikeMissingAsset(pathname: string): boolean {
  if (pathname.startsWith("/assets/")) return true;
  return /\.[a-z0-9]+$/i.test(pathname) && !pathname.endsWith(".html");
}

function notFound(req: Request): Response {
  return new Response(req.method === "HEAD" ? null : "Not Found", {
    status: 404,
    headers: {
      "Cache-Control": NOT_FOUND_CACHE_CONTROL,
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

/**
 * Creates the production web request handler.
 *
 * Static files win, then a directory's `index.html` (the prerendered blog),
 * then the SPA entrypoint for any other extensionless path. Missing assets
 * fail as real 404s instead of receiving HTML.
 */
export function createWebHandler(options: WebHandlerOptions = {}): (req: Request) => Promise<Response> {
  const distDir = options.distDir ?? DEFAULT_DIST;
  const template = options.template ?? readFileSync(join(distDir, "index.html"), "utf-8");
  const metaMap = options.metaMap ?? buildMetaMap(distDir);
  const profilePreview = options.profilePreview ?? createProfilePreview();
  const noscript = Object.fromEntries(
    Object.entries(NOSCRIPT_FRAGMENTS).flatMap(([route, file]) => {
      const path = join(distDir, file);
      return existsSync(path) ? [[route, readFileSync(path, "utf-8")]] : [];
    }),
  );

  return async (req: Request): Promise<Response> => {
    const reqUrl = new URL(req.url);
    const pathname = reqUrl.pathname;
    // `//` is a real pathname. The History API reads it as a protocol-relative
    // URL (`https:`), so the app must not boot there.
    const canonicalPath = pathname.replace(/\/{2,}/g, "/") || "/";
    if (canonicalPath !== pathname) {
      reqUrl.pathname = canonicalPath;
      return Response.redirect(reqUrl, 308);
    }

    if (options.apiProxy && isApiPath(pathname)) {
      return options.apiProxy(req);
    }

    // The Get Index page (`/setup`, once `/download`) is gone; old links open sign-in.
    if (["/download", "/download/", "/setup", "/setup/"].includes(pathname)) {
      reqUrl.pathname = "/login";
      return Response.redirect(reqUrl, 301);
    }

    if (pathname === AASA_PATH && (req.method === "GET" || req.method === "HEAD")) {
      return new Response(req.method === "HEAD" ? null : appleAppSiteAssociation(), {
        headers: {
          "Cache-Control": AASA_CACHE_CONTROL,
          "Content-Type": "application/json",
        },
      });
    }

    if (pathname === OPENAI_DEEP_LINK_PATH && (req.method === "GET" || req.method === "HEAD")) {
      return new Response(req.method === "HEAD" ? null : OPENAI_DEEP_LINK_ASSOCIATION, {
        headers: { "Cache-Control": "public, max-age=300", "Content-Type": "application/json" },
      });
    }

    const suppressPreview = reqUrl.searchParams.get("link_preview") === "false";
    const thumbnail = /^\/profile-preview\/([a-zA-Z0-9-]{1,64})\.png$/.exec(pathname);
    if (thumbnail && (req.method === "GET" || req.method === "HEAD")) {
      return profilePreview.image(thumbnail[1], req.method === "HEAD");
    }
    const relativePath = pathname.replace(/^\/+/, "");
    const filePath = join(distDir, relativePath);

    if (pathname !== "/" && existsSync(filePath) && statSync(filePath).isFile()) {
      const file = Bun.file(filePath);
      const cacheControl = pathname.startsWith("/assets/")
        ? HASHED_ASSET_CACHE_CONTROL
        : pathname.endsWith(".html")
          ? HTML_CACHE_CONTROL
          : STATIC_FILE_CACHE_CONTROL;

      return new Response(req.method === "HEAD" ? null : file, {
        headers: {
          "Cache-Control": cacheControl,
          "Content-Type": file.type,
        },
      });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return notFound(req);
    }

    const indexPath = join(filePath, "index.html");
    if (pathname !== "/" && existsSync(indexPath) && statSync(indexPath).isFile()) {
      return new Response(req.method === "HEAD" ? null : Bun.file(indexPath), {
        headers: {
          "Cache-Control": HTML_CACHE_CONTROL,
          "Content-Type": "text/html; charset=utf-8",
        },
      });
    }

    if (looksLikeMissingAsset(pathname)) {
      return notFound(req);
    }

    let meta = resolvePageMeta(metaMap, pathname);
    const profilePath = /^\/(?:u\/)?([a-zA-Z0-9-]{3,64})\/?$/.exec(pathname);
    // Static marketing routes take precedence. Public lookups for other root
    // paths safely return no profile for reserved handles and missing users.
    if (!meta && profilePath && !suppressPreview && !APP_ROOT_PATHS.has(pathname.replace(/\/$/, ""))) {
      meta = await profilePreview.meta(profilePath[1]);
    }
    let html = meta ? injectMeta(template, meta, pathname) : template;
    if (noscript[pathname]) html = injectFragment(html, noscript[pathname], pathname);
    if (suppressPreview) html = stripPreviewSurface(html);

    return new Response(req.method === "HEAD" ? null : html, {
      headers: {
        "Cache-Control": HTML_CACHE_CONTROL,
        "Content-Type": "text/html; charset=utf-8",
      },
    });
  };
}

if (import.meta.main) {
  const port = parseInt(process.env.PORT || "4173", 10);

  if (!process.env.APPLE_TEAM_ID) {
    console.warn(`[web] APPLE_TEAM_ID is not set — serving placeholder team id ${APPLE_TEAM_ID_PLACEHOLDER} in ${AASA_PATH}; set APPLE_TEAM_ID before shipping universal links.`);
  }

  // Off unless set: the internal address of the API, e.g. http://protocol.railway.internal:3001.
  const apiProxyUrl = process.env.API_PROXY_URL?.trim();
  if (apiProxyUrl) console.log(`[web] proxying /api to ${apiProxyUrl}`);

  Bun.serve({
    port,
    hostname: "0.0.0.0",
    // Bun's 10s default would cut /api streams between the API's 15s
    // keepalives; stay above the API's own 60s.
    idleTimeout: 120,
    fetch: createWebHandler({ apiProxy: apiProxyUrl ? createApiProxy(apiProxyUrl) : undefined }),
  });

  console.log(`Listening on :${port}`);
}
