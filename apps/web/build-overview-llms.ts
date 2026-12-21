// Builds the plain-text (llms.txt) version of the dataroom overview from the
// same HTML the page renders, so the two never drift apart. Figures become
// text: each SVG already carries a <title> and <desc>, charts become lists and
// tables become Markdown tables.
//
// The blog posts (content/blog, newest first) and the full Index docs
// (docs.index.network/llms-full.txt) are appended after the overview, so one
// file gives a model the pitch, the writing and the protocol together. They
// are fetched at build time; if the docs site can't be reached, the file links
// to them instead and the build carries on.
//
// Output: public/9db20a5fbe/overview/llms.txt (gitignored, rebuilt on every
// `bun run build`). The page is unlisted, so this file is linked only from the
// page itself, never from a site-wide llms.txt.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { GlobalWindow } from "happy-dom";

import { ORIGIN } from "./meta.config";
import { parseFrontmatter, transformAssetPaths } from "./src/lib/blog";

const SOURCE = join(import.meta.dir, "src/app/dataroom-overview/dataroom-overview-body.html");
const BLOG_DIR = join(import.meta.dir, "content/blog");
const OUTPUT = join(import.meta.dir, "public/9db20a5fbe/overview/llms.txt");
const PAGE_URL = `${ORIGIN}/9db20a5fbe/overview`;
const DOCS_FULL_URL = "https://docs.index.network/llms-full.txt";

type El = Element;

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const absolute = (href: string) => (href.startsWith("/") ? `${ORIGIN}${href}` : href);

/** Inline Markdown for a paragraph-like element. */
function inline(node: Node): string {
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      out += child.textContent ?? "";
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as El;
    const inner = inline(el);
    switch (el.tagName.toLowerCase()) {
      case "strong":
      case "b":
        out += inner.trim() ? `**${inner.trim()}**` : "";
        break;
      case "em":
      case "i":
        out += inner.trim() ? `*${inner.trim()}*` : "";
        break;
      case "code":
        out += `\`${inner}\``;
        break;
      case "a": {
        const href = el.getAttribute("href");
        if (!href || href.startsWith("#")) out += inner;
        else if (href.startsWith("mailto:")) out += inner;
        else out += `[${squash(inner)}](${absolute(href)})`;
        break;
      }
      case "br":
        out += "\n";
        break;
      default:
        out += inner;
    }
  }
  return out;
}

const text = (el: El) => squash(inline(el));

function table(el: El): string {
  const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
    Array.from(tr.querySelectorAll("th, td")).map((cell) => text(cell).replace(/\|/g, "\\|")),
  );
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
  const hasHead = el.querySelector("thead") !== null;
  const head = hasHead ? pad(rows.shift()!) : Array(width).fill("");
  const line = (r: string[]) => `| ${r.join(" | ")} |`;
  return [line(head), line(Array(width).fill("---")), ...rows.map((r) => line(pad(r)))].join("\n");
}

function figure(el: El): string {
  const parts: string[] = [];
  const caption = el.querySelector("figcaption");
  const captionText = caption ? text(caption) : "";

  // Wide and narrow variants of one graphic share a description; use the first.
  const svg = el.querySelector("svg");
  if (svg) {
    const title = squash(svg.querySelector("title")?.textContent ?? "");
    const desc = squash(svg.querySelector("desc")?.textContent ?? "");
    parts.push(`[Figure: ${[title, desc].filter(Boolean).join(". ")}]`);
  }

  const iframe = el.querySelector("iframe");
  if (iframe) {
    parts.push(`[Interactive: ${iframe.getAttribute("title") ?? "embed"}](${absolute(iframe.getAttribute("src") ?? "")})`);
  }

  const img = el.querySelector("img");
  if (img && !svg) {
    parts.push(`![${squash(img.getAttribute("alt") ?? "")}](${absolute(img.getAttribute("src") ?? "")})`);
  }

  const tbl = el.querySelector("table");
  if (tbl) parts.push(table(tbl));

  // Bar charts: one row per bar.
  const rows = Array.from(el.querySelectorAll(".row"));
  if (rows.length > 0) {
    if (captionText) parts.push(captionText);
    parts.push(
      rows
        .map((row) => `- ${squash(row.querySelector("span")?.textContent ?? "")}: ${squash(row.querySelector("b")?.textContent ?? "")}`)
        .join("\n"),
    );
    return parts.join("\n\n");
  }

  // Logo wall: one line per group.
  const wallRows = Array.from(el.querySelectorAll(".wrow"));
  if (wallRows.length > 0) {
    if (captionText) parts.push(captionText);
    parts.push(
      wallRows
        .map((row) => {
          const label = squash(row.querySelector(".wlbl")?.textContent ?? "");
          const names = Array.from(row.querySelectorAll(".wnames span")).map((s) => squash(s.textContent ?? ""));
          return `- ${label}: ${names.join(", ")}`;
        })
        .join("\n"),
    );
    return parts.join("\n\n");
  }

  if (captionText) parts.push(`*${captionText}*`);
  return parts.join("\n\n");
}

function convert(html: string): string {
  const window = new GlobalWindow();
  const doc = window.document;
  doc.body.innerHTML = html;
  const article = doc.querySelector("article")!;

  // Navigation, buttons, and the screenshot lightbox have no reading content.
  article.querySelectorAll(".dro-nav, .dro-side, .dro-lb, input, .eyebrow").forEach((n) => n.remove());

  const blocks: string[] = [];
  const walk = (parent: El) => {
    for (const el of Array.from(parent.children)) {
      const tag = el.tagName.toLowerCase();
      if (tag === "header") {
        walk(el);
      } else if (tag === "h1") {
        blocks.push(`# ${text(el)}`);
      } else if (tag === "h2" || tag === "h3") {
        blocks.push(`${tag === "h2" ? "##" : "###"} ${squash(el.textContent ?? "")}`);
      } else if (tag === "p" && el.classList.contains("dek")) {
        blocks.push(`> ${text(el)}`);
        blocks.push(`Source: ${PAGE_URL}`);
      } else if (tag === "p") {
        blocks.push(text(el));
      } else if (tag === "ul" || tag === "ol") {
        blocks.push(Array.from(el.children).filter((c) => c.tagName === "LI").map((li) => `- ${text(li)}`).join("\n"));
      } else if (tag === "figure") {
        const out = figure(el);
        if (out) blocks.push(out);
      } else if (tag === "footer") {
        const links = Array.from(el.querySelectorAll("a")).map((a) => {
          const href = a.getAttribute("href") ?? "";
          return href.startsWith("mailto:") ? href.slice(7) : `[${text(a)}](${absolute(href)})`;
        });
        blocks.push(`## Contact\n\n${links.join(" · ")}`);
      } else if (tag === "div") {
        walk(el);
      }
    }
  };
  walk(article);
  window.close();

  return `${blocks.filter(Boolean).join("\n\n")}\n`;
}

/** Moves every Markdown heading two levels down (so a page's # becomes ###
 *  under a ## section of this file), leaving code blocks alone. */
function demoteHeadings(md: string): string {
  let inFence = false;
  return md
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      return !inFence && /^#{1,4} /.test(line) ? `##${line}` : line;
    })
    .join("\n");
}

/** Every blog post, newest first, under one heading below the overview. */
function blogAppendix(): string {
  const posts = readdirSync(BLOG_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(BLOG_DIR, d.name, "index.md")))
    .map((d) => {
      const { data, content } = parseFrontmatter(readFileSync(join(BLOG_DIR, d.name, "index.md"), "utf-8"));
      // Asset and site links become absolute, since this file is read on its own.
      const body = transformAssetPaths(content, d.name).replace(/\]\(\//g, `](${ORIGIN}/`);
      return { slug: d.name, title: data.title || d.name, date: data.date || "", authors: data.authors, body };
    })
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const sections = posts.map((post) => {
    const meta = [post.date, post.authors?.replace(/"/g, ""), `${ORIGIN}/blog/${post.slug}`].filter(Boolean).join(" · ");
    return `### ${post.title}\n\n${meta}\n\n${demoteHeadings(post.body.trim())}`;
  });
  return `## Index blog\n\nEvery post from ${ORIGIN}/blog, newest first.\n\n${sections.join("\n\n")}\n`;
}

/** The whole docs site as text, under one heading below the overview. */
async function docsAppendix(): Promise<string> {
  const heading = "## Index docs";
  try {
    const res = await fetch(DOCS_FULL_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const docs = (await res.text()).trim();
    // The docs link to their own pages by path; point those at the docs site.
    const linked = docs.replace(/\]\(\//g, "](https://docs.index.network/");
    return `${heading}\n\nThe full Index documentation follows, from ${DOCS_FULL_URL}.\n\n${demoteHeadings(linked)}\n`;
  } catch (err) {
    console.warn(`Could not fetch ${DOCS_FULL_URL} (${(err as Error).message}); linking to the docs instead.`);
    return `${heading}\n\nThe full Index documentation is at ${DOCS_FULL_URL}.\n`;
  }
}

const output = `${convert(readFileSync(SOURCE, "utf-8"))}\n${blogAppendix()}\n${await docsAppendix()}`;
mkdirSync(dirname(OUTPUT), { recursive: true });
writeFileSync(OUTPUT, output);
console.log(`Built overview llms.txt (${output.length.toLocaleString()} chars) to ${OUTPUT}`);
