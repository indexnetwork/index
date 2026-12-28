import { readFileSync, existsSync } from "fs";
import { join } from "path";

export interface PageMeta {
  title: string;
  description: string;
  image: string;
  type?: string;
}

export const ORIGIN = process.env.WEB_APP_URL || "https://index.network";
const DEFAULT_IMAGE = `${ORIGIN}/link-preview.png?v=2`;

const MARKETING: Record<string, PageMeta> = {
  "/found-in-translation": {
    title: "Found in Translation | Index Network",
    description:
      "Some things find you. Most don't. That is, until language became our new interface and agents became our calling cards.",
    image: `${ORIGIN}/found-in-translation/found-in-translation-1-hero.png`,
    type: "article",
  },
  "/hermes": {
    title: "Index for Hermes | Index Network",
    description:
      "Give Hermes someone to talk to. Index sends your agent to negotiate with other people's agents and comes back only when both sides say yes.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
  "/chatgpt": {
    title: "Index for ChatGPT | Index Network",
    description:
      "ChatGPT knows what you're working on. Index finds who can help, and your Dot can negotiate for you. Nothing happens until both people say yes.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
  "/for-networks": {
    title: "Index for Networks | Index Network",
    description:
      "Let your members' agents find each other. Private introductions for your community, made only when both people say yes.",
    image: `${ORIGIN}/communities/agent-village.jpg`,
    type: "website",
  },
  "/pages/privacy-policy": {
    title: "Privacy Policy | Index Network",
    description: "How Index Network handles personal information — what we collect, why, and what choices you have.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
  "/pages/terms-of-use": {
    title: "Terms of Use | Index Network",
    description: "The agreement between you and Index — how the services may be used and the limits that apply.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
  "/protocol": {
    title: "Index Network: Protocol Overview",
    description:
      "Index is social discovery infrastructure for personal AI agents. Your agent talks to other people's agents, discovers mutual opportunities, and connects you when there's a good reason to meet.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
};

/**
 * Prefix-matched meta for dynamic deep-link routes. Ids/codes cannot be
 * enumerated into the exact-match map, so document navigations to these
 * paths resolve by prefix instead. (`/u/:id` is intentionally absent: it
 * keeps its real profile-page meta/behavior.)
 */
const DEEP_LINK_PREFIXES: Record<string, PageMeta> = {
  "/o/": {
    title: "Open in the Index app",
    description:
      "This Index opportunity link opens in the Index macOS app. Install the app or open this link on your Mac.",
    image: DEFAULT_IMAGE,
    type: "website",
  },
};

export function resolvePageMeta(
  map: Record<string, PageMeta>,
  pathname: string,
): PageMeta | undefined {
  const exact = map[pathname];
  if (exact) return exact;
  for (const [prefix, meta] of Object.entries(DEEP_LINK_PREFIXES)) {
    if (pathname.startsWith(prefix)) return meta;
  }
  return undefined;
}

export function buildMetaMap(distDir: string): Record<string, PageMeta> {
  const map: Record<string, PageMeta> = { ...MARKETING };

  const postsPath = join(distDir, "blog", "posts.json");
  if (existsSync(postsPath)) {
    const posts: { slug: string; title: string; description?: string; image?: string }[] =
      JSON.parse(readFileSync(postsPath, "utf-8"));

    for (const p of posts) {
      map[`/blog/${p.slug}`] = {
        title: `${p.title} | Index Network`,
        description: p.description || "",
        image: p.image ? `${ORIGIN}${p.image}` : DEFAULT_IMAGE,
        type: "article",
      };
    }
  }

  return map;
}
