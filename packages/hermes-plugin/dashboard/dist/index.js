/**
 * Index Network Hermes dashboard.
 *
 * Intent-centric layout: each intent owns its opportunities ("radar"),
 * in a master-detail view. The selected intent
 * is mirrored into the URL hash so browser Back/Forward navigate between
 * intents. Data loads through the plugin backend, which reuses native Hermes
 * tool handlers so connector authority and protocol visibility rules stay
 * centralized.
 */
(function () {
  "use strict";

  // Desktop seam: the generated desktop plugin (desktop/build.mjs) sets this
  // global before evaluating this file, providing a dashboard-SDK-compatible
  // `sdk` ({ React, fetchJSON, components }), an `assets` map (blob URLs
  // fetched over the plugin REST bridge), and an `onComponent` sink instead of
  // window.__HERMES_PLUGINS__.register. When absent we are in the web
  // dashboard host and behave exactly as before.
  const DESKTOP_ENV = window.__INDEX_NETWORK_DESKTOP_ENV__ || null;
  const SDK = DESKTOP_ENV ? DESKTOP_ENV.sdk : window.__HERMES_PLUGIN_SDK__;
  if (!SDK || !SDK.React || (!DESKTOP_ENV && !window.__HERMES_PLUGINS__)) {
    console.warn("[index-network] Hermes dashboard plugin SDK is unavailable.");
    return;
  }

  const React = SDK.React;
  const components = SDK.components || {};
  const Card = components.Card || "section";
  const CardHeader = components.CardHeader || "div";
  const CardTitle = components.CardTitle || "h2";
  const CardContent = components.CardContent || "div";
  const Badge = components.Badge || "span";
  const Button = components.Button || "button";
  const API = "/api/plugins/index-network";

  // Remote web hosts (e.g. hosted Hermes) cannot run a URL opener on the server
  // for the user's browser; open the sign-in tab directly from the click instead.
  function isRemoteBrowserHost() {
    try {
      const proto = window.location.protocol;
      const host = window.location.hostname;
      if (proto !== "http:" && proto !== "https:") return false;
      return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
    } catch (e) {
      return false;
    }
  }

  function startBrowserLogin() {
    const remote = isRemoteBrowserHost();
    let popup = null;
    if (remote) {
      try { popup = window.open("", "_blank"); } catch (e) { popup = null; }
    }
    return fetchPluginJSON(API + "/auth/login/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ openBrowser: !remote }),
    }).then(function (payload) {
      if (!payload || payload.success === false) {
        if (popup && !popup.closed) { try { popup.close(); } catch (e) { /* noop */ } }
        throw new Error((payload && payload.error) || "Could not start sign-in.");
      }
      if (popup && !popup.closed && payload.authUrl) {
        try { popup.opener = null; } catch (e) { /* noop */ }
        popup.location.href = payload.authUrl;
      }
      return payload;
    }, function (err) {
      if (popup && !popup.closed) { try { popup.close(); } catch (e) { /* noop */ } }
      throw err;
    });
  }
  // Resolve sibling static assets (e.g. dist/loading-white.webp) relative to this
  // bundle's own URL so the image loads regardless of the host's plugin mount path.
  const ASSET_BASE = (function () {
    const strip = function (url) { return url ? url.replace(/[^/]*$/, "") : ""; };
    try {
      if (document.currentScript && document.currentScript.src) {
        return strip(document.currentScript.src);
      }
    } catch (e) { /* no-op */ }
    try {
      const nodes = document.querySelectorAll('script[src*="index-network"][src*="index.js"], link[href*="index-network"][href*="style.css"]');
      for (let i = 0; i < nodes.length; i++) {
        const url = nodes[i].src || nodes[i].href;
        if (url) return strip(url);
      }
    } catch (e) { /* no-op */ }
    return "";
  })();
  // The animated art is line work on transparency, so one rendering can only
  // read against one kind of surface: every role ships a dark file and a light
  // file, picked by the host theme (see useColorScheme below). Keys are
  // "<role>-<scheme>"; keep this map in step with desktop/tail.js and the
  // allow-list in dashboard/plugin_api.py, which serve the same files.
  const ASSET_FILES = {
    "pitch-dark": "loading-white.webp",
    "pitch-light": "loading-black.webp",
    "radar-dark": "eye-white.webp",
    "radar-light": "eye-black.webp",
    "loading-dark": "loading2-white.webp",
    "loading-light": "loading2.png",
  };
  // In the desktop host, assets arrive async as blob URLs (DESKTOP_ENV.assets)
  // — resolve lazily and let callers skip the <img> while empty.
  function assetSrc(key) {
    if (DESKTOP_ENV) return (DESKTOP_ENV.assets && DESKTOP_ENV.assets[key]) || "";
    return ASSET_BASE + ASSET_FILES[key];
  }
  // Resolved theme for the current render pass. The root component assigns it
  // before React descends into the children that read it, which keeps the
  // asset choice out of every component's props.
  let SCHEME = "dark";
  function PITCH_IMAGE() { return assetSrc("pitch-" + SCHEME); }
  function RADAR_IMAGE() { return assetSrc("radar-" + SCHEME); }
  function LOADING_IMAGE() { return assetSrc("loading-" + SCHEME); }

  // Theme seam for the animated art. The pitch and radar frames ship as white
  // line work on transparent, so they vanish on a light surface: style.css
  // carries a light and a dark treatment and picks between them off the
  // `data-scheme` attribute this resolves onto the dashboard root. Hosts
  // intent the scheme differently — the desktop app stamps data-hermes-mode
  // and .dark on <html>, the web dashboard only swaps palette variables — so
  // try the explicit intents first and fall back to the measured luminance of
  // the surface we actually paint on.
  let COLOR_SWATCH = null;
  function readColor(color) {
    if (!color) return null;
    const plain = /^rgba?\(([^)]+)\)$/i.exec(String(color).trim());
    if (plain) {
      const nums = plain[1].split(/[,\s/]+/).filter(Boolean).map(parseFloat);
      if (nums.length >= 3) return [nums[0], nums[1], nums[2], nums.length > 3 ? nums[3] : 1];
    }
    // Both hosts build surfaces out of color-mix(), which computed styles
    // report back in syntaxes not worth hand-parsing — let a canvas resolve
    // whatever the browser hands us.
    try {
      if (!COLOR_SWATCH) {
        COLOR_SWATCH = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      }
      if (!COLOR_SWATCH) return null;
      COLOR_SWATCH.clearRect(0, 0, 1, 1);
      COLOR_SWATCH.fillStyle = "rgba(0, 0, 0, 0)";
      COLOR_SWATCH.fillStyle = color;
      COLOR_SWATCH.fillRect(0, 0, 1, 1);
      const px = COLOR_SWATCH.getImageData(0, 0, 1, 1).data;
      return [px[0], px[1], px[2], px[3] / 255];
    } catch (e) {
      return null;
    }
  }

  function backgroundLuminance(color) {
    const rgba = readColor(color);
    if (!rgba || rgba[3] < 0.05) return null; // unpainted — keep walking up
    return (0.2126 * rgba[0] + 0.7152 * rgba[1] + 0.0722 * rgba[2]) / 255;
  }

  // Walk up to the first ancestor that actually paints a background.
  function surfaceScheme(node) {
    let el = node;
    while (el && el.nodeType === 1) {
      const lum = backgroundLuminance(window.getComputedStyle(el).backgroundColor);
      if (lum !== null) return lum < 0.5 ? "dark" : "light";
      el = el.parentElement;
    }
    return null;
  }

  function resolveScheme(node) {
    const root = document.documentElement;
    const mode = root.dataset ? root.dataset.hermesMode : null;
    if (mode === "light" || mode === "dark") return mode;
    const declared = (window.getComputedStyle(root).colorScheme || "").toLowerCase();
    const declaresDark = declared.indexOf("dark") >= 0;
    const declaresLight = declared.indexOf("light") >= 0;
    if (declaresDark !== declaresLight) return declaresDark ? "dark" : "light";
    if (root.classList && root.classList.contains("dark")) return "dark";
    const measured = surfaceScheme(node);
    if (measured) return measured;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  // Re-resolves whenever the host flips its theme (attribute/variable swap on
  // <html>) or the OS scheme changes under a `system` theme setting.
  function useColorScheme(nodeRef) {
    const schemeState = React.useState("dark");
    React.useEffect(function () {
      let alive = true;
      const setScheme = schemeState[1];
      const update = function () {
        if (!alive) return;
        const next = resolveScheme(nodeRef.current);
        setScheme(function (prev) { return prev === next ? prev : next; });
      };
      update();
      let observer = null;
      try {
        observer = new MutationObserver(update);
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style", "data-hermes-mode", "data-theme"],
        });
      } catch (e) { /* no-op */ }
      const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
      if (media && media.addEventListener) media.addEventListener("change", update);
      else if (media && media.addListener) media.addListener(update);
      return function () {
        alive = false;
        if (observer) observer.disconnect();
        if (media && media.removeEventListener) media.removeEventListener("change", update);
        else if (media && media.removeListener) media.removeListener(update);
      };
    }, []);
    return schemeState[0];
  }
  const ACCOUNT_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
  const MESSAGES_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  // Web frontend's index-network wordmark (same paths as apps/mac and the
  // /cli-auth callback page), recolored to currentColor so it follows the theme.
  const INDEX_WORDMARK_SVG = '<svg viewBox="0 0 522 44" fill="currentColor" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="index network">'
    + '<path d="M184.51 21.66C184.51 18.33 187.42 15.73 191.23 15.73C195.04 15.73 197.95 18.33 197.95 21.66C197.95 24.99 195.1 27.54 191.23 27.54C187.36 27.54 184.51 25 184.51 21.66Z"/>'
    + '<path d="M0 0.72998H7.47V42.61H0V0.72998Z"/>'
    + '<path d="M16.6301 0.72998H25.0701L44.3701 27.26H45.4001V0.72998H52.9301V42.61H44.4301L25.1901 16.08H24.1001V42.61H16.6301V0.72998Z"/>'
    + '<path d="M99.91 21.67C99.91 33.63 90.74 42.61 78.54 42.61H62.03V0.72998H78.54C90.74 0.72998 99.91 9.70995 99.91 21.67ZM92.2 21.67C92.2 14.93 86.25 9.88998 78.3 9.88998H69.5V33.44H78.3C86.25 33.44 92.2 28.4 92.2 21.66V21.67Z"/>'
    + '<path d="M137.61 33.45V42.62H107.08V0.73999H137.31V9.91H114.55V17.13H135.31V25.99H114.55V33.46H137.62L137.61 33.45Z"/>'
    + '<path d="M167.53 21.7899L181.49 42.61H172.75L162.43 27.86H160.97L150.71 42.61H141.3L155.56 21.37L141.84 0.72998H150.58L160.66 15.36H162.06L172.14 0.72998H181.55L167.53 21.7899Z"/>'
    + '<path d="M209.87 0.72998H218.31L237.61 27.26H238.64V0.72998H246.17V42.61H237.67L218.43 16.08H217.34V42.61H209.87V0.72998Z"/>'
    + '<path d="M285.8 33.45V42.62H255.27V0.73999H285.5V9.91H262.74V17.13H283.5V25.99H262.74V33.46H285.81L285.8 33.45Z"/>'
    + '<path d="M324.77 9.88998H311.48V42.61H304.01V9.88998H290.72V0.719971H324.77V9.88998Z"/>'
    + '<path d="M328.96 0.72998H336.91L346.14 28.35H347.41L356.09 0.72998H362.71L371.45 28.35H372.79L381.89 0.72998H390.33L376.92 42.61H368.42L360.59 17.24H358.71L350.88 42.61H342.38L328.97 0.72998H328.96Z"/>'
    + '<path d="M391.54 21.67C391.54 9.34998 401.07 0 413.7 0C426.33 0 435.86 9.34998 435.86 21.67C435.86 33.99 426.33 43.34 413.7 43.34C401.07 43.34 391.54 33.99 391.54 21.67ZM428.14 21.67C428.14 14.63 421.89 9.35004 413.69 9.35004C405.49 9.35004 399.24 14.63 399.24 21.67C399.24 28.71 405.49 33.99 413.69 33.99C421.89 33.99 428.14 28.71 428.14 21.67Z"/>'
    + '<path d="M459.46 29.5H450.42V42.61H442.95V0.72998H462.13C470.57 0.72998 477 6.91996 477 15.12C477 21.31 473.36 26.35 467.9 28.47L477.55 42.61H468.45L459.47 29.5H459.46ZM450.42 20.33H461.95C466.44 20.33 469.23 18.27 469.23 15.11C469.23 11.95 466.44 9.88998 461.95 9.88998H450.42V20.33Z"/>'
    + '<path d="M497.83 25.56L491.4 30.96V42.61H483.93V0.72998H491.4V17.67H492.92L509.07 0.72998H521.03L503.31 20.21L521.46 42.61H512.11L497.85 25.55L497.83 25.56Z"/>'
    + '</svg>';
  /* ---------- Social links: one normalizer for everything ----------
     Ported from apps/mac/api/socials.mjs, which carries the reasoning in full
     and is covered by `bun test api/` there. Kept in sync by hand: this bundle
     is hand-authored with no import step, so it cannot share the module.

     Values arrive in every shape a person or a scraper can produce: a full URL,
     a host with a path, a bare handle, an @handle, and — from enrichment — a
     few of those packed into one field separated by commas. The label is no
     steadier: the API's vocabulary is linkedin|twitter|github|telegram|bluesky|custom,
     and 'custom' is also where every website lands, so a LinkedIn URL routinely
     arrives labelled 'custom'.

     The rule that keeps a link working: when the value carries a host, the
     value decides where it goes and is never reassembled. Rebuilding from a
     label the value disagrees with is what turned a linkedin.com/in/… value
     into https://eugene-pavlenko-b31a0430/. The label is consulted only for a
     bare handle, which carries no destination of its own. */

  /** Where a bare handle lives, per platform. */
  const SOCIAL_PREFIX = {
    x: "x.com/",
    twitter: "x.com/",
    linkedin: "linkedin.com/in/",
    github: "github.com/",
    telegram: "t.me/",
    bluesky: "bsky.app/profile/",
  };

  /** Labels that name a bucket rather than a platform, so the value decides. */
  const GENERIC_SOCIAL_LABELS = ["", "custom", "website", "web", "link", "site", "url", "other"];

  /** Hosts we can name. Anything else is a website, which is not a lesser kind. */
  const PLATFORM_HOSTS = [
    [/^(mobile\.)?(x\.com|twitter\.com)$/, "x"],
    [/^([a-z0-9-]+\.)?linkedin\.com$/, "linkedin"],
    [/^github\.com$/, "github"],
    [/^bsky\.app$/, "bluesky"],
    [/^(t\.me|telegram\.me|telegram\.dog)$/, "telegram"],
  ];

  const SOCIAL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

  /** The platforms the editor always offers, in the order it shows them. */
  const EDITABLE_PLATFORMS = ["x", "linkedin", "github", "telegram", "bluesky"];

  /**
   * The first address in a field that may hold several. Enrichment writes
   * discoveries like "tidemid , https://instagram.com/nick/" into one value;
   * used whole it became a single unopenable link. A URL contains none of these
   * separators, so splitting on them cannot damage a well-formed one.
   */
  function firstSocialValue(raw) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return "";
    const parts = text.split(/[\s,;|]+/).filter(Boolean);
    // Trailing sentence punctuation rides along when these are scraped from prose.
    return (parts[0] || "").replace(/[),.;:]+$/, "");
  }

  /** Whether a value names a host of its own, rather than being a bare handle. */
  function looksHosted(value) {
    if (SOCIAL_SCHEME.test(value)) return true;
    const head = value.replace(/^\/\//, "").split("/")[0];
    // A dotted label is a domain; "eugenepx" is not, and treating it as one is
    // exactly how https://eugenepx/ got rendered as a link.
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$/i.test(head);
  }

  /** Split a hosted value into a lowercase bare host and its path. */
  function splitSocialHostPath(value) {
    let text = value.replace(SOCIAL_SCHEME, "").replace(/^\/\//, "");
    text = text.replace(/^www\./i, "");
    const cut = text.search(/[/?#]/);
    const bareHost = (cut === -1 ? text : text.slice(0, cut)).toLowerCase().replace(/\.$/, "");
    const path = (cut === -1 ? "" : text.slice(cut)).replace(/\/+$/, "");
    return { host: bareHost, path: path };
  }

  function platformForHost(host) {
    for (let i = 0; i < PLATFORM_HOSTS.length; i += 1) {
      if (PLATFORM_HOSTS[i][0].test(host)) return PLATFORM_HOSTS[i][1];
    }
    return "";
  }

  /** The platform an entry's own label names, or '' when it names a bucket. */
  function labelPlatform(social) {
    const id = String(social.id || social.label || social.platform || "").toLowerCase().trim();
    if (GENERIC_SOCIAL_LABELS.indexOf(id) >= 0) return "";
    if (id === "twitter" || id === "x") return "x";
    return SOCIAL_PREFIX[id] ? id : "";
  }

  /** The identifying part of a hosted value: no scheme, no host, no /in/. */
  function handleFromPath(platform, host, path) {
    if (platform === "website") return host + path;
    const rest = path.replace(/^\//, "").replace(/^@/, "");
    if (platform === "bluesky") return rest.replace(/^profile\//, "").replace(/^@/, "");
    // LinkedIn keeps people under /in/ and everything else (companies, schools)
    // one segment up, so only /in/ is dropped: what is left still says which.
    return platform === "linkedin" ? rest.replace(/^in\//, "") : rest;
  }

  /**
   * The canonical address for a platform plus an already-bare handle. A handle
   * that kept a slash is a path under the platform's own host rather than a
   * username, so LinkedIn's /in/ is left off for those.
   */
  function platformHref(platform, handle) {
    if (!handle) return "";
    if (platform === "linkedin") {
      return handle.indexOf("/") >= 0 ? "https://linkedin.com/" + handle : "https://linkedin.com/in/" + handle;
    }
    const prefix = SOCIAL_PREFIX[platform];
    return prefix ? "https://" + prefix + handle : "";
  }

  /**
   * Resolve any stored or typed entry to {platform, handle, href}. `href` is ''
   * when there is no openable destination; callers hide those rather than
   * rendering a dead link.
   */
  function parseSocial(social) {
    const entry = social || {};
    const fromLabel = labelPlatform(entry);
    const raw = firstSocialValue(entry.handle == null ? entry.value : entry.handle);
    if (!raw) return { platform: fromLabel || "website", handle: "", href: "" };

    // AT Protocol handles are domains, including custom domains. Explicit URLs
    // still follow host detection; bare domains in this field are handles.
    if (fromLabel === "bluesky" && !SOCIAL_SCHEME.test(raw) && !/[/?#]/.test(raw)) {
      const handle = raw.replace(/^@+/, "");
      return { platform: fromLabel, handle: handle, href: platformHref(fromLabel, handle) };
    }

    if (looksHosted(raw)) {
      const parts = splitSocialHostPath(raw);
      const platform = platformForHost(parts.host) || fromLabel || "website";
      const handle = handleFromPath(platform, parts.host, parts.path);
      // A platform host with nothing after it is the platform's front page, not
      // anybody's profile.
      if (platform !== "website" && !handle) return { platform: platform, handle: "", href: "" };
      // A named platform is rebuilt onto its canonical host, so twitter.com and
      // the mobile host settle to one address; a website keeps the host it came
      // with, because there it is the identity.
      const href = platform === "website"
        ? "https://" + parts.host + parts.path
        : platformHref(platform, handle);
      return { platform: platform, handle: handle, href: href };
    }

    const bare = raw.replace(/^@+/, "");
    const platform = fromLabel || "website";
    return { platform: platform, handle: bare, href: platformHref(platform, bare) };
  }

  /**
   * The label to store an entry under. The API's set is fixed
   * (linkedin|twitter|github|telegram|bluesky|custom), so 'x' is stored as 'twitter'.
   * A label outside the set silently loses the link.
   */
  function socialApiLabelOf(social) {
    const entry = social || {};
    const platform = entry.platform || parseSocial(entry).platform;
    if (platform === "x" || platform === "twitter") return "twitter";
    return SOCIAL_PREFIX[platform] ? platform : "custom";
  }

  /**
   * Bucket a stored social list into the editor's fixed fields plus websites.
   * Every field is always present so it can be cleared and filled again.
   */
  function splitProfileSocials(socials) {
    const handles = {};
    for (let i = 0; i < EDITABLE_PLATFORMS.length; i += 1) handles[EDITABLE_PLATFORMS[i]] = "";
    const websites = [];
    const list = Array.isArray(socials) ? socials : [];
    for (let i = 0; i < list.length; i += 1) {
      const parsed = parseSocial(list[i]);
      if (Object.prototype.hasOwnProperty.call(handles, parsed.platform)) {
        // Duplicates happen (enrichment and the person can both supply one);
        // the first that resolves wins rather than stacking up as extras.
        if (!handles[parsed.platform] && parsed.handle) handles[parsed.platform] = parsed.handle;
      } else if (parsed.href) {
        const shown = parsed.href.replace(SOCIAL_SCHEME, "");
        if (websites.indexOf(shown) < 0) websites.push(shown);
      }
    }
    return { handles: handles, websites: websites };
  }

  /** The editor's fields back into the API's {label, value} rows. */
  function buildProfileSocials(handles, websites) {
    const rows = [];
    function add(platform, typed) {
      const parsed = parseSocial({ id: platform, handle: typed });
      if (!parsed.href) return;
      // 'custom' is the one label the per-user uniqueness index exempts, so more
      // than one website can be stored; a second linkedin would be rejected.
      const label = socialApiLabelOf({ platform: parsed.platform });
      let clash = false;
      for (let i = 0; i < rows.length; i += 1) {
        if (rows[i].value === parsed.href || (label !== "custom" && rows[i].label === label)) {
          clash = true;
          break;
        }
      }
      if (!clash) rows.push({ label: label, value: parsed.href });
    }
    for (let i = 0; i < EDITABLE_PLATFORMS.length; i += 1) {
      add(EDITABLE_PLATFORMS[i], (handles || {})[EDITABLE_PLATFORMS[i]] || "");
    }
    const sites = Array.isArray(websites) ? websites : [];
    for (let i = 0; i < sites.length; i += 1) add("website", sites[i]);
    return rows;
  }

  /** Rows for read-only display: resolved, deduplicated, dead links dropped. */
  function displayProfileSocials(socials) {
    const rows = [];
    const list = Array.isArray(socials) ? socials : [];
    for (let i = 0; i < list.length; i += 1) {
      const parsed = parseSocial(list[i]);
      if (!parsed.href) continue;
      let seen = false;
      for (let j = 0; j < rows.length; j += 1) {
        if (rows[j].href === parsed.href) { seen = true; break; }
      }
      if (seen) continue;
      // The prefix already names the platform, so the handle is shown under it
      // rather than repeating the label: "x.com/pm", not "twitter: https://…".
      const prefix = SOCIAL_PREFIX[parsed.platform] || "";
      rows.push({
        href: parsed.href,
        platform: parsed.platform,
        text: prefix ? prefix + parsed.handle : parsed.handle,
      });
    }
    return rows;
  }

  function fetchPluginJSON(path, options) {
    if (SDK.fetchJSON) {
      return SDK.fetchJSON(path, options);
    }
    return window.fetch(path, options).then(function (response) {
      return response.json();
    });
  }

  /**
   * Read the owner's realtime event stream, one parsed frame at a time.
   *
   * The plugin backend relays the upstream stream with its own API key. We
   * consume that relay with SDK.authedFetch (which injects the Hermes dashboard
   * session auth — the `X-Hermes-Session-Token` header in loopback mode,
   * cookies in gated mode) plus a streaming body reader, rather than a raw
   * EventSource: EventSource cannot set the session header and the host does not
   * accept a ?token= query param on plugin routes, so it would fail to
   * authenticate in the default desktop (loopback) mode. Reconnects with
   * exponential backoff (5s * 2^n, capped at 60s, 10 tries).
   *
   * Connects nothing in the desktop host, whose REST bridge buffers whole
   * responses and so cannot stream; those callers live on their own poll.
   *
   * @returns The cleanup function for the caller's effect.
   */
  function subscribeUserEvents(onFrame) {
    if (DESKTOP_ENV) return function () { /* nothing was opened */ };

    let retryTimer = null;
    let retries = 0;
    let stopped = false;
    let reader = null;

    function scheduleRetry() {
      if (stopped) return;
      retries += 1;
      if (retries > 10) return;
      retryTimer = setTimeout(connect, Math.min(5000 * Math.pow(2, retries - 1), 60000));
    }

    function streamFetch() {
      const url = API + "/conversations/stream";
      const opts = { headers: { Accept: "text/event-stream" } };
      if (SDK.authedFetch) return SDK.authedFetch(url, opts);
      return window.fetch(url, Object.assign({ credentials: "include" }, opts));
    }

    function connect() {
      streamFetch()
        .then(function (response) {
          if (!response || !response.ok || !response.body || !response.body.getReader) {
            throw new Error("stream unavailable");
          }
          retries = 0;
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          function pump() {
            return reader.read().then(function (result) {
              if (stopped) { try { reader.cancel(); } catch (e) { /* noop */ } return; }
              if (result.done) { scheduleRetry(); return; }
              buffer += decoder.decode(result.value, { stream: true });
              let sep;
              while ((sep = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const lines = frame.split("\n");
                for (let i = 0; i < lines.length; i++) {
                  if (lines[i].indexOf("data:") !== 0) continue;
                  let data;
                  try { data = JSON.parse(lines[i].slice(5).trim()); } catch (e) { continue; }
                  if (data) onFrame(data);
                }
              }
              return pump();
            });
          }
          return pump();
        })
        .catch(function () { if (!stopped) scheduleRetry(); });
    }

    connect();
    return function () {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (reader) { try { reader.cancel(); } catch (e) { /* noop */ } }
    };
  }

  function BadgeText(props) {
    const className = "index-dashboard__badge" + (props.className ? " " + props.className : "");
    const badgeProps = { className: className };
    // The host Badge reads `tone` (not `variant`); forward it when given so
    // semantic tags (e.g. a green "Running") match Hermes' own cron badges.
    if (props.tone) badgeProps.tone = props.tone;
    else badgeProps.variant = props.variant || "outline";
    return React.createElement(Badge, badgeProps, props.children);
  }

  // Mirrors Hermes CronPage STATUS_TONE so an intent's "Running" reads like a
  // scheduled cron job (green success tag).
  function statusTone(status) {
    const s = String(status || "").toLowerCase();
    if (["running", "active", "enabled", "scheduled", "accepted", "connected", "live", "matched"].indexOf(s) >= 0) return "success";
    if (["paused", "pending", "negotiating", "stalled"].indexOf(s) >= 0) return "warning";
    if (["error", "failed", "completed", "rejected", "declined"].indexOf(s) >= 0) return "destructive";
    return "outline";
  }

  function formatCount(count) {
    return Number.isFinite(count) ? String(count) : "0";
  }

  function svgIcon(className, children) {
    return React.createElement("svg", {
      xmlns: "http://www.w3.org/2000/svg", width: 24, height: 24, viewBox: "0 0 24 24",
      fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
      className: className || "", "aria-hidden": "true",
    }, children);
  }

  function svgPath(d) {
    return React.createElement("path", { key: d, d: d });
  }

  function ICON_SPARKLES() {
    return svgIcon("h-4 w-4", [
      svgPath("M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"),
      svgPath("M20 3v4"),
      svgPath("M22 5h-4"),
      svgPath("M4 17v2"),
      svgPath("M5 18H3"),
    ]);
  }

  function ICON_PAUSE() {
    return svgIcon("", [
      React.createElement("rect", { key: "a", x: 14, y: 3, width: 5, height: 18, rx: 1 }),
      React.createElement("rect", { key: "b", x: 5, y: 3, width: 5, height: 18, rx: 1 }),
    ]);
  }

  function ICON_PLAY() {
    return svgIcon("", [
      React.createElement("polygon", { key: "a", points: "6 3 20 12 6 21 6 3" }),
    ]);
  }

  function ICON_ARROW_LEFT() {
    return svgIcon("", [
      svgPath("m12 19-7-7 7-7"),
      svgPath("M19 12H5"),
    ]);
  }

  function ICON_ARROW_UP() {
    return svgIcon("", [
      svgPath("M12 19V5"),
      svgPath("m5 12 7-7 7 7"),
    ]);
  }

  // The blinking eye, sized to sit inline next to the "Radar" title.
  function RADAR_EYE() {
    const src = RADAR_IMAGE();
    if (!src) return null;
    return React.createElement("img", { className: "index-dashboard__radar-eye", src: src, alt: "", "aria-hidden": "true", loading: "lazy" });
  }

  function ICON_TRASH() {
    return svgIcon("", [
      svgPath("M10 11v6"),
      svgPath("M14 11v6"),
      svgPath("M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"),
      svgPath("M3 6h18"),
      svgPath("M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"),
    ]);
  }

  function HeaderActionButton(props) {
    return React.createElement("button", {
      type: "button",
      title: props.title,
      "aria-label": props.title,
      className: "font-mono group relative flex cursor-pointer items-center gap-1.5 leading-0 font-bold tracking-[0.2em] px-2 py-2 [&>svg]:size-3.5 border border-current/30 bg-transparent hover:bg-midground/10 shadow-none " + (props.tone || "text-current"),
      onClick: props.onClick,
    }, props.children, props.label ? React.createElement("span", { className: "text-[10px] uppercase" }, props.label) : null);
  }

  // Wraps an element in a hover tooltip (styled CSS bubble, not native title,
  // so it renders reliably regardless of how the host Button forwards props).
  function Tip(key, label, child) {
    return React.createElement("span", { key: key, className: "index-dashboard__tip", "data-tip": label }, child);
  }

  // Desktop renders this header inside the page. The web dashboard uses the
  // header-right slot instead of the host banner.
  function headerIcon(paths) {
    return React.createElement("svg", {
      xmlns: "http://www.w3.org/2000/svg", width: 20, height: 20, viewBox: "0 0 24 24",
      // Follows the button's text color, so the icon holds in light and dark.
      fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
      "aria-hidden": "true",
    }, paths.map(function (d, index) { return React.createElement("path", { key: index, d: d }); }));
  }

  // The header learns whether Index is rejecting this machine's negotiator; the
  // agent composer listens so it stops offering a send that cannot be answered.
  const NEGOTIATOR_AUTH_EVENT = "index-network-negotiator-auth";
  function setNegotiatorSignedOut(value) {
    if (window.__indexNegotiatorSignedOut === value) return;
    window.__indexNegotiatorSignedOut = value;
    window.dispatchEvent(new Event(NEGOTIATOR_AUTH_EVENT));
  }
  function useNegotiatorSignedOut() {
    const state = React.useState(!!window.__indexNegotiatorSignedOut);
    React.useEffect(function () {
      function sync() { state[1](!!window.__indexNegotiatorSignedOut); }
      window.addEventListener(NEGOTIATOR_AUTH_EVENT, sync);
      return function () { window.removeEventListener(NEGOTIATOR_AUTH_EVENT, sync); };
    }, []);
    return state[0];
  }

  function AgentHeader(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const agentsState = useState([]);
    const agents = agentsState[0];
    const setAgents = agentsState[1];
    const localState = useState("stopped");
    const local = localState[0];
    const setLocal = localState[1];
    const openState = useState(false);
    const open = openState[0];
    const setOpen = openState[1];
    const busyState = useState(false);
    const busy = busyState[0];
    const setBusy = busyState[1];
    const errorState = useState("");
    const error = errorState[0];
    const setError = errorState[1];
    const knownState = useState(false);
    const known = knownState[0];
    const setKnown = knownState[1];
    const signInState = useState({ waiting: false, confirming: false, link: null, code: null, error: null });
    const signIn = signInState[0];
    const setSignIn = signInState[1];
    const signInPoll = useRef(null);
    const confirmPoll = useRef(null);
    const dialogRef = useRef(null);
    const returnRef = useRef(null);

    function refresh() {
      fetchPluginJSON(API + "/negotiator").then(function (payload) {
        if (!payload || payload.success === false) return;
        // A live process is not a working one: the gateway reports when Index
        // rejects its session, and the tag has to say so.
        setLocal(payload.needsLogin ? "signed out" : payload.running ? "running" : payload.paused ? "paused" : "stopped");
        setNegotiatorSignedOut(!!payload.needsLogin);
      }).catch(function () { /* the tag keeps the last status */ });
      fetchPluginJSON(API + "/agents").then(function (payload) {
        if (!payload || payload.success === false || !Array.isArray(payload.agents)) return;
        setAgents(payload.agents);
        setKnown(true);
      }).catch(function () { /* the list stays as last loaded */ });
    }

    useEffect(function () {
      refresh();
      const timer = window.setInterval(refresh, 5000);
      return function () {
        window.clearInterval(timer);
        if (signInPoll.current) window.clearInterval(signInPoll.current);
        if (confirmPoll.current) window.clearInterval(confirmPoll.current);
      };
    }, []);

    function stopSignInPoll() {
      if (signInPoll.current) { window.clearInterval(signInPoll.current); signInPoll.current = null; }
    }

    function stopConfirmPoll() {
      if (confirmPoll.current) { window.clearInterval(confirmPoll.current); confirmPoll.current = null; }
    }

    // The login has landed but the gateway still has to test the new session, so
    // keep the button busy and look every second instead of every five.
    function confirmSignIn() {
      stopConfirmPoll();
      const startedAt = Date.now();
      confirmPoll.current = window.setInterval(function () {
        if (Date.now() - startedAt < 20000) { refresh(); return; }
        stopConfirmPoll();
        setSignIn({
          waiting: false, confirming: false, link: null, code: null,
          error: "Signed in, but the negotiator has not confirmed it yet. It checks again every 15 minutes, or restart Hermes.",
        });
      }, 1000);
    }

    function pollSignIn() {
      fetchPluginJSON(API + "/auth/login/status").then(function (payload) {
        const status = payload && payload.status;
        if (status === "success") {
          stopSignInPoll();
          setSignIn({ waiting: false, confirming: true, link: null, code: null, error: null });
          confirmSignIn();
          // The gateway holds its own Index client; have it test the new session now.
          fetchPluginJSON(API + "/negotiator/recheck", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          }).then(refresh).catch(function () { refresh(); });
        } else if (status === "failed") {
          stopSignInPoll();
          setSignIn({ waiting: false, confirming: false, link: null, code: null, error: (payload && payload.error) || "Sign-in failed. Try again." });
        } else if (status === "idle") {
          stopSignInPoll();
          setSignIn({ waiting: false, confirming: false, link: null, code: null, error: null });
        }
      }).catch(function () { /* keep polling; transient host hiccup */ });
    }

    function startSignIn() {
      setSignIn({ waiting: true, confirming: false, link: null, code: null, error: null });
      startBrowserLogin().then(function (payload) {
        setSignIn({
          waiting: true,
          confirming: false,
          link: payload.authUrl || null,
          code: payload.userCode || null,
          error: null,
        });
        stopSignInPoll();
        signInPoll.current = window.setInterval(pollSignIn, 1500);
      }).catch(function (err) {
        setSignIn({ waiting: false, confirming: false, link: null, code: null, error: err && err.message ? err.message : String(err) });
      });
    }

    useEffect(function () {
      if (!open) return undefined;
      returnRef.current = document.activeElement;
      const node = dialogRef.current;
      function focusable() {
        return node ? node.querySelectorAll("button, [href], [tabindex]:not([tabindex='-1'])") : [];
      }
      const first = focusable()[0];
      if (first) first.focus();
      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          setOpen(false);
          return;
        }
        if (event.key !== "Tab") return;
        const items = focusable();
        if (!items.length) return;
        const start = items[0];
        const end = items[items.length - 1];
        if (event.shiftKey && document.activeElement === start) {
          event.preventDefault();
          end.focus();
        } else if (!event.shiftKey && document.activeElement === end) {
          event.preventDefault();
          start.focus();
        }
      }
      document.addEventListener("keydown", onKey);
      return function () {
        document.removeEventListener("keydown", onKey);
        if (returnRef.current && returnRef.current.focus) returnRef.current.focus();
      };
    }, [open]);

    const named = agents.some(function (agent) {
      return String(agent.name || "").toLowerCase() === "hermes";
    });
    const options = named ? agents : agents.concat([{ id: "", name: "Hermes", handleNegotiations: false }]);
    const selected = agents.filter(function (agent) { return agent.handleNegotiations; })[0] || null;
    const rows = [{ id: "hosted", name: "Index Negotiator", meta: "hosted", agent: null }].concat(options.map(function (agent) {
      const here = String(agent.name || "").toLowerCase() === "hermes";
      return {
        id: agent.id || ("new-" + agent.name),
        name: agent.name,
        meta: here ? "this machine" : (agent.description || "registered"),
        agent: agent,
      };
    }));
    function rowStatus(row) {
      const active = row.agent ? !!row.agent.handleNegotiations : !selected;
      if (!active) return "stopped";
      if (row.agent && String(row.agent.name || "").toLowerCase() === "hermes") {
        if (local === "signed out") return "signed out";
        if (local === "running") return "running";
        if (local === "paused") return "paused";
        return "pending";
      }
      return "running";
    }
    const active = rows.filter(function (row) { return rowStatus(row) !== "stopped" || (row.agent ? row.agent.handleNegotiations : !selected); })[0] || rows[0];
    const activeId = selected
      ? ((rows.filter(function (row) { return row.agent && row.agent.id === selected.id; })[0] || rows[0]).id)
      : "hosted";
    const current = rows.filter(function (row) { return row.id === activeId; })[0] || active;
    const shownName = known ? current.name : "Hermes";
    const shownStatus = known ? rowStatus(current) : local;

    function bind(agentId, handle) {
      return fetchPluginJSON(API + "/agents/" + encodeURIComponent(agentId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handleNegotiations: handle }),
      });
    }

    function choose(row) {
      if (busy) return;
      setBusy(true);
      setError("");
      let step;
      if (!row.agent) {
        step = selected ? bind(selected.id, false) : Promise.resolve({ success: true });
      } else if (row.agent.id) {
        step = bind(row.agent.id, true);
      } else {
        step = fetchPluginJSON(API + "/agents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: row.agent.name }),
        }).then(function (payload) {
          const created = (payload && payload.agent) || {};
          if (!payload || payload.success === false || !created.id) {
            throw new Error((payload && payload.error) || (row.name + " could not be registered."));
          }
          return bind(created.id, true);
        });
      }
      const hermes = row.agent && String(row.agent.name || "").toLowerCase() === "hermes";
      step.then(function (payload) {
        if (!payload || payload.success === false) {
          throw new Error((payload && payload.error) || "The negotiator could not be changed.");
        }
        if (!hermes) return null;
        return fetchPluginJSON(API + "/negotiator/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
      }).then(function () {
        setOpen(false);
        refresh();
      }).catch(function (err) {
        setError(err && err.message ? err.message : String(err));
      }).finally(function () { setBusy(false); });
    }

    function tag(status, tall) {
      return React.createElement("span", {
        className: "index-agent-header__tag" + (tall ? " index-agent-header__tag--row" : ""),
        "data-status": status,
      }, React.createElement("span", { className: "index-agent-header__dot" }), status);
    }

    const needsSignIn = shownStatus === "signed out";
    useEffect(function () {
      if (needsSignIn || !signIn.confirming) return;
      stopConfirmPoll();
      setSignIn({ waiting: false, confirming: false, link: null, code: null, error: null });
    }, [needsSignIn, signIn.confirming]);
    const banner = needsSignIn
      ? React.createElement("div", { className: "index-agent-header__banner", role: "alert", key: "signed-out-banner" },
        React.createElement("span", { className: "index-agent-header__banner-copy" },
          React.createElement("strong", null, "Hermes can't negotiate right now."),
          " Your Index session expired, so no turns are being taken. Sign in to resume the talks that are waiting."),
        React.createElement(Button, {
          type: "button",
          className: "index-agent-header__banner-btn",
          disabled: signIn.waiting || signIn.confirming,
          onClick: startSignIn,
        }, signIn.confirming ? "signed in, checking\u2026" : signIn.waiting ? "waiting for approval\u2026" : "Sign in to Index"),
        (signIn.code || signIn.link)
          ? React.createElement("span", { className: "index-agent-header__banner-note" },
            signIn.code ? React.createElement("strong", { className: "index-agent-header__banner-code" }, signIn.code) : null,
            signIn.code && signIn.link ? " — " : null,
            signIn.link
              ? React.createElement("a", { href: signIn.link, target: "_blank", rel: "noopener noreferrer" }, "Open sign-in page")
              : null,
            ".")
          : null,
        signIn.error
          ? React.createElement("span", { className: "index-agent-header__banner-note index-agent-header__banner-note--error" }, signIn.error)
          : null,
      )
      : null;

    const acctOpenState = useState(false);
    const acctOpen = acctOpenState[0];
    const setAcctOpen = acctOpenState[1];
    const acctRef = useRef(null);

    useEffect(function () {
      if (!acctOpen) return undefined;
      function onDown(event) {
        if (acctRef.current && !acctRef.current.contains(event.target)) setAcctOpen(false);
      }
      function onKey(event) {
        if (event.key === "Escape") { event.preventDefault(); setAcctOpen(false); }
      }
      document.addEventListener("mousedown", onDown);
      window.addEventListener("keydown", onKey);
      return function () {
        document.removeEventListener("mousedown", onDown);
        window.removeEventListener("keydown", onKey);
      };
    }, [acctOpen]);

    const currentView = props.view || "home";
    const user = props.currentUser || null;
    function navTab(id, label, badge, soft) {
      const on = currentView === id || (id === "intents" && currentView === "new");
      return React.createElement("button", {
        key: id,
        type: "button",
        role: "tab",
        className: "idx-topnav__tab" + (on ? " idx-topnav__tab--on" : ""),
        "aria-selected": on ? "true" : "false",
        onClick: function () { if (props.onSelectView) props.onSelectView(id); },
      },
        React.createElement("span", null, label),
        badge > 0
          ? React.createElement("span", {
            className: "idx-topnav__badge" + (soft ? " idx-topnav__badge--soft" : ""),
          }, badge > 99 ? "99+" : String(badge))
          : null,
      );
    }

    const header = React.createElement("header", { className: "idx-topnav", key: "header" },
      React.createElement("div", { className: "idx-topnav__tabs", role: "tablist", "aria-label": "Discover views" },
        navTab("home", "home", props.needsYou || 0, false),
        navTab("intents", "intents", props.intentsCount || 0, true),
        navTab("chat", "conversations", props.unreadCount || 0, false),
        navTab("networks", "networks", 0, true),
      ),
      React.createElement("div", { className: "idx-topnav__right" },
        React.createElement("button", {
          type: "button",
          className: "idx-topnav__neg",
          role: "button",
          "aria-haspopup": "dialog",
          "aria-expanded": open ? "true" : "false",
          title: "Choose which agent negotiates for you",
          onClick: function () { setError(""); setOpen(true); refresh(); },
        },
          React.createElement("span", { className: "index-agent-header__dot", "data-status": shownStatus }),
          React.createElement("span", { className: "idx-topnav__neg-name" }, shownName),
          React.createElement("span", { className: "idx-topnav__neg-sep", "aria-hidden": "true" }, "\u00b7"),
          React.createElement("span", { className: "idx-topnav__neg-status", "data-status": shownStatus }, shownStatus),
          React.createElement("svg", {
            width: 9, height: 9, viewBox: "0 0 10 10", fill: "none",
            stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
            "aria-hidden": "true",
          },
            React.createElement("path", { d: "M2 3.5 5 1.2 8 3.5" }),
            React.createElement("path", { d: "M2 6.5 5 8.8 8 6.5" }),
          ),
        ),
        React.createElement("div", { className: "idx-acct", ref: acctRef },
          React.createElement("button", {
            type: "button",
            className: "idx-acct__btn" + (acctOpen || currentView === "profile" || currentView === "settings" ? " idx-acct__btn--on" : ""),
            "aria-haspopup": "menu",
            "aria-expanded": acctOpen ? "true" : "false",
            "aria-label": "Account menu",
            title: (user && user.name) || "Profile & settings",
            onClick: function () { setAcctOpen(function (v) { return !v; }); },
          },
            React.createElement(UserAvatar, {
              id: (user && user.id) || "me",
              name: (user && user.name) || "You",
              avatar: user && user.avatar,
              className: "idx-acct__avatar",
            }),
          ),
          acctOpen
            ? React.createElement("div", { className: "idx-acct__menu", role: "menu" },
              user && (user.name || user.email)
                ? React.createElement("div", { className: "idx-acct__who" },
                  user.name ? React.createElement("div", { className: "idx-acct__name" }, user.name) : null,
                  user.email ? React.createElement("div", { className: "idx-acct__email" }, user.email) : null,
                )
                : null,
              React.createElement("button", {
                type: "button",
                role: "menuitem",
                className: "idx-acct__item" + (currentView === "profile" ? " idx-acct__item--on" : ""),
                onClick: function () { setAcctOpen(false); if (props.onSelectView) props.onSelectView("profile"); },
              }, "profile"),
              React.createElement("button", {
                type: "button",
                role: "menuitem",
                className: "idx-acct__item" + (currentView === "settings" ? " idx-acct__item--on" : ""),
                onClick: function () { setAcctOpen(false); if (props.onSelectView) props.onSelectView("settings"); },
              }, "settings"),
              props.onSignOut
                ? React.createElement("button", {
                  type: "button",
                  role: "menuitem",
                  className: "idx-acct__item idx-acct__item--danger",
                  onClick: function () { setAcctOpen(false); props.onSignOut(); },
                }, "sign out")
                : null,
            )
            : null,
        ),
      ),
      open ? React.createElement("div", {
        className: "index-agent-header__scrim",
        onClick: function () { setOpen(false); },
      }, React.createElement("div", {
        className: "index-agent-header__dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "index-agent-negotiator-title",
        ref: dialogRef,
        onClick: function (event) { event.stopPropagation(); },
      },
        React.createElement("div", { className: "index-agent-header__dialog-head" },
          React.createElement("span", { id: "index-agent-negotiator-title", className: "index-agent-header__dialog-eyebrow" }, "WHICH AGENT SPEAKS FOR YOU"),
          React.createElement("button", {
            type: "button",
            className: "index-agent-header__close",
            "aria-label": "Close",
            onClick: function () { setOpen(false); },
          }, "\u00d7"),
        ),
        error ? React.createElement("div", { className: "index-agent-header__dialog-error" }, error) : null,
        React.createElement("div", { className: "index-agent-header__list" },
          rows.map(function (row) {
            const on = row.id === activeId;
            return React.createElement("button", {
              type: "button",
              key: row.id,
              className: "index-agent-header__row" + (on ? " index-agent-header__row--on" : ""),
              disabled: busy,
              onClick: function () { choose(row); },
            },
              React.createElement("span", { className: "index-agent-header__row-copy" },
                React.createElement("span", { className: "index-agent-header__row-name" }, row.name),
                React.createElement("span", { className: "index-agent-header__row-meta" }, row.meta),
              ),
              React.createElement("span", { className: "index-agent-header__row-side" },
                tag(rowStatus(row), true),
                on ? React.createElement("span", { className: "index-agent-header__check", "aria-hidden": "true" }, "\u2713") : null,
              ),
            );
          }),
        ),
      )) : null,
    );
    return React.createElement(React.Fragment, null, header, banner);
  }

  // Discover lives at `/index-network` (Hermes HashRouter: `#/index-network`).
  // View state is query on that path — never a bare `#intent=` fragment, which
  // misses the plugin route and the host's `*` catch-all sends you to new chat.
  const PAGE_PATH = "/index-network";

  function pageSearchParams() {
    const hash = window.location.hash || "";
    const mark = hash.indexOf("?");
    const params = new URLSearchParams(window.location.search || "");
    if (mark >= 0) {
      new URLSearchParams(hash.slice(mark)).forEach(function (value, key) {
        if (!params.has(key)) params.set(key, value);
      });
    }
    return params;
  }

  // hashchange and popstate retarget an open Discover page. This plugin does
  // not wrap history.pushState or replaceState. Our own navigations dispatch
  // LOCATION_EVENT.
  const LOCATION_EVENT = "index-network-location";
  if (!window.__indexNetworkLocationWatch) {
    window.__indexNetworkLocationWatch = true;
    const emitLocation = function () {
      window.dispatchEvent(new Event(LOCATION_EVENT));
    };
    window.addEventListener("hashchange", emitLocation);
    window.addEventListener("popstate", emitLocation);
  }

  function onLocation(handler) {
    window.addEventListener(LOCATION_EVENT, handler);
    return function () { window.removeEventListener(LOCATION_EVENT, handler); };
  }

  function openIndexQuery(kind) {
    const path = (window.location.pathname || "").split("?")[0];
    const onPage = path === PAGE_PATH || path.indexOf(PAGE_PATH + "/") === 0;
    if (onPage) {
      window.dispatchEvent(new Event(kind === "chat" ? "index-network-open-messages" : "index-network-toggle-profile"));
      return;
    }
    const target = PAGE_PATH + "?" + (kind === "chat" ? "chat" : "profile=1");
    window.history.pushState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  const VALID_VIEWS = { home: true, intents: true, chat: true, networks: true, profile: true, settings: true, new: true };

  function parseView() {
    const params = pageSearchParams();
    const chat = params.get("chat");
    const intentId = params.get("intent") || null;
    const rawView = params.get("view") || "";
    let view = VALID_VIEWS[rawView] ? rawView : "home";
    if (params.has("chat")) view = "chat";
    else if (params.get("profile") === "1") view = "profile";
    else if (intentId && !VALID_VIEWS[rawView]) view = "intents";
    return {
      view: view,
      intentId: intentId,
      messagesTarget: chat || null,
      viewUserId: params.get("user") || null,
    };
  }

  function parseHash() {
    return { intentId: parseView().intentId };
  }

  function viewPath(view) {
    const params = pageSearchParams();
    const v = view.view && VALID_VIEWS[view.view] ? view.view : "home";
    if (v !== "home" && !(v === "intents" && view.intentId)) params.set("view", v);
    else params.delete("view");
    if (view.intentId) params.set("intent", view.intentId);
    else params.delete("intent");
    if (v === "chat" && view.messagesTarget) params.set("chat", view.messagesTarget);
    else params.delete("chat");
    params.delete("profile");
    if (view.viewUserId) params.set("user", view.viewUserId);
    else params.delete("user");
    const q = params.toString();
    return q ? PAGE_PATH + "?" + q : PAGE_PATH;
  }

  function currentPageHref() {
    if (DESKTOP_ENV) return ((window.location.hash || "").replace(/^#/, "")).split("#")[0] || "";
    return window.location.pathname + window.location.search;
  }

  function onPagePath() {
    const path = currentPageHref().split("?")[0];
    return path === PAGE_PATH || path.startsWith(PAGE_PATH + "/");
  }

  function writeView(view, force) {
    const target = viewPath(view);
    if (currentPageHref() === target) return;
    if (!force && !onPagePath()) return;
    if (DESKTOP_ENV && DESKTOP_ENV.navigate) {
      DESKTOP_ENV.navigate(target);
      return;
    }
    if (DESKTOP_ENV) {
      const hash = "#" + target;
      if ((window.location.hash || "") !== hash) window.location.hash = hash;
      return;
    }
    if (window.location.pathname + window.location.search !== target) {
      window.history.replaceState(null, "", target);
    }
  }

  /**
   * What an OS notification asked us to focus, as `?o=`, `?chat=` or `?intent=`
   * on the activate URL. The web host carries it in the query; the desktop host
   * routes on the hash, so it arrives inside that instead. Reading both keeps
   * one activate URL working on both.
   */
  function parseFocusTarget() {
    const hash = window.location.hash || "";
    const mark = hash.indexOf("?");
    const params = new URLSearchParams(window.location.search || "");
    if (mark >= 0) {
      new URLSearchParams(hash.slice(mark)).forEach(function (value, key) {
        if (!params.has(key)) params.set(key, value);
      });
    }
    const opportunityId = params.get("o");
    if (opportunityId) return { kind: "opportunity", id: opportunityId };
    const conversationId = params.get("chat");
    if (conversationId) return { kind: "conversation", id: conversationId };
    const intentId = params.get("intent");
    if (intentId) return { kind: "intent", id: intentId };
    return null;
  }

  function writeHash(intentId) {
    const view = parseView();
    view.intentId = intentId || null;
    writeView(view, true);
  }

  /**
   * The one empty / loading / error block. `tone` is "empty" (default),
   * "loading" or "error"; `action` is one {label, onClick} or a list of them,
   * drawn as buttons inside the block. `message` (or children) is the copy.
   */
  function EmptyState(props) {
    const tone = props.tone === "error" || props.tone === "loading" ? props.tone : "empty";
    const list = Array.isArray(props.action) ? props.action : (props.action ? [props.action] : []);
    const actions = list.filter(function (a) { return a && a.label && typeof a.onClick === "function"; });
    const message = props.message || props.children
      || (tone === "loading" ? "loading…" : tone === "error" ? "couldn't load this." : "nothing to show yet.");
    return React.createElement("div", {
      className: "index-dashboard__empty" + (tone === "empty" ? "" : " index-dashboard__empty--" + tone)
        + (props.className ? " " + props.className : ""),
      role: tone === "error" ? "alert" : (tone === "loading" ? "status" : undefined),
    },
      React.createElement("p", { className: "index-dashboard__empty-text" }, message),
      actions.length
        ? React.createElement("div", { className: "index-dashboard__empty-actions" },
          actions.map(function (a) {
            return React.createElement(Button, {
              key: a.label,
              type: "button",
              outlined: true,
              size: "sm",
              className: "index-dashboard__empty-btn",
              disabled: !!a.disabled,
              onClick: a.onClick,
            }, a.label);
          }))
        : null,
    );
  }

  function Panel(props) {
    const titleText = props.count !== undefined
      ? props.title + " (" + formatCount(props.count) + ")"
      : props.title;
    const header = React.createElement(CardHeader, { className: "index-dashboard__card-header" },
      React.createElement("div", { className: "index-dashboard__card-title-row" },
        React.createElement("div", null,
          React.createElement("h2", { className: "index-dashboard__card-title" },
            props.icon || null,
            titleText,
            props.titleAfter || null,
          ),
          props.description ? React.createElement("p", { className: "index-dashboard__card-description" }, props.description) : null,
        ),
        props.media
          ? React.createElement("img", { className: "index-dashboard__card-title-media", src: props.media, alt: "", "aria-hidden": "true", loading: "lazy" })
          : null,
        props.action || null,
      ),
    );
    return React.createElement(Card, { className: props.primary ? "index-dashboard__card index-dashboard__card--primary" : "index-dashboard__card" },
      header,
      React.createElement(CardContent, { className: "index-dashboard__card-content" }, props.children),
    );
  }

  function StatPill(props) {
    const className = "index-dashboard__stat"
      + (props.onSelect ? " index-dashboard__stat--selectable" : "")
      + (props.active ? " index-dashboard__stat--active" : "");
    const children = [
      React.createElement("strong", { key: "v" }, formatCount(props.value)),
      React.createElement("span", { key: "l" }, props.label),
      props.mark || null,
    ];
    if (props.onSelect) {
      return React.createElement("button", {
        type: "button",
        className: className,
        "aria-pressed": props.active ? "true" : "false",
        onClick: props.onSelect,
      }, children);
    }
    return React.createElement("div", { className: className }, children);
  }

  // Mirrors plugin_api.py _STATUS_BUCKET: raw status -> display bucket.
  // Not a fit (rejected) and missed (expired) share the closed stage.
  const STATUS_BUCKET = {
    pending: "pending",
    negotiating: "negotiating",
    stalled: "negotiating",
    accepted: "accepted",
    rejected: "closed",
    expired: "closed",
  };

  const RADAR_BUCKETS = [
    { key: "pending", label: "Awaiting you" },
    { key: "negotiating", label: "in talks" },
    { key: "accepted", label: "accepted" },
    { key: "closed", label: "Closed" },
  ];

  function bucketForStatus(status, viewerCommitted) {
    if (status === "pending" && viewerCommitted) return "accepted";
    const key = String(status || "");
    return key in STATUS_BUCKET ? STATUS_BUCKET[key] : "pending";
  }

  function statusCountsFromOpportunities(opportunities) {
    const counts = { pending: 0, negotiating: 0, accepted: 0, closed: 0 };
    (opportunities || []).forEach(function (opp) {
      const bucket = bucketForStatus(opp && opp.status, opp && opp.viewerCommitted);
      if (bucket && bucket in counts) counts[bucket] += 1;
    });
    return counts;
  }

  function NegotiationSquare(props) {
    const box = React.useRef(null);
    const heard = React.useRef(props.pulse);
    React.useEffect(function () {
      if (props.pulse === heard.current) return undefined;
      heard.current = props.pulse;
      const el = box.current;
      if (!el) return undefined;
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const struck = performance.now();
      let frame = 0;
      function draw(now) {
        if (!box.current) return;
        const dt = (now - struck) / 1000;
        const E = Math.max(0, (Math.exp(-4.6 * dt / 10) - 0.01) / 0.99);
        const scale = still || dt >= 0.5 ? 1 : 1 + 0.22 * Math.exp(-12 * dt) * Math.cos(16 * dt);
        box.current.style.opacity = String(E);
        box.current.style.transform = "scale(" + scale + ")";
        if (E > 0) frame = requestAnimationFrame(draw);
      }
      draw(struck);
      return function () { cancelAnimationFrame(frame); };
    }, [props.pulse]);
    return React.createElement("span", { ref: box, className: "index-dashboard__nego-square", "aria-hidden": "true" });
  }

  function RadarStrip(props) {
    const counts = props.counts || {};
    const negotiating = counts.negotiating || 0;
    const pulseState = React.useState(0);
    const pulse = pulseState[0];
    const setPulse = pulseState[1];
    const last = React.useRef(negotiating);
    const skip = React.useRef(true);
    React.useEffect(function () {
      if (negotiating === last.current) return undefined;
      last.current = negotiating;
      if (skip.current) {
        skip.current = false;
        return undefined;
      }
      setPulse(function (n) { return n + 1; });
    }, [negotiating]);
    return React.createElement("div", { className: "index-dashboard__radar-strip" },
      RADAR_BUCKETS.map(function (bucket) {
        const active = props.selected === bucket.key;
        return React.createElement(StatPill, {
          key: bucket.key,
          value: counts[bucket.key] || 0,
          label: bucket.label,
          active: active,
          mark: bucket.key === "negotiating" ? React.createElement(NegotiationSquare, { pulse: pulse }) : null,
          // Mac-app parity: picking a stage filters to it, picking it again
          // goes back to the whole radar.
          onSelect: props.onSelect ? function () { props.onSelect(active ? "all" : bucket.key); } : null,
        });
      }),
    );
  }

  const OPP_RESOLVED_LABEL = { accepted: "Connected", rejected: "Not a fit", expired: "Missed" };

  // Faithful re-implementation of boring-avatars' "bauhaus" variant + default
  // palette, so dashboard avatars match the Index web app exactly.
  const BORING_PALETTE = ["#92A1C6", "#146A7C", "#F0AB3D", "#C271B4", "#C20D90"];

  function baHash(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash << 5) - hash + name[i].codePointAt(0);
      hash = hash & hash;
    }
    return Math.abs(hash);
  }

  function baDigit(num, ntn) {
    return Math.floor((num / Math.pow(10, ntn)) % 10);
  }

  function baBool(num, ntn) {
    return !(baDigit(num, ntn) % 2);
  }

  function baUnit(num, range, index) {
    const value = num % range;
    if (index && baDigit(num, index) % 2 === 0) return -value;
    return value;
  }

  function baColor(num) {
    return BORING_PALETTE[num % BORING_PALETTE.length];
  }

  function BoringAvatar(props) {
    const SIZE = 80;
    const ELEMENTS = 4;
    const seed = String(props.seed || "default");
    const num = baHash(seed);
    const props_ = [];
    for (let t = 0; t < ELEMENTS; t++) {
      props_.push({
        color: baColor(num + t),
        translateX: baUnit(num * (t + 1), SIZE / 2 - (t + 17), 1),
        translateY: baUnit(num * (t + 1), SIZE / 2 - (t + 17), 2),
        rotate: baUnit(num * (t + 1), 360),
        isSquare: baBool(num, 2),
      });
    }
    const maskId = "ba-mask-" + num;
    return React.createElement("svg", {
      viewBox: "0 0 " + SIZE + " " + SIZE, fill: "none", role: "img",
      xmlns: "http://www.w3.org/2000/svg", width: "100%", height: "100%",
    },
      React.createElement("mask", { id: maskId, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: SIZE, height: SIZE },
        React.createElement("rect", { width: SIZE, height: SIZE, rx: SIZE * 2, fill: "#FFFFFF" }),
      ),
      React.createElement("g", { mask: "url(#" + maskId + ")" },
        React.createElement("rect", { width: SIZE, height: SIZE, fill: props_[0].color }),
        React.createElement("rect", {
          x: (SIZE - 60) / 2, y: (SIZE - 20) / 2, width: SIZE,
          height: props_[1].isSquare ? SIZE : SIZE / 8, fill: props_[1].color,
          transform: "translate(" + props_[1].translateX + " " + props_[1].translateY + ") rotate(" + props_[1].rotate + " " + SIZE / 2 + " " + SIZE / 2 + ")",
        }),
        React.createElement("circle", {
          cx: SIZE / 2, cy: SIZE / 2, fill: props_[2].color, r: SIZE / 5,
          transform: "translate(" + props_[2].translateX + " " + props_[2].translateY + ")",
        }),
        React.createElement("line", {
          x1: 0, y1: SIZE / 2, x2: SIZE, y2: SIZE / 2, strokeWidth: 2, stroke: props_[3].color,
          transform: "translate(" + props_[3].translateX + " " + props_[3].translateY + ") rotate(" + props_[3].rotate + " " + SIZE / 2 + " " + SIZE / 2 + ")",
        }),
      ),
    );
  }

  /**
   * A network's picture layered over its generated avatar, like UserAvatar: a
   * stored image that fails to load (a key can outlive its file) uncovers the
   * fallback underneath instead of leaving a broken tile.
   */
  function NetworkAvatar(props) {
    const children = [React.createElement(BoringAvatar, { key: "fallback", seed: props.seed || "network" })];
    if (props.imageUrl) {
      children.push(React.createElement("img", {
        key: "img",
        className: "index-dashboard__net-avatar-img",
        src: props.imageUrl,
        alt: "",
        loading: "lazy",
        onError: function (e) { if (e && e.currentTarget) e.currentTarget.style.display = "none"; },
      }));
    }
    return React.createElement("span", {
      className: "index-dashboard__net-avatar" + (props.className ? " " + props.className : ""),
      "aria-hidden": "true",
    }, children);
  }

  function UserAvatar(props) {
    const seed = props.id || props.name || "default";
    const size = props.size;
    const className = "index-dashboard__avatar"
      + (props.className ? " " + props.className : "")
      + (props.ghost ? " index-dashboard__net-member-avatar--ghost" : "");
    const style = size ? { width: size, height: size } : undefined;
    const children = [React.createElement(BoringAvatar, { key: "fallback", seed: seed })];
    if (props.avatar) {
      children.push(React.createElement("img", {
        key: "img",
        className: "index-dashboard__avatar-img",
        src: props.avatar,
        alt: "",
        loading: "lazy",
        onError: function (e) { if (e && e.currentTarget) e.currentTarget.style.display = "none"; },
      }));
    }
    return React.createElement("span", {
      className: className,
      style: style,
      "aria-hidden": props.ariaHidden !== false ? "true" : undefined,
    }, children);
  }

  function OpportunityCard(props) {
    const opportunity = props.opportunity;
    const status = opportunity.status || "";
    const waitingOnThem = status === "pending" && opportunity.viewerCommitted;
    const resolved = waitingOnThem ? "Waiting for them" : OPP_RESOLVED_LABEL[status];
    const acting = !!props.actingId && props.actingId === opportunity.opportunityId;
    const bucket = bucketForStatus(status, opportunity.viewerCommitted);
    const existingChatId = props.peerChats && opportunity.counterpartUserId && props.peerChats[opportunity.counterpartUserId];
    let actionButtons = null;
    if (existingChatId && props.onOpenConversation && bucket === "pending") {
      actionButtons = [
        React.createElement(Button, {
          key: "chat", type: "button", size: "sm", className: "index-dashboard__btn-md",
          onClick: function () { props.onOpenConversation(existingChatId); },
        }, "open chat",
          React.createElement("span", { className: "index-dashboard__opp-negotiating-chev", "aria-hidden": "true" }, "\u203A")),
      ];
    } else if (props.onAccept && bucketForStatus(status, opportunity.viewerCommitted) === "pending") {
      actionButtons = [
        React.createElement(Button, {
          key: "accept", type: "button", size: "sm", className: "index-dashboard__btn-md",
          disabled: acting,
          onClick: function () { props.onAccept(opportunity); },
        }, acting ? "Working…" : "accept"),
        React.createElement(Button, {
          key: "pass", type: "button", ghost: true, size: "sm", className: "index-dashboard__btn-md",
          disabled: acting,
          onClick: function () { if (props.onSkip) props.onSkip(opportunity); },
        }, "pass"),
      ];
    } else if (status === "accepted" || waitingOnThem) {
      if (props.onStartChat && opportunity.counterpartUserId) {
        actionButtons = [
          React.createElement(Button, {
            key: "chat", type: "button", size: "sm", className: "index-dashboard__btn-md",
            disabled: acting,
            onClick: function () { props.onStartChat(opportunity); },
          }, acting ? "Working…" : "send message"),
          props.onOpenNegotiation ? React.createElement("button", {
            key: "negotiation", type: "button", className: "index-dashboard__opp-negotiating",
            onClick: function () { props.onOpenNegotiation(opportunity); },
          },
            React.createElement("span", { className: "index-dashboard__opp-negotiating-dot", "aria-hidden": "true" }),
            "agent log",
            React.createElement("span", { className: "index-dashboard__opp-negotiating-chev", "aria-hidden": "true" }, "\u203A"),
          ) : null,
        ].filter(Boolean);
      } else if (opportunity.chatUrl) {
        actionButtons = [React.createElement("a", {
          key: "open", className: "index-dashboard__opp-openchat",
          href: opportunity.chatUrl, target: "_blank", rel: "noopener noreferrer",
        }, "Open chat ↗")];
      }
    }
    const clickable = !!props.onOpenUser && !!opportunity.counterpartUserId;
    const idProps = clickable
      ? {
        className: "index-dashboard__opp-id index-dashboard__opp-id--clickable",
        role: "button",
        tabIndex: 0,
        title: "View " + (opportunity.name || "profile"),
        onClick: function () { props.onOpenUser(opportunity.counterpartUserId); },
        onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); props.onOpenUser(opportunity.counterpartUserId); } },
      }
      : { className: "index-dashboard__opp-id" };
    return React.createElement("article", { className: "index-dashboard__opp" },
      React.createElement("div", { className: "index-dashboard__opp-head" },
        React.createElement("div", idProps,
          React.createElement(UserAvatar, {
            id: opportunity.counterpartUserId,
            name: opportunity.name,
            avatar: opportunity.avatar,
            size: 44,
          }),
          React.createElement("div", { className: "index-dashboard__opp-meta" },
            React.createElement("strong", { className: "index-dashboard__opp-name" }, opportunity.name || "New match"),
            // Mac-app parity: a radar row is a name and what the pairing is for,
            // nothing else. Only the negotiations rows carry a subtitle.
            opportunity.subtitle
              ? React.createElement("span", { className: "index-dashboard__opp-sub" }, opportunity.subtitle)
              : null,
            opportunity.mainText ? React.createElement("p", { className: "index-dashboard__opp-text" }, opportunity.mainText) : null,
          ),
        ),
        // Mac-app parity: the head's right column shows the action buttons when
        // the card is actionable, otherwise the status label — never both.
        actionButtons
          ? React.createElement("div", { className: "index-dashboard__opp-btns" }, actionButtons)
          // Negotiating and closed rows both open the agent transcript.
          // Closed keeps the status beside the button, not inside it.
          : props.onOpenNegotiation && bucket === "closed"
            ? React.createElement("div", { className: "index-dashboard__opp-btns", style: { flexDirection: "column", alignItems: "flex-end" } },
              React.createElement("span", { className: "index-dashboard__opp-status" }, status === "rejected" ? "not a fit" : "missed"),
              React.createElement("button", {
                type: "button",
                className: "index-dashboard__opp-negotiating",
                onClick: function () { props.onOpenNegotiation(opportunity); },
              },
                "agent log",
                React.createElement("span", { className: "index-dashboard__opp-negotiating-chev", "aria-hidden": "true" }, "\u203A"),
              ),
            )
          : props.onOpenNegotiation && bucket === "negotiating"
            ? React.createElement("div", { className: "index-dashboard__opp-btns", style: { flexDirection: "column", alignItems: "flex-end" } },
              React.createElement("span", { className: "index-dashboard__opp-status" }, "in progress"),
              React.createElement("button", {
                type: "button",
                className: "index-dashboard__opp-negotiating",
                onClick: function () { props.onOpenNegotiation(opportunity); },
              },
                React.createElement("span", { className: "index-dashboard__opp-negotiating-dot", "aria-hidden": "true" }),
                "agent log",
                React.createElement("span", { className: "index-dashboard__opp-negotiating-chev", "aria-hidden": "true" }, "\u203A"),
              ),
            )
            : resolved
              ? React.createElement(BadgeText, { tone: statusTone(status), className: "index-dashboard__opp-status" }, resolved)
              : status ? React.createElement(BadgeText, { tone: statusTone(status), className: "index-dashboard__opp-status" }, String(status).replace(/_/g, " ")) : null,
      ),
    );
  }

  function RadarList(props) {
    const items = Array.isArray(props.items) ? props.items : [];
    if (props.error) {
      return React.createElement(EmptyState, { tone: "error", message: props.error, action: props.onRetry ? { label: "try again", onClick: props.onRetry } : null });
    }
    if (items.length === 0) {
      return React.createElement(EmptyState, { message: props.empty || "no matches yet." });
    }
    return React.createElement("div", { className: "index-dashboard__opps" },
      items.map(function (opportunity, index) {
        return React.createElement(OpportunityCard, {
          key: opportunity.opportunityId || String(index),
          opportunity: opportunity,
          onOpenUser: props.onOpenUser,
          onOpenNegotiation: props.onOpenNegotiation,
          onAccept: props.onAccept,
          onSkip: props.onSkip,
          onStartChat: props.onStartChat,
          peerChats: props.peerChats,
          onOpenConversation: props.onOpenConversation,
          actingId: props.actingId,
          webUrl: props.webUrl,
        });
      }),
    );
  }

  function IntentRow(props) {
    const intent = props.intent;
    // The row carries its own intent instead of a status tag: a dot and a meta
    // line that say whether anything is waiting on this intent.
    const matches = intentMatchCount(intent);
    const className = "index-dashboard__intent-row"
      + (matches ? " index-dashboard__intent-row--matched" : "")
      + (props.selected ? " index-dashboard__intent-row--selected" : "");
    return React.createElement("button", { type: "button", className: className, onClick: function () { props.onSelect(intent.id); } },
      React.createElement("span", { className: "index-dashboard__intent-dot", "aria-hidden": "true" }),
      React.createElement("div", { className: "index-dashboard__intent-main" },
        React.createElement("span", { className: "index-dashboard__intent-title" }, intent.title || "Untitled intent"),
        // What is waiting rides the count tag; the meta line only says paused.
        intent.status === "paused"
          ? React.createElement("div", { className: "index-dashboard__intent-meta" },
            React.createElement("span", null, "paused"),
          )
          : null,
      ),
      matches
        ? React.createElement("span", {
          className: "index-dashboard__intent-count",
          "aria-label": matches === 1 ? "1 waiting on you" : matches + " waiting on you",
        }, String(matches))
        : null,
    );
  }

  // One number per row: unanswered questions plus opportunities awaiting you.
  // The mac shelf shows this same sum.
  function intentMatchCount(intent) {
    if (!intent || intent.lifecycleStatus === "paused" || intent.status === "paused") return 0;
    return Number.isFinite(intent.pendingCount) ? intent.pendingCount : 0;
  }

  const ENVIRONMENTS = ["main", "dev", "local"];

  function bindEnvironmentMenu() {
    const menuState = React.useState(null);
    const menu = menuState[0];
    const setMenu = menuState[1];
    const envState = React.useState("");
    const environment = envState[0];
    const setEnvironment = envState[1];

    React.useEffect(function () {
      if (!menu) return undefined;
      function close() { setMenu(null); }
      window.addEventListener("mousedown", close);
      return function () { window.removeEventListener("mousedown", close); };
    }, [menu]);

    function open(event) {
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY });
      fetchPluginJSON(API + "/environment").then(function (payload) {
        if (payload && payload.environment) setEnvironment(payload.environment);
      }).catch(function () {});
    }

    function choose(name, event) {
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      fetchPluginJSON(API + "/environment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ environment: name }),
      }).then(function (payload) {
        if (!payload || payload.success === false) return;
        return fetchPluginJSON(API + "/auth/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
      }).then(function (payload) {
        if (payload === undefined) return;
        window.dispatchEvent(new Event("index-network-sign-out"));
      }).catch(function () {});
    }

    const node = menu ? React.createElement("div", {
      className: "index-dashboard__env-menu",
      style: { left: menu.x, top: menu.y },
      onMouseDown: function (event) { event.stopPropagation(); },
    }, ENVIRONMENTS.map(function (name) {
      return React.createElement("button", {
        key: name,
        type: "button",
        className: "index-dashboard__env-item" + (name === environment ? " index-dashboard__env-item--on" : ""),
        onMouseDown: function (event) { choose(name, event); },
      }, name);
    })) : null;
    return { open: open, node: node };
  }

  function IntentPitch() {
    const envMenu = bindEnvironmentMenu();
    const pitchImage = PITCH_IMAGE();
    return React.createElement("aside", { className: "index-dashboard__pitch" },
      pitchImage ? React.createElement("div", {
        className: "index-dashboard__pitch-media",
        style: { backgroundImage: "url(" + JSON.stringify(pitchImage) + ")" },
        "aria-hidden": "true",
        onDoubleClick: envMenu.open,
      }) : null,
      envMenu.node,
      React.createElement("div", { className: "index-dashboard__pitch-body" },
        React.createElement("h2", { className: "index-dashboard__pitch-title" },
          "find your others",
        ),
        React.createElement("p", { className: "index-dashboard__pitch-text" },
          "start an intent by talking to your agent. it negotiates it with the other agents and makes an intro when both sides are interested.",
        ),
      ),
    );
  }

  function ICON_GLOBE() {
    return svgIcon("index-dashboard__net-tab-icon", [
      React.createElement("circle", { key: "c", cx: 12, cy: 12, r: 10 }),
      svgPath("M2 12h20"),
      svgPath("M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"),
    ]);
  }

  function ICON_LOCK() {
    return svgIcon("index-dashboard__net-tab-icon", [
      React.createElement("rect", { key: "a", x: 3, y: 11, width: 18, height: 11, rx: 2, ry: 2 }),
      svgPath("M7 11V7a5 5 0 0 1 10 0v4"),
    ]);
  }

  function resolveShareBase(webUrl, apiUrl) {
    if (webUrl) return String(webUrl).replace(/\/+$/, "");
    // Derive from the API the summary reported — never invent production.
    if (apiUrl) {
      try {
        const u = new URL(apiUrl);
        let host = u.hostname;
        if (host === "localhost" || host === "127.0.0.1") {
          return u.protocol + "//" + host + ":3000";
        }
        if (host.indexOf("protocol.") === 0) host = host.slice("protocol.".length);
        return "https://" + host;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function networkShareUrl(network, webUrl, apiUrl) {
    if (!network) return null;
    if (network.role !== "owner") return null;
    const base = resolveShareBase(webUrl, apiUrl);
    if (!base) return null;
    const code = network.invitationLink && network.invitationLink.code;
    if (code) return base + "/l/" + encodeURIComponent(code);
    return null;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        resolve();
      } catch (e) { reject(e); }
    });
  }

  function ICON_COPY() {
    return svgIcon("index-dashboard__net-invite-icon", [
      React.createElement("rect", { key: "a", x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 }),
      svgPath("M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"),
    ]);
  }

  function ICON_CHECK() {
    return svgIcon("index-dashboard__net-invite-icon", [
      React.createElement("polyline", { key: "a", points: "20 6 9 17 4 12" }),
    ]);
  }

  function ICON_REFRESH() {
    return svgIcon("index-dashboard__net-invite-icon", [
      svgPath("M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"),
      svgPath("M21 3v5h-5"),
      svgPath("M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"),
      svgPath("M8 16H3v5"),
    ]);
  }

  // Owner network detail — web overview / settings / access parity (no integrations).
  /** One network, as its own page under networks (Index Web's network page), not a modal. */
  function NetworkDetailPage(props) {
    const network = props.network || {};
    const isOwner = network.role === "owner";
    const showOwnerTabs = isOwner;
    const meId = props.currentUserId || "";
    const tabState = React.useState("overview");
    const tab = tabState[0];
    const setTab = tabState[1];
    const localState = React.useState(network);
    const local = localState[0];
    const setLocal = localState[1];
    React.useEffect(function () { setLocal(network); }, [network]);
    const copiedState = React.useState(false);
    const copied = copiedState[0];
    const setCopied = copiedState[1];
    const busyState = React.useState(false);
    const busy = busyState[0];
    const setBusy = busyState[1];
    const errState = React.useState(null);
    const err = errState[0];
    const setErr = errState[1];
    const intentsState = React.useState([]);
    const intents = intentsState[0];
    const setIntents = intentsState[1];
    const intentsLoadingState = React.useState(false);
    const intentsLoading = intentsLoadingState[0];
    const setIntentsLoading = intentsLoadingState[1];
    const membersState = React.useState([]);
    const members = membersState[0];
    const setMembers = membersState[1];
    const membersLoadingState = React.useState(false);
    const membersLoading = membersLoadingState[0];
    const setMembersLoading = membersLoadingState[1];
    // A failed read is its own state, never an empty list.
    const intentsErrorState = React.useState(false);
    const intentsError = intentsErrorState[0];
    const setIntentsError = intentsErrorState[1];
    const membersErrorState = React.useState(false);
    const membersError = membersErrorState[0];
    const setMembersError = membersErrorState[1];
    // Bumped by "try again" to re-run a read.
    const reloadState = React.useState(0);
    const reloadKey = reloadState[0];
    const setReloadKey = reloadState[1];
    function retryReads() { setReloadKey(function (n) { return n + 1; }); }
    const queryState = React.useState("");
    const query = queryState[0];
    const setQuery = queryState[1];
    const suggestionsState = React.useState([]);
    const suggestions = suggestionsState[0];
    const setSuggestions = suggestionsState[1];
    const showSugState = React.useState(false);
    const showSug = showSugState[0];
    const setShowSug = showSugState[1];
    const pageState = React.useState(1);
    const page = pageState[0];
    const setPage = pageState[1];
    const titleState = React.useState(network.title || "");
    const title = titleState[0];
    const setTitle = titleState[1];
    const promptState = React.useState(network.detail || "");
    const prompt = promptState[0];
    const setPrompt = promptState[1];
    const imageState = React.useState(network.imageUrl || null);
    const imagePreview = imageState[0];
    const setImagePreview = imageState[1];
    const imageDataState = React.useState(null);
    const imageData = imageDataState[0];
    const setImageData = imageDataState[1];
    const removeImageState = React.useState(false);
    const removeImage = removeImageState[0];
    const setRemoveImage = removeImageState[1];
    const deleteTextState = React.useState("");
    const deleteText = deleteTextState[0];
    const setDeleteText = deleteTextState[1];
    const showDeleteState = React.useState(false);
    const showDelete = showDeleteState[0];
    const setShowDelete = showDeleteState[1];
    // Leaving asks once more, on the same button.
    const leaveArmedState = React.useState(false);
    const leaveArmed = leaveArmedState[0];
    const setLeaveArmed = leaveArmedState[1];
    const showRegenerateConfirmState = React.useState(false);
    const showRegenerateConfirm = showRegenerateConfirmState[0];
    const setShowRegenerateConfirm = showRegenerateConfirmState[1];
    const PAGE_SIZE = 10;
    const shareUrl = networkShareUrl(local, props.webUrl, props.apiUrl);
    const count = typeof local.memberCount === "number" ? local.memberCount : members.length || null;
    const isPublic = local.joinPolicy === "anyone";
    const label = "Invitation link";
    const settingsDirty = title !== (local.title || "")
      || prompt !== (local.detail || "")
      || !!imageData
      || removeImage;

    React.useEffect(function () {
      setTitle(network.title || "");
      setPrompt(network.detail || "");
      setImagePreview(network.imageUrl || null);
      setImageData(null);
      setRemoveImage(false);
    }, [network.id, network.title, network.detail, network.imageUrl]);

    React.useEffect(function () {
      if (!local.id) return;
      let cancelled = false;
      setIntentsLoading(true);
      setIntentsError(false);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/overview")
        .then(function (payload) {
          if (cancelled) return;
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Failed to load intents.");
          setIntents(Array.isArray(payload.intents) ? payload.intents : []);
        })
        .catch(function (e) {
          if (cancelled) return;
          console.warn("[index] network intents read failed", e);
          setIntents([]);
          setIntentsError(true);
        })
        .finally(function () { if (!cancelled) setIntentsLoading(false); });
      return function () { cancelled = true; };
    }, [local.id, reloadKey]);

    React.useEffect(function () {
      if (!showOwnerTabs || !local.id || tab !== "access") return;
      let cancelled = false;
      setMembersLoading(true);
      setMembersError(false);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members")
        .then(function (payload) {
          if (cancelled) return;
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Failed to load members.");
          setMembers(Array.isArray(payload.members) ? payload.members : []);
        })
        .catch(function (e) {
          if (cancelled) return;
          console.warn("[index] network members read failed", e);
          setMembers([]);
          setMembersError(true);
        })
        .finally(function () { if (!cancelled) setMembersLoading(false); });
      return function () { cancelled = true; };
    }, [showOwnerTabs, local.id, tab, reloadKey]);

    React.useEffect(function () {
      if (!query.trim()) { setSuggestions([]); return; }
      const handle = setTimeout(function () {
        fetchPluginJSON(API + "/networks/search-users?q=" + encodeURIComponent(query.trim()) + "&networkId=" + encodeURIComponent(local.id || ""))
          .then(function (payload) {
            const users = (payload && Array.isArray(payload.users)) ? payload.users : [];
            const ids = {};
            members.forEach(function (m) { if (m && m.id) ids[m.id] = true; });
            setSuggestions(users.filter(function (u) { return u && u.id && !ids[u.id]; }));
            setShowSug(true);
          })
          .catch(function () { setSuggestions([]); });
      }, 220);
      return function () { clearTimeout(handle); };
    }, [query, local.id, members]);

    function patchLocal(patch) {
      const merged = Object.assign({}, local, patch);
      setLocal(merged);
      if (props.onUpdated) props.onUpdated(merged);
    }

    function onCopy() {
      if (!shareUrl) return;
      copyText(shareUrl).then(function () {
        setCopied(true);
        setTimeout(function () { setCopied(false); }, 2000);
      }).catch(function () { /* leave idle */ });
    }

    function regenerateLink() {
      if (!local.id || busy) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/regenerate-invitation", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not regenerate invitation link.");
          }
          patchLocal({
            invitationLink: payload.invitationLink || local.invitationLink,
          });
          setShowRegenerateConfirm(false);
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function setJoinPolicy(anyone) {
      if (!local.id || busy) return;
      const next = anyone ? "anyone" : "invite_only";
      if (local.joinPolicy === next) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ joinPolicy: next }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not update visibility.");
          }
          patchLocal({
            joinPolicy: payload.joinPolicy || next,
            invitationLink: payload.invitationLink || local.invitationLink,
          });
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function onPickImage(event) {
      const file = event.target && event.target.files && event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function () {
        setImageData(String(reader.result || ""));
        setImagePreview(String(reader.result || ""));
        setRemoveImage(false);
      };
      reader.readAsDataURL(file);
    }

    function saveSettings() {
      if (!local.id || busy || !title.trim()) return;
      setBusy(true);
      setErr(null);
      const finish = function (imageUrl) {
        const body = { title: title.trim(), prompt: prompt.trim() || null };
        if (imageUrl !== undefined) body.imageUrl = imageUrl;
        return fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not save settings.");
          }
          const patch = {
            title: payload.title || title.trim(),
            detail: payload.detail != null ? payload.detail : (prompt.trim() || ""),
          };
          if (payload.imageUrl !== undefined) patch.imageUrl = payload.imageUrl;
          else if (removeImage) patch.imageUrl = null;
          patchLocal(patch);
          setImageData(null);
          setRemoveImage(false);
        });
      };
      const upload = imageData
        ? fetchPluginJSON(API + "/network-images", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dataUrl: imageData }),
        }).then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Image upload failed.");
          }
          return payload.imageUrl;
        })
        : Promise.resolve(removeImage ? null : undefined);
      upload.then(finish)
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function deleteNetwork() {
      if (!local.id || busy || deleteText !== local.title) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id), { method: "DELETE" })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not delete network.");
          }
          if (props.onDeleted) props.onDeleted(local);
          else if (props.onClose) props.onClose();
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); setBusy(false); });
    }

    function leaveNetwork() {
      if (!local.id || busy) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/leave", { method: "POST" })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not leave network.");
          }
          if (props.onLeft) props.onLeft(local);
          else if (props.onClose) props.onClose();
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function addMember(user) {
      if (!local.id || busy || !user || !user.id) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, permissions: ["member"] }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not add member.");
          }
          if (payload.member) setMembers(function (prev) { return prev.concat([payload.member]); });
          setQuery("");
          setSuggestions([]);
          setShowSug(false);
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function inviteEmail(email) {
      if (!local.id || busy) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not invite.");
          }
          return fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members");
        })
        .then(function (payload) {
          setMembers((payload && Array.isArray(payload.members)) ? payload.members : []);
          setQuery("");
          setSuggestions([]);
          setShowSug(false);
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function removeMember(id) {
      if (!local.id || busy) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not remove member.");
          }
          setMembers(function (prev) { return prev.filter(function (m) { return m.id !== id; }); });
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function setMemberRole(id, role) {
      if (!local.id || busy) return;
      setBusy(true);
      setErr(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(local.id) + "/members/" + encodeURIComponent(id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissions: role === "owner" ? ["owner"] : ["member"] }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Could not update role.");
          }
          const updated = payload.member;
          if (updated) {
            setMembers(function (prev) {
              return prev.map(function (m) {
                return m.id === id ? Object.assign({}, m, { permissions: updated.permissions || m.permissions }) : m;
              });
            });
          }
        })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setBusy(false); });
    }

    function memberAvatar(member, size) {
      const sz = size || 28;
      const avatar = member.avatar;
      const looksAbsolute = avatar && /^(https?:|data:)/i.test(String(avatar));
      return React.createElement(UserAvatar, {
        id: member.id,
        name: member.name,
        avatar: looksAbsolute ? avatar : null,
        size: sz,
        ghost: !!member.isGhost,
        className: "index-dashboard__net-member-avatar"
          + (looksAbsolute ? "" : " index-dashboard__net-member-avatar--fallback"),
      });
    }

    const tabs = showOwnerTabs ? [["overview", "intents"], ["settings", "settings"], ["access", "access"]] : [];
    const head = React.createElement("header", { className: "idx-page-head idx-page-head--stack" },
      React.createElement("button", { type: "button", className: "idx-back", onClick: props.onClose }, "\u25c2 networks"),
      React.createElement("div", { className: "idx-page-head__row" },
        React.createElement("h1", { className: "idx-page-title idx-net-title" },
          React.createElement(NetworkMark, { imageUrl: local.imageUrl, title: local.title, id: local.id, size: 40 }),
          React.createElement("span", null, local.title || "Untitled network")),
        !isOwner
          ? React.createElement("div", { className: "idx-actions", style: { marginTop: 0 } },
            leaveArmed
              ? React.createElement("button", { type: "button", className: "idx-btn-sm", disabled: busy, onClick: function () { setLeaveArmed(false); } }, "cancel")
              : null,
            React.createElement("button", {
              type: "button",
              className: "idx-btn-sm" + (leaveArmed ? " idx-btn-sm--danger" : ""),
              disabled: busy,
              onClick: function () { if (leaveArmed) leaveNetwork(); else setLeaveArmed(true); },
            }, leaveArmed ? (busy ? "leaving\u2026" : "yes, leave") : "leave"))
          : null),
      React.createElement("div", { className: "idx-page-sub" },
        [isPublic ? "public" : "private", count !== null ? formatCount(count) + (count === 1 ? " person" : " people") : null, isOwner ? "owner" : "member"].filter(Boolean).join(" \u00b7 ")),
      tabs.length
        ? React.createElement("div", { className: "idx-seg", role: "tablist", "aria-label": "network views" },
          tabs.map(function (t) {
            return React.createElement("button", {
              key: t[0],
              type: "button",
              role: "tab",
              className: "idx-seg__btn" + (tab === t[0] ? " idx-seg__btn--on" : ""),
              "aria-pressed": tab === t[0] ? "true" : "false",
              onClick: function () { setTab(t[0]); },
            }, t[1]);
          }))
        : null,
      err && !showOwnerTabs ? React.createElement("div", { className: "index-dashboard__error" }, err) : null);

    const totalPages = Math.max(1, Math.ceil(members.length / PAGE_SIZE));
    const safePage = Math.min(page, totalPages);
    const pageMembers = members.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
    const noResults = showSug && query.trim() && suggestions.length === 0;

    const accessBody = React.createElement("div", { className: "index-dashboard__net-access-panel" },
      React.createElement("div", null,
          React.createElement("p", { className: "index-dashboard__net-invite-label" }, "Visibility"),
          React.createElement("div", { className: "index-dashboard__net-visibility" },
            React.createElement("button", {
              type: "button",
              disabled: busy,
              className: "index-dashboard__net-visibility-card" + (isPublic ? " index-dashboard__net-visibility-card--on" : ""),
              onClick: function () { setJoinPolicy(true); },
            }, ICON_GLOBE(), React.createElement("span", { className: "index-dashboard__net-access" },
              React.createElement("strong", null, "Public"),
              React.createElement("span", null, "Anyone can join"),
            )),
            React.createElement("button", {
              type: "button",
              disabled: busy,
              className: "index-dashboard__net-visibility-card" + (!isPublic ? " index-dashboard__net-visibility-card--on" : ""),
              onClick: function () { setJoinPolicy(false); },
            }, ICON_LOCK(), React.createElement("span", { className: "index-dashboard__net-access" },
              React.createElement("strong", null, "Private"),
              React.createElement("span", null, "Invite only"),
            )),
          ),
        ),
      (shareUrl
          ? React.createElement("div", { className: "index-dashboard__net-invite" },
            React.createElement("p", { className: "index-dashboard__net-invite-label" }, label),
            React.createElement("div", { className: "index-dashboard__net-invite-row" },
              React.createElement("code", { className: "index-dashboard__net-invite-url" }, shareUrl),
              React.createElement("button", {
                type: "button",
                className: "index-dashboard__net-invite-copy" + (showRegenerateConfirm ? " index-dashboard__net-invite-copy--ok" : ""),
                "aria-label": "Regenerate invitation link",
                title: "Regenerate invitation link",
                disabled: busy,
                onClick: function () { setShowRegenerateConfirm(!showRegenerateConfirm); },
              }, ICON_REFRESH()),
              React.createElement("button", {
                type: "button",
                className: "index-dashboard__net-invite-copy" + (copied ? " index-dashboard__net-invite-copy--ok" : ""),
                "aria-label": copied ? "Copied" : "Copy link",
                title: copied ? "Copied" : "Copy link",
                onClick: onCopy,
              }, copied ? ICON_CHECK() : ICON_COPY()),
            ),
            showRegenerateConfirm
              ? React.createElement("div", { className: "index-dashboard__net-regenerate" },
                React.createElement("p", null, "The current link stops working immediately. Regenerate?"),
                React.createElement("div", { className: "index-dashboard__net-regenerate-actions" },
                  React.createElement("button", {
                    type: "button",
                    disabled: busy,
                    onClick: function () { setShowRegenerateConfirm(false); },
                  }, "Cancel"),
                  React.createElement("button", {
                    type: "button",
                    disabled: busy,
                    onClick: regenerateLink,
                  }, busy ? "Regenerating…" : "Regenerate"),
                ),
              )
              : null,
          )
          : React.createElement(EmptyState, {
            message: "no invitation link yet.",
            action: { label: busy ? "creating\u2026" : "create link", disabled: busy, onClick: regenerateLink },
          })),
      React.createElement("div", { className: "index-dashboard__net-members" },
        React.createElement("p", { className: "index-dashboard__net-invite-label" },
          membersLoading || membersError ? "Members" : "Members (" + String(members.length) + ")"),
        React.createElement("div", { className: "index-dashboard__net-member-search" },
          React.createElement("input", {
            className: "index-dashboard__net-member-input",
            value: query,
            placeholder: "Search by name or add by email…",
            onChange: function (e) { setQuery(e.target.value); setShowSug(true); },
            onFocus: function () { setShowSug(true); },
          }),
          showSug && query.trim() && suggestions.length > 0
            ? React.createElement("div", { className: "index-dashboard__net-member-suggestions" },
              suggestions.map(function (u) {
                return React.createElement("button", {
                  key: u.id,
                  type: "button",
                  className: "index-dashboard__net-member-suggestion",
                  onClick: function () { addMember(u); },
                }, memberAvatar(u, 24), React.createElement("span", null, u.name || u.email || "User"), React.createElement("em", null, "Add"));
              }),
            )
            : null,
          noResults
            ? React.createElement("div", { className: "index-dashboard__net-member-suggestions" },
              query.indexOf("@") >= 0
                ? React.createElement("button", {
                  type: "button",
                  className: "index-dashboard__net-member-suggestion",
                  disabled: busy,
                  onClick: function () { inviteEmail(query.trim()); },
                }, "Invite \"" + query.trim() + "\"")
                : React.createElement("div", { className: "index-dashboard__net-invite-empty" }, "no one found. enter a full email to invite them."),
            )
            : null,
        ),
        membersLoading
          ? React.createElement(EmptyState, { tone: "loading", message: "loading members\u2026" })
          : membersError
          ? React.createElement(EmptyState, { tone: "error", message: "couldn't load members.", action: { label: "try again", onClick: retryReads } })
          // The search field above is the invite action, so the empty block has none.
          : members.length === 0
          ? React.createElement(EmptyState, { message: "no members yet." })
          : React.createElement("div", { className: "index-dashboard__net-member-list" },
            pageMembers.map(function (m) {
              const perms = Array.isArray(m.permissions) ? m.permissions : [];
              const owner = perms.indexOf("owner") >= 0;
              const isSelf = meId && m.id === meId;
              return React.createElement("div", { key: m.id, className: "index-dashboard__net-member-row" },
                React.createElement("button", {
                  type: "button",
                  className: "index-dashboard__net-member-main",
                  onClick: function () { if (props.onOpenUser) props.onOpenUser(m.id); },
                },
                  memberAvatar(m),
                  React.createElement("span", { className: "index-dashboard__net-member-name" },
                    m.name || "Unknown",
                    m.isGhost ? React.createElement("em", { className: "index-dashboard__net-member-ghost" }, "ghost") : null,
                  ),
                ),
                React.createElement("span", {
                  className: "index-dashboard__net-member-role" + (owner ? " index-dashboard__net-member-role--owner" : ""),
                }, owner ? "Owner" : (perms.indexOf("member") >= 0 ? "Member" : "Contact")),
                !owner && perms.indexOf("member") >= 0 && !isSelf
                  ? React.createElement("button", {
                    type: "button", title: "Promote to owner", disabled: busy,
                    className: "index-dashboard__net-member-act",
                    onClick: function () { setMemberRole(m.id, "owner"); },
                  }, "↑")
                  : null,
                owner && !isSelf
                  ? React.createElement("button", {
                    type: "button", title: "Demote to member", disabled: busy,
                    className: "index-dashboard__net-member-act",
                    onClick: function () { setMemberRole(m.id, "member"); },
                  }, "↓")
                  : null,
                !owner
                  ? React.createElement("button", {
                    type: "button", title: "Remove member", disabled: busy,
                    className: "index-dashboard__net-member-act index-dashboard__net-member-act--danger",
                    onClick: function () { removeMember(m.id); },
                  }, "×")
                  : null,
              );
            }),
          ),
        totalPages > 1
          ? React.createElement("div", { className: "index-dashboard__net-member-pager" },
            React.createElement("span", null,
              String((safePage - 1) * PAGE_SIZE + 1) + "–" + String(Math.min(safePage * PAGE_SIZE, members.length)) + " of " + String(members.length)),
            React.createElement("span", null,
              React.createElement("button", { type: "button", disabled: safePage <= 1, onClick: function () { setPage(safePage - 1); } }, "prev"),
              React.createElement("button", { type: "button", disabled: safePage >= totalPages, onClick: function () { setPage(safePage + 1); } }, "next"),
            ),
          )
          : null,
      ),
      err ? React.createElement("div", { className: "index-dashboard__error" }, err) : null,
    );

    const settingsBody = React.createElement("div", { className: "index-dashboard__net-settings-panel" },
      React.createElement("div", { className: "index-dashboard__net-settings-photo" },
        React.createElement("label", { className: "index-dashboard__net-settings-photo-btn" },
          (imagePreview && !removeImage)
            ? React.createElement("img", { src: imagePreview, alt: "", className: "index-dashboard__net-settings-photo-img" })
            : React.createElement(BoringAvatar, { seed: local.id || title }),
          React.createElement("input", { type: "file", accept: "image/*", onChange: onPickImage, hidden: true }),
        ),
        imagePreview && !removeImage
          ? React.createElement("button", {
            type: "button",
            className: "index-dashboard__net-settings-remove",
            onClick: function () { setRemoveImage(true); setImageData(null); },
          }, "Remove image")
          : null,
      ),
      React.createElement("label", { className: "index-dashboard__net-settings-field" },
        React.createElement("span", null, "Title"),
        React.createElement("input", {
          value: title,
          onChange: function (e) { setTitle(e.target.value); },
        }),
      ),
      React.createElement("label", { className: "index-dashboard__net-settings-field" },
        React.createElement("span", null, "Prompt"),
        React.createElement("textarea", {
          rows: 4,
          value: prompt,
          onChange: function (e) { setPrompt(e.target.value); },
          placeholder: "What people can share in this network…",
        }),
      ),
      React.createElement("div", { className: "index-dashboard__net-settings-actions" },
        React.createElement("button", {
          type: "button",
          disabled: !settingsDirty || busy,
          onClick: function () {
            setTitle(local.title || "");
            setPrompt(local.detail || "");
            setImagePreview(local.imageUrl || null);
            setImageData(null);
            setRemoveImage(false);
          },
        }, "Cancel"),
        React.createElement("button", {
          type: "button",
          className: "index-dashboard__net-settings-save",
          disabled: !settingsDirty || !title.trim() || busy,
          onClick: saveSettings,
        }, busy ? "Saving…" : "Save"),
      ),
      React.createElement("div", { className: "index-dashboard__net-danger" },
        React.createElement("button", {
          type: "button",
          className: "index-dashboard__net-danger-toggle",
          "aria-expanded": showDelete,
          onClick: function () { setShowDelete(!showDelete); },
        },
          React.createElement("span", {
            className: "index-dashboard__net-danger-chevron",
            "aria-hidden": "true",
          }, showDelete ? "▲" : "▼"),
          "Danger Zone"),
        showDelete
          ? React.createElement("div", { className: "index-dashboard__net-danger-box" },
            React.createElement("p", null, "Delete this network. Type the name to confirm."),
            React.createElement("input", {
              value: deleteText,
              placeholder: local.title || "",
              onChange: function (e) { setDeleteText(e.target.value); },
            }),
            React.createElement("button", {
              type: "button",
              disabled: deleteText !== local.title || busy,
              onClick: deleteNetwork,
            }, "Delete"),
          )
          : null,
      ),
      err ? React.createElement("div", { className: "index-dashboard__error" }, err) : null,
    );

    const overviewBody = React.createElement("div", { className: "idx-net-overview" },
      React.createElement("div", { className: "idx-sec-head" },
        React.createElement("span", null, "your intents here"),
        intentsLoading || intentsError ? null : React.createElement("span", null, String(intents.length))),
      intentsLoading
        ? React.createElement("div", { className: "idx-empty-inline" }, "loading intents\u2026")
        : intentsError
        ? React.createElement("div", { className: "idx-empty-inline" }, "couldn't load your intents in this network. ",
          React.createElement("button", { type: "button", className: "idx-link", onClick: retryReads }, "try again"))
        : intents.length
        ? intents.map(function (sig) {
          const text = (sig.summary && String(sig.summary).trim()) || sig.payload || "Untitled intent";
          return React.createElement("button", {
            key: sig.id,
            type: "button",
            className: "idx-net-row",
            onClick: function () {
              if (props.onSelectIntent) props.onSelectIntent(sig.id);
              if (props.onClose) props.onClose();
            },
          }, React.createElement("span", { className: "idx-net-row__text" },
            React.createElement("span", { className: "idx-net-intent" }, text)));
        })
        : React.createElement("div", { className: "idx-empty-inline" }, "you haven't shared any intents in this network yet. ",
          props.onStartIntent
            ? React.createElement("button", { type: "button", className: "idx-link", onClick: function () { if (props.onClose) props.onClose(); props.onStartIntent(); } }, "start an intent")
            : null));

    const body = (showOwnerTabs && tab === "access")
      ? accessBody
      : (showOwnerTabs && tab === "settings")
        ? settingsBody
        : overviewBody;

    return React.createElement("div", { className: "idx-page-scroll" },
      React.createElement("div", { className: "idx-page-col" },
        head,
        React.createElement("div", { className: "idx-net-detail" + (body === overviewBody ? " idx-net-detail--list" : "") }, body)));
  }

  /** A network's picture, or its first letter on one of Home's colors, as Index Web draws it. */
  function NetworkMark(props) {
    const brokenState = React.useState(false);
    const broken = brokenState[0];
    const size = props.size || 36;
    const style = { width: size, height: size, fontSize: Math.round(size * 0.42) };
    if (props.imageUrl && !broken) {
      return React.createElement("img", {
        className: "idx-net-mark idx-net-mark--img",
        style: style,
        src: props.imageUrl,
        alt: "",
        loading: "lazy",
        onError: function () { brokenState[1](true); },
      });
    }
    const letter = String(props.title || props.id || "#").trim().charAt(0).toUpperCase() || "#";
    return React.createElement("span", {
      // Coloured from the network itself, so its row and its page agree.
      className: "idx-net-mark idx-net-mark--c" + (baHash(String(props.id || props.title || "#")) % 4),
      style: style,
      "aria-hidden": "true",
    }, letter);
  }

  function networkPeople(network) {
    const count = typeof network.memberCount === "number" ? network.memberCount : 0;
    return formatCount(count) + (count === 1 ? " person" : " people");
  }

  function NetworkMiniRow(props) {
    const network = props.network;
    const isOwner = network.role === "owner";
    const waiting = network.pendingJoinCount || 0;
    return React.createElement("button", {
      type: "button",
      className: "idx-net-row",
      onClick: props.onOpen ? function () { props.onOpen(network); } : undefined,
    },
      React.createElement(NetworkMark, { imageUrl: network.imageUrl, title: network.title, id: network.id, index: props.index }),
      React.createElement("span", { className: "idx-net-row__text" },
        React.createElement("span", { className: "idx-net-row__name", title: network.title || "" }, network.title || "Untitled network"),
        React.createElement("span", { className: "idx-net-row__meta" }, networkPeople(network) + " \u00b7 " + (isOwner ? "owner" : "member"))),
      waiting
        ? React.createElement("span", { className: "idx-badge", title: waiting + " waiting to join" }, String(waiting))
        : null);
  }

  function NetworkDiscoverRow(props) {
    const network = props.network;
    const joining = props.joiningId === network.id;
    return React.createElement("div", { className: "idx-net-row idx-net-row--static" },
      React.createElement(NetworkMark, { imageUrl: network.imageUrl, title: network.title, id: network.id, index: props.index }),
      React.createElement("span", { className: "idx-net-row__text" },
        React.createElement("span", { className: "idx-net-row__name", title: network.title || "" }, network.title || "Untitled network"),
        React.createElement("span", { className: "idx-net-row__meta" }, networkPeople(network))),
      network.isMember
        ? React.createElement("span", { className: "idx-net-row__meta" }, "member")
        : React.createElement("button", {
          type: "button",
          className: "idx-btn-sm idx-btn-sm--go",
          "aria-busy": joining ? "true" : undefined,
          disabled: joining,
          onClick: function () { if (props.onJoin) props.onJoin(network.id); },
        }, joining ? "joining" : "join"));
  }

  function NetworkRows(props) {
    const items = Array.isArray(props.items) ? props.items : [];
    if (props.error) {
      return React.createElement("div", { className: "idx-empty-inline" }, props.error + " ",
        props.onRetry ? React.createElement("button", { type: "button", className: "idx-link", onClick: props.onRetry }, "try again") : null);
    }
    if (items.length === 0) {
      return React.createElement("div", { className: "idx-empty-inline" }, props.empty || "nothing to show yet.");
    }
    return React.createElement("div", { className: "idx-net-list" },
      items.map(function (network, index) {
        return props.discover
          ? React.createElement(NetworkDiscoverRow, { key: network.id || String(index), index: index, network: network, onJoin: props.onJoin, joiningId: props.joiningId })
          : React.createElement(NetworkMiniRow, { key: network.id || String(index), index: index, network: network, onOpen: props.onOpen });
      }));
  }

  // Rough-size brackets for the request form, matching the web modal's options
  // so the same question reads the same on every surface.
  const NETWORK_SIZE_OPTIONS = ["Under 100", "100 – 1K", "1K – 10K", "10K+"];

  // A pending / needs-changes request the caller submitted, above the joined
  // networks, as Index Web's "your requests".
  function NetworkRequestRow(props) {
    const req = props.request;
    const needsChanges = req.status === "needs_changes";
    return React.createElement("div", { className: "idx-net-req" },
      React.createElement("div", { className: "idx-net-req__head" },
        React.createElement("b", null, req.title || "Untitled network"),
        React.createElement("span", { className: "idx-status " + (needsChanges ? "idx-status--awaiting" : "idx-status--talks") }, needsChanges ? "needs changes" : "in review")),
      needsChanges && req.reviewNote
        ? React.createElement("div", { className: "idx-net-req__blurb" }, "the index team says: \u201c" + req.reviewNote + "\u201d")
        : React.createElement("div", { className: "idx-net-req__blurb" }, "your request is in review."),
      React.createElement("div", { className: "idx-actions" },
        needsChanges
          ? React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: function () { if (props.onEdit) props.onEdit(req); } }, "update")
          : null,
        React.createElement("button", { type: "button", className: "idx-btn-sm", onClick: function () { if (props.onDismiss) props.onDismiss(req.id); } }, needsChanges ? "dismiss" : "withdraw")));
  }

  // Early-access "request a network" form. Same fields as Mac create-network
  // (picture, name, description, access) plus expected size. Submits to
  // /network-requests. `initial` (needs_changes) switches into resubmit mode.
  function RequestNetworkForm(props) {
    const useState = React.useState;
    const useRef = React.useRef;
    const initial = props.initial || null;
    const nameState = useState(initial ? (initial.title || "") : "");
    const name = nameState[0]; const setName = nameState[1];
    const descState = useState(initial ? (initial.purpose || "") : "");
    const desc = descState[0]; const setDesc = descState[1];
    const photoState = useState(initial && initial.imageUrl ? initial.imageUrl : null);
    const photo = photoState[0]; const setPhoto = photoState[1];
    const photoFileRef = useRef(null);
    const accessState = useState(initial && initial.joinPolicy === "anyone" ? "public" : "private");
    const access = accessState[0]; const setAccess = accessState[1];
    const sizeState = useState(initial ? (initial.expectedSize || "") : "");
    const size = sizeState[0]; const setSize = sizeState[1];
    const sendingState = useState(false);
    const sending = sendingState[0]; const setSending = sendingState[1];
    const errState = useState(null);
    const err = errState[0]; const setErr = errState[1];
    const doneState = useState(null);
    const done = doneState[0]; const setDone = doneState[1];

    const trimmed = (name || "").trim();
    const canSend = trimmed.length > 0 && !sending;
    const isEdit = !!initial;

    function onPhotoFile(e) {
      const file = e.target && e.target.files && e.target.files[0];
      if (!file) return;
      if (!String(file.type || "").startsWith("image/")) {
        setErr("That isn’t an image.");
        return;
      }
      if (file.size > 4 * 1024 * 1024) {
        setErr("That image is over 4mb. Pick a smaller one.");
        return;
      }
      const reader = new FileReader();
      reader.onload = function (ev) {
        setPhoto(ev.target ? ev.target.result : null);
        setErr(null);
      };
      reader.onerror = function () { setErr("Couldn’t read that file."); };
      reader.readAsDataURL(file);
    }

    function submit() {
      if (!canSend) return;
      setSending(true);
      setErr(null);

      const uploadStep = photo && String(photo).indexOf("data:") === 0
        ? fetchPluginJSON(API + "/network-images", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dataUrl: photo }),
          }).then(function (payload) {
            if (!payload || payload.success === false) {
              throw new Error((payload && payload.error) || "Network picture could not be uploaded.");
            }
            return payload.imageUrl || undefined;
          })
        : Promise.resolve(undefined);

      uploadStep
        .then(function (imageUrl) {
          return props.onSubmit({
            name: trimmed,
            purpose: (desc || "").trim() || undefined,
            expectedSize: size || undefined,
            joinPolicy: access === "public" ? "anyone" : "invite_only",
            ...(imageUrl ? { imageUrl: imageUrl } : {}),
          });
        })
        .then(function (req) { setDone(req || { title: trimmed }); })
        .catch(function (e) { setErr(e && e.message ? e.message : String(e)); })
        .finally(function () { setSending(false); });
    }

    if (done) {
      return React.createElement("div", { className: "index-dashboard__profile-section" },
        React.createElement("p", { className: "index-dashboard__net-request-note" },
          React.createElement("strong", null, (done && done.title) || trimmed),
          " is in review. You’ll hear back shortly."),
        React.createElement("div", { className: "index-dashboard__net-request-actions" },
          React.createElement("button", { type: "button", className: "idx-btn-sm", onClick: props.onClose }, "back to networks"),
        ),
      );
    }

    function accessCard(id, title, sub) {
      const on = access === id;
      return React.createElement("button", {
        key: id, type: "button",
        className: "index-dashboard__net-size index-dashboard__net-access" + (on ? " index-dashboard__net-size--on" : ""),
        onClick: function () { setAccess(id); },
      },
        React.createElement("strong", null, title),
        React.createElement("span", null, sub),
      );
    }

    return React.createElement("div", { className: "index-dashboard__profile-section" },
      // Picture and name share one row: the picture is the network's mark, so it
      // sits beside the name it belongs to instead of taking a row of its own.
      React.createElement("div", { className: "index-dashboard__net-request-identity" },
        React.createElement("label", { className: "index-dashboard__net-request-photo", title: photo ? "Change picture" : "Add a picture (optional)" },
          React.createElement(NetworkAvatar, { className: "index-dashboard__net-request-photo-mark", imageUrl: photo, seed: trimmed || "network" }),
          React.createElement("span", { className: "index-dashboard__net-request-photo-badge", "aria-hidden": "true" }, "+"),
          React.createElement("input", {
            ref: photoFileRef,
            type: "file",
            accept: "image/*",
            "aria-label": "Network picture (optional)",
            className: "index-dashboard__profile-avatar-input",
            onChange: onPhotoFile,
          }),
        ),
        React.createElement("div", { className: "index-dashboard__net-request-identity-main" },
          React.createElement("input", { className: "index-dashboard__profile-input", value: name, placeholder: "Network name", "aria-label": "Network name", onChange: function (e) { setName(e.target.value); } }),
        ),
      ),
      React.createElement(ProfileField, { label: "Description", note: "optional" },
        React.createElement("textarea", { className: "index-dashboard__textarea", rows: 3, value: desc, placeholder: "What people can share in this network…", onChange: function (e) { setDesc(e.target.value); } }),
      ),
      React.createElement(ProfileField, { label: "Access" },
        React.createElement("div", { className: "index-dashboard__net-size-grid" },
          accessCard("public", "Public", "Anyone can discover and join"),
          accessCard("private", "Private", "Only people with an invitation link"),
        ),
      ),
      React.createElement(ProfileField, { label: "How many people are you hoping to bring together?" },
        React.createElement("div", { className: "index-dashboard__net-size-grid index-dashboard__net-size-grid--row" },
          NETWORK_SIZE_OPTIONS.map(function (opt) {
            const active = size === opt;
            return React.createElement("button", {
              key: opt, type: "button",
              className: "index-dashboard__net-size" + (active ? " index-dashboard__net-size--on" : ""),
              onClick: function () { setSize(active ? "" : opt); },
            }, opt);
          }),
        ),
      ),
      err ? React.createElement("div", { className: "index-dashboard__error" }, err) : null,
      React.createElement("div", { className: "index-dashboard__net-request-actions" },
        React.createElement("button", { type: "button", className: "idx-btn-sm", onClick: props.onClose }, "cancel"),
        React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: !canSend, onClick: submit }, sending ? "sending\u2026" : (isEdit ? "resubmit" : "request network")),
      ),
    );
  }

  // A thread's result bucket, as the mac app's negotiation history reads it.
  function negoResult(thread) {
    if (thread.outcome === "agreed") return "won";
    if (thread.outcome === "declined" || thread.outcome === "closed") return "lost";
    return "open";
  }
  const NEGO_GLYPH = { won: "✓", lost: "✕", open: "●" };
  const NEGO_DETAIL = { won: "opportunity", lost: "no opportunity" };

  function negoFirstName(thread) {
    return ((thread.counterparty && thread.counterparty.name) || "unknown").split(/\s+/)[0].toLowerCase();
  }

  // 24h wire clock. Lines from before today lead with the day ("apr 27
  // 14:03:09") so a log that spans days never reads as one afternoon.
  function negoClock(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "--:--:--";
    const p = function (n) { return String(n).padStart(2, "0"); };
    const clock = p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return clock;
    const opts = { month: "short", day: "numeric" };
    if (d.getFullYear() !== today.getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString([], opts).toLowerCase() + " " + clock;
  }

  /**
   * Negotiation history, the mac app's stream: every turn from every thread
   * merged into one chronological tail -f, with a line where each thread
   * closed (or is still open). Pinned to the bottom unless scrolled up.
   */
  function NegotiationStream(props) {
    const userId = props.userId;
    const threadsState = React.useState(null); // null = loading
    const threads = threadsState[0];
    const setThreads = threadsState[1];
    const logsState = React.useState({}); // opportunityId -> { turnCount, turns }
    const logs = logsState[0];
    const setLogs = logsState[1];
    const awayState = React.useState(false);
    const away = awayState[0];
    const setAway = awayState[1];
    const failedState = React.useState(false);
    const failed = failedState[0];
    const setFailed = failedState[1];
    const logsRef = React.useRef({});
    const inflight = React.useRef({});
    const scrollRef = React.useRef(null);
    const pinned = React.useRef(true);
    logsRef.current = logs;

    React.useEffect(function () {
      if (!userId) return undefined;
      let dead = false;
      function load() {
        fetchPluginJSON(API + "/users/" + encodeURIComponent(userId) + "/negotiations")
          .then(function (payload) {
            if (dead) return;
            if (!payload || payload.success === false) throw new Error("unreadable");
            setFailed(false);
            setThreads(Array.isArray(payload.negotiations) ? payload.negotiations : []);
          })
          // Keep what is shown; only an empty card says the read failed.
          .catch(function () { if (!dead) setFailed(true); });
      }
      load();
      const timer = setInterval(load, 3000); // the mac app's cadence
      return function () { dead = true; clearInterval(timer); };
    }, [userId]);

    // Turns are not on the list. Read each thread once, and again when its
    // turn count moves.
    React.useEffect(function () {
      (threads || []).forEach(function (thread) {
        const id = thread.opportunityId;
        if (!id || !thread.turnCount || inflight.current[id]) return;
        const hit = logsRef.current[id];
        if (hit && hit.turnCount === thread.turnCount) return;
        inflight.current[id] = true;
        const turnCount = thread.turnCount;
        fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(id) + "/negotiation")
          .then(function (payload) {
            const turns = (payload && payload.negotiation && payload.negotiation.turns) || [];
            setLogs(function (prev) {
              const next = Object.assign({}, prev);
              next[id] = { turnCount: turnCount, turns: turns };
              return next;
            });
          })
          .catch(function () { /* retried on the next count change */ })
          .then(function () { delete inflight.current[id]; });
      });
    }, [threads]);

    const all = threads || [];
    const counts = { won: 0, lost: 0, open: 0 };
    all.forEach(function (thread) { counts[negoResult(thread)] += 1; });

    const events = [];
    all.forEach(function (thread) {
      const log = logs[thread.opportunityId];
      ((log && log.turns) || []).forEach(function (turn) {
        events.push({ kind: "turn", t: Date.parse(turn.createdAt) || 0, thread: thread, turn: turn });
      });
      const at = thread.outcome ? (thread.settledAt || thread.updatedAt) : thread.updatedAt;
      events.push({ kind: thread.outcome ? "closed" : "open", t: Date.parse(at) || 0, thread: thread, at: at });
    });
    events.sort(function (a, b) { return a.t - b.t; });

    React.useLayoutEffect(function () {
      if (pinned.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }, [events.length, logs]);

    function onScroll(e) {
      const el = e.currentTarget;
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      pinned.current = atBottom;
      setAway(!atBottom);
    }

    function jumpLive() {
      pinned.current = true;
      setAway(false);
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }

    function line(ev, i) {
      const thread = ev.thread;
      const who = negoFirstName(thread);
      if (ev.kind !== "turn") {
        const result = negoResult(thread);
        const label = ev.kind === "open"
          ? who + " · open ● " + (thread.turnCount || 0) + "t"
          : who + " · closed " + NEGO_GLYPH[result] + " " + NEGO_DETAIL[result];
        return React.createElement("div", { key: ev.kind + thread.id + i, className: "index-dashboard__wire-event index-dashboard__wire-event--" + (ev.kind === "open" ? "open" : result) },
          React.createElement("span", { className: "index-dashboard__wire-clock" }, negoClock(ev.at)),
          React.createElement("span", null, "───"),
          React.createElement("strong", null, label),
          React.createElement("span", { className: "index-dashboard__wire-rule" }));
      }
      const turn = ev.turn;
      const roles = (turn.roles || []).filter(Boolean).join(" / ");
      return React.createElement("div", { key: "t" + thread.id + (turn.id || i), className: "index-dashboard__wire-turn" },
        React.createElement("div", { className: "index-dashboard__wire-turn-head" },
          React.createElement("span", { className: "index-dashboard__wire-clock" }, negoClock(turn.createdAt)),
          React.createElement("span", { className: "index-dashboard__wire-tag" }, who),
          React.createElement("strong", null, turn.mine ? "you.agent" : who + ".agent"),
          React.createElement("span", null, turn.mine ? "→" : "←"),
          React.createElement("span", { className: "index-dashboard__wire-action" + (turn.mine ? " index-dashboard__wire-action--mine" : "") }, turn.action || "unknown"),
          roles ? React.createElement("span", { className: "index-dashboard__wire-roles" }, "roles: " + roles) : null),
        turn.text ? React.createElement("p", { className: "index-dashboard__wire-text" }, "“" + turn.text + "”") : null);
    }

    return React.createElement("section", { className: "index-dashboard__wire-card" },
      React.createElement("div", { className: "index-dashboard__wire-head" },
        React.createElement("h2", { className: "index-dashboard__card-title" }, "Agent log"),
        // Counts only once there is something to count; a row of zeros under
        // the empty line says the same thing twice.
        all.length
          ? React.createElement("span", { className: "index-dashboard__wire-counts" },
            React.createElement("b", null, all.length), all.length === 1 ? " session · " : " sessions · ",
            React.createElement("b", null, counts.won), " ✓ · ",
            React.createElement("b", null, counts.lost), " ✕ · ",
            React.createElement("b", null, counts.open), " open")
          : null),
      React.createElement("div", { className: "index-dashboard__wire-log-wrap" },
        React.createElement("div", { ref: scrollRef, onScroll: onScroll, className: "index-dashboard__wire-log" },
          React.createElement("div", { className: "index-dashboard__wire-lines" },
            !userId
              // No account id means the bootstrap could not say who you are,
              // so there is nothing to read until it does.
              ? React.createElement("div", { className: "index-dashboard__wire-note" },
                React.createElement("p", null, "couldn't load the agent log."),
                props.onRetry
                  ? React.createElement("button", { type: "button", className: "index-dashboard__wire-retry", onClick: props.onRetry }, "try again")
                  : null)
              : threads === null
              ? React.createElement("p", { className: "index-dashboard__wire-note" }, failed ? "couldn't read the wire, retrying…" : "reading the wire…")
              : events.length === 0
                ? React.createElement("p", { className: "index-dashboard__wire-empty" }, "nothing on the wire yet. your agent logs every conversation with other agents here as it happens.")
                : events.map(line),
            React.createElement("span", { className: "index-dashboard__wire-cursor", "aria-hidden": "true" }, "▌"))),
        away
          ? React.createElement("button", { type: "button", className: "index-dashboard__wire-jump", onClick: jumpLive }, "↓ jump to live")
          : null),
      React.createElement("div", { className: "index-dashboard__wire-foot" },
        React.createElement("span", { className: "index-dashboard__live-dot", "aria-hidden": "true" }),
        React.createElement("span", null, away ? "paused · scrolled into history" : "following"),
        React.createElement("span", null, "·"),
        React.createElement("span", null, counts.open + " open session" + (counts.open === 1 ? "" : "s"))));
  }

  // Networks card: "My networks" / "Discover" tabs on the left, a Create button
  // on the right. Create opens the (reviewed) request form as a modal. Owner
  // rows open a detail modal with Access-tab invite links (web parity).
  /**
   * Networks, as Index Web's page: a title with the way to start another,
   * text tabs, and each network a row split by hairlines. A network opens as
   * its own page in the same column ("◂ networks" back), and so does the
   * request form: nothing here is a modal.
   */
  function NetworksMini(props) {
    // null until the first read lands: loading, or an error when that read failed.
    const pending = !props.networks;
    const networks = props.networks || { items: [], count: 0, discover: [] };
    const items = Array.isArray(networks.items) ? networks.items : [];
    const discover = Array.isArray(networks.discover) ? networks.discover : [];
    const requests = Array.isArray(props.requests) ? props.requests : [];
    const tabState = React.useState("mine");
    const tab = tabState[0];
    const setTab = tabState[1];
    const openState = React.useState(null);
    const openNet = openState[0];
    const setOpenNet = openState[1];
    const sorted = items.slice().sort(function (a, b) { return String(a.title || "").localeCompare(String(b.title || "")); });

    function onUpdated(merged) {
      setOpenNet(merged);
      if (props.onNetworkUpdated) props.onNetworkUpdated(merged);
    }
    function onRemoved(net) {
      setOpenNet(null);
      if (props.onNetworkRemoved) props.onNetworkRemoved(net);
    }

    // Escape steps back out of a network or the request form, like "◂ networks".
    const backRef = React.useRef(null);
    backRef.current = props.creating ? props.onCloseCreate : openNet ? function () { setOpenNet(null); } : null;
    React.useEffect(function () {
      function onKey(event) {
        if (event.key !== "Escape" || event.defaultPrevented || !backRef.current) return;
        const active = document.activeElement;
        if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return;
        backRef.current();
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, []);

    function page(children) {
      return React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" }, children));
    }

    if (props.creating) {
      const editing = !!props.editingRequest;
      return page([
        React.createElement("header", { key: "head", className: "idx-page-head idx-page-head--stack" },
          React.createElement("button", { type: "button", className: "idx-back", onClick: props.onCloseCreate }, "\u25c2 networks"),
          React.createElement("div", { className: "idx-page-head__row" },
            React.createElement("h1", { className: "idx-page-title" }, editing ? "update request" : "new network")),
          React.createElement("div", { className: "idx-page-sub" }, "reviewed by the index team before it goes live")),
        React.createElement("div", { key: "form", className: "idx-net-form" },
          React.createElement(RequestNetworkForm, { initial: props.editingRequest, onSubmit: props.onSubmitRequest, onClose: props.onCloseCreate })),
      ]);
    }

    if (openNet) {
      return React.createElement(NetworkDetailPage, {
        key: openNet.id,
        network: openNet,
        webUrl: props.webUrl,
        apiUrl: props.apiUrl,
        currentUserId: props.currentUserId,
        onClose: function () { setOpenNet(null); },
        onUpdated: onUpdated,
        onDeleted: onRemoved,
        onLeft: onRemoved,
        onOpenUser: props.onOpenUser,
        onSelectIntent: props.onSelectIntent,
        onStartIntent: props.onStartIntent,
      });
    }

    function tabButton(id, label) {
      return React.createElement("button", {
        type: "button",
        role: "tab",
        "aria-selected": tab === id ? "true" : "false",
        className: "idx-tabs__btn" + (tab === id ? " idx-tabs__btn--on" : ""),
        onClick: function () { setTab(id); },
      }, label);
    }

    let body;
    if (pending) {
      body = props.loadError
        ? React.createElement("div", { className: "idx-empty-inline" }, "couldn't load your networks. ",
          props.onRetry ? React.createElement("button", { type: "button", className: "idx-link", onClick: props.onRetry }, "try again") : null)
        : React.createElement("div", { className: "idx-empty-inline" }, "loading networks\u2026");
    } else if (tab === "discover") {
      body = React.createElement(NetworkRows, {
        items: discover, discover: true,
        error: networks.error ? "couldn't load public networks." : null,
        empty: "no public networks to discover right now.",
        onJoin: props.onJoin, joiningId: props.joiningId, onRetry: props.onRetry,
      });
    } else {
      body = React.createElement(React.Fragment, null,
        requests.length
          ? React.createElement(React.Fragment, null,
            React.createElement("div", { className: "idx-sec-head" }, "your requests"),
            requests.map(function (req, index) {
              return React.createElement(NetworkRequestRow, { key: req.id || String(index), request: req, onEdit: props.onEditRequest, onDismiss: props.onDismissRequest });
            }),
            React.createElement("div", { className: "idx-sec-head" }, "your networks"))
          : null,
        networks.error
          ? React.createElement("div", { className: "idx-empty-inline" }, "couldn't load your networks. ",
            props.onRetry ? React.createElement("button", { type: "button", className: "idx-link", onClick: props.onRetry }, "try again") : null)
          : sorted.length === 0
          ? React.createElement("div", { className: "idx-empty-inline" },
            requests.length ? "no networks yet. yours shows up here once it's approved. " : "you're not in any networks yet. ",
            React.createElement("button", { type: "button", className: "idx-link", onClick: function () { setTab("discover"); } }, "discover networks"))
          : React.createElement(NetworkRows, { items: sorted, onOpen: setOpenNet }));
    }

    return page([
      React.createElement("header", { key: "head", className: "idx-page-head idx-page-head--stack" },
        React.createElement("div", { className: "idx-page-head__row" },
          React.createElement("h1", { className: "idx-page-title" }, "networks"),
          React.createElement("button", {
            type: "button",
            className: "idx-btn-sm idx-btn-sm--go",
            title: "request a new network",
            onClick: function () { if (props.onCreate) props.onCreate(); },
          }, "+ new network")),
        React.createElement("div", { className: "idx-tabs", role: "tablist" },
          tabButton("mine", pending ? "my networks" : "my networks (" + formatCount(networks.count || items.length) + ")"),
          tabButton("discover", "discover"))),
      React.createElement("div", { key: "body", className: "idx-net-body" }, body),
    ]);
  }

  const NEW_INTENT_PROMPT = "what are you looking for right now?";
  const NEW_INTENT_EXAMPLES = [
    "traveling soon, want to meet cool people in ai",
    "building something, want honest feedback on it",
    "just launched, want cool people to try it",
    "new in town, want to find my people",
    "raising soon, want to meet investors who get it",
    "hiring soon, want to meet great people early",
    "have an idea, want someone to build it with",
  ];
  const INTENT_MAX = 65536;
  const INTENT_CALIBRATING = [
    "structuring your inputs into intents…",
    "reaching out across the network…",
    "filtering through options…",
    "coming back around",
  ];

  /**
   * New intent, as Index Web draws it on a desktop: a page in the main column
   * (not a modal) with what was said so far, then the step it's on, and what
   * the agent is picking up docked on the right. Flow: opening → prepare →
   * recovery (once) → create. The summary only returns when a create fails, to
   * edit and retry. `onDone(intentId, description)` fires once the intent exists.
   */
  function NewIntent(props) {
    const stageState = React.useState("opening");
    const stage = stageState[0];
    const setStage = stageState[1];
    const turnsState = React.useState([]);
    const turns = turnsState[0];
    const setTurns = turnsState[1];
    const thinkingState = React.useState(false);
    const thinking = thinkingState[0];
    const setThinking = thinkingState[1];
    const feedbackState = React.useState("");
    const feedback = feedbackState[0];
    const setFeedback = feedbackState[1];
    const fieldsState = React.useState([]);
    const recoveryFields = fieldsState[0];
    const setRecoveryFields = fieldsState[1];
    const payloadState = React.useState("");
    const payload = payloadState[0];
    const setPayload = payloadState[1];
    const receiptState = React.useState("");
    const receipt = receiptState[0];
    const setReceipt = receiptState[1];
    const recoveryUsedState = React.useState(false);
    const recoveryUsed = recoveryUsedState[0];
    const setRecoveryUsed = recoveryUsedState[1];
    const creatingState = React.useState(false);
    const creating = creatingState[0];
    const setCreating = creatingState[1];
    const aliveRef = React.useRef(true);
    React.useEffect(function () { return function () { aliveRef.current = false; }; }, []);

    function post(path, body) {
      return fetchPluginJSON(API + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(function (result) {
        // No message from the API means no reason to give; the caller says "try again."
        if (!result || result.success === false) throw new Error((result && result.error) || "");
        return result;
      });
    }

    function runPrepare(text, answers, turn) {
      setThinking(true);
      const body = { payload: text };
      if (answers && answers.length) body.answers = answers;
      if (turn) body.turn = turn;
      post("/intents/prepare", body)
        .then(function (result) {
          if (!aliveRef.current) return;
          setPayload(result.payload);
          // No approval step: a ready draft is created as it stands. Anything
          // else goes back to the questions, since create needs the ready receipt.
          if (result.status === "ready") {
            setReceipt(result.preparationReceipt);
            setThinking(false);
            create(result.payload, result.preparationReceipt);
            return;
          }
          const fields = Array.isArray(result.recovery) ? result.recovery : [];
          setReceipt("");
          setFeedback(result.feedback || "");
          setRecoveryFields(fields);
          setRecoveryUsed(true);
          setStage(fields.length ? "recovery" : "summary");
          setThinking(false);
        })
        .catch(function () {
          if (!aliveRef.current) return;
          setStage("retry");
          setThinking(false);
        });
    }

    function submitOpening(value) {
      const text = String(value || "").trim();
      if (!text) return;
      setTurns([{ id: "intent", prompt: NEW_INTENT_PROMPT, answer: text }]);
      setPayload(text);
      runPrepare(text);
    }

    function create(text, withReceipt) {
      const description = text != null ? text : payload;
      const r = withReceipt != null ? withReceipt : receipt;
      if (creating || !description.trim() || description.length > INTENT_MAX || !r) return;
      setCreating(true);
      post("/intents", { description: description, preparationReceipt: r })
        .then(function (made) { if (aliveRef.current) props.onDone(made.intentId, description); })
        .catch(function (err) {
          if (!aliveRef.current) return;
          setReceipt("");
          setCreating(false);
          setStage("summary");
          const reason = String((err && err.message) || "").trim();
          setFeedback("that didn't go through. " + (reason ? (/[.!?]$/.test(reason) ? reason : reason + ".") : "try again."));
        });
    }

    // Once the follow-up answers are in, the next thing is the intent itself,
    // so that wait goes straight to the calibrating card.
    if (creating || (thinking && recoveryUsed)) {
      return React.createElement("div", { className: "idx-ni-calibrating" },
        React.createElement(SettingUpScreen, { lines: INTENT_CALIBRATING }));
    }

    // Two steps either way: say what you want, then sharpen it if the agent asks.
    const stepIdx = stage === "opening" ? 1 : 2;
    const stepCount = 2;
    const me = props.currentUser || null;

    let current;
    if (thinking) {
      current = React.createElement(NewIntentSays, { user: me },
        React.createElement("span", { className: "idx-ni-dim" }, "reading that"),
        React.createElement("span", { className: "idx-ni-skeleton", "aria-hidden": "true" },
          React.createElement("span", null), React.createElement("span", null)));
    } else if (stage === "retry") {
      current = React.createElement(NewIntentSays, { user: me },
        "couldn't reach your agent.",
        React.createElement("div", { className: "idx-ni-actions" },
          React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: function () { runPrepare(payload); } }, "try again")));
    } else if (stage === "summary") {
      current = React.createElement(NewIntentSays, { user: me },
        receipt ? "here's your intent. change anything you like, then create it." : (feedback || "here's your intent."),
        React.createElement("textarea", {
          className: "idx-ni-text",
          "aria-label": "Intent description",
          value: payload,
          rows: 5,
          maxLength: INTENT_MAX,
          onChange: function (e) {
            // An edited draft is no longer the one the receipt admitted.
            if (receipt && e.target.value !== payload) setReceipt("");
            setPayload(e.target.value);
          },
        }),
        React.createElement("div", { className: "idx-ni-actions" },
          receipt
            ? React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: !payload.trim() || payload.length > INTENT_MAX, onClick: function () { create(); } }, "create this intent")
            : React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: !payload.trim(), onClick: function () { runPrepare(payload); } }, "check intent")));
    } else if (stage === "recovery") {
      current = React.createElement(IntentRecovery, {
        user: me,
        fields: recoveryFields,
        feedback: feedback,
        onSubmit: function (answers) { runPrepare(payload, answers, 2); },
      });
    } else {
      current = React.createElement(NewIntentOpening, { user: me, onSubmit: submitOpening });
    }

    const latest = turns.length ? turns[turns.length - 1] : null;
    const warmLines = [
      "getting a read on what you need…",
      latest ? "you're after: \u201c" + (latest.answer.length > 40 ? latest.answer.slice(0, 39) + "…" : latest.answer) + "\u201d" : null,
      stepIdx === stepCount ? "sharpening the edges…" : null,
    ].filter(Boolean);
    const eye = RADAR_IMAGE();

    return React.createElement("div", { className: "idx-ni-wrap" },
      React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" },
          React.createElement("header", { className: "idx-page-head idx-page-head--stack" },
            React.createElement("div", { className: "idx-page-head__row" },
              React.createElement("h1", { className: "idx-page-title" }, "new intent"),
              React.createElement("button", { type: "button", className: "idx-ni-x", "aria-label": "close", title: "close", onClick: props.onClose }, "\u00d7")),
            React.createElement("div", { className: "idx-page-sub" },
              React.createElement("span", { className: "idx-ni-steps" }, "step " + stepIdx + " of " + stepCount,
                React.createElement("span", { className: "idx-ni-bar", "aria-hidden": "true" },
                  Array.from({ length: stepCount }, function (_, i) {
                    return React.createElement("span", { key: i, className: i < stepIdx - 1 ? "done" : i === stepIdx - 1 ? "now" : undefined });
                  }))))),
          React.createElement("div", { className: "idx-ni" },
            turns.map(function (turn) {
              return React.createElement("div", { key: turn.id, className: "idx-ni-turn" },
                React.createElement(NewIntentSays, { user: me }, turn.prompt),
                React.createElement("div", { className: "idx-ni-line idx-ni-line--mine" },
                  React.createElement("div", { className: "idx-ni-mine" }, turn.answer)));
            }),
            current))),
      React.createElement("aside", { className: "idx-pane idx-ni-warm", "aria-label": "warming up" },
        React.createElement("div", { className: "idx-ni-warm-head" }, "warming up"),
        React.createElement("div", { className: "idx-ni-warm-body" },
          warmLines.map(function (line, i) {
            return React.createElement("div", {
              key: line,
              className: "idx-ni-warm-line" + (i === warmLines.length - 1 ? " idx-ni-warm-line--last" : ""),
              style: { animationDelay: (i * 60) + "ms" },
            }, React.createElement("span", { "aria-hidden": "true" }, "\u00b7"), React.createElement("span", null, line));
          }),
          turns.length && eye
            ? React.createElement("img", { className: "idx-ni-eye", src: eye, alt: "", "aria-hidden": "true" })
            : null)));
  }

  /** The agent speaking on the new intent page: avatar, a mono label, then its words, open on the page. */
  function NewIntentSays(props) {
    const user = props.user;
    return React.createElement("div", { className: "idx-ni-line" },
      React.createElement(UserAvatar, {
        id: (user && user.id) || "index",
        name: (user && user.name) || "your agent",
        avatar: user && user.avatar,
        size: 36,
        className: "idx-ni-avatar",
      }),
      React.createElement("div", { className: "idx-ni-body" },
        React.createElement("div", { className: "idx-ni-who" }, "your agent"),
        props.children));
  }

  /** The first question: in bold, a box to write in with send inside it, then the starters as rows. */
  function NewIntentOpening(props) {
    const draftState = React.useState("");
    const draft = draftState[0];
    const setDraft = draftState[1];
    return React.createElement(NewIntentSays, { user: props.user },
      React.createElement("div", { className: "idx-ni-q" }, NEW_INTENT_PROMPT),
      React.createElement("form", {
        className: "idx-ni-box",
        onSubmit: function (e) { e.preventDefault(); props.onSubmit(draft); },
      },
        React.createElement("textarea", {
          autoFocus: true,
          value: draft,
          maxLength: INTENT_MAX,
          rows: 3,
          placeholder: "type what you're thinking about or tinkering on…",
          "aria-label": "What you're looking for",
          onChange: function (e) { setDraft(e.target.value); },
          onKeyDown: function (e) {
            if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent && e.nativeEvent.isComposing)) {
              e.preventDefault();
              props.onSubmit(draft);
            }
          },
        }),
        React.createElement("button", { type: "submit", className: "idx-btn-sm idx-btn-sm--go", disabled: !draft.trim() }, "send \u2192")),
      React.createElement("div", { className: "idx-ni-options" },
        NEW_INTENT_EXAMPLES.map(function (example) {
          return React.createElement("button", { key: example, type: "button", onClick: function () { props.onSubmit(example); } }, example);
        })));
  }

  /**
   * The server's follow-up questions, as on Home's questions: radios for one
   * answer, checkboxes for several, drawn as chips; "something else…" is a
   * chip you type straight into.
   */
  function IntentRecovery(props) {
    const pickedState = React.useState({});
    const picked = pickedState[0];
    const setPicked = pickedState[1];
    const ownState = React.useState({});
    const own = ownState[0];
    const setOwn = ownState[1];
    // "something else" picked: its line counts toward the answer.
    const writingState = React.useState({});
    const writing = writingState[0];
    const setWriting = writingState[1];

    function put(setMap, key, value) {
      setMap(function (current) { const next = Object.assign({}, current); next[key] = value; return next; });
    }
    function toggle(field, label) {
      const now = picked[field.id] || [];
      const next = now.indexOf(label) >= 0
        ? now.filter(function (x) { return x !== label; })
        : field.kind === "single" ? [label] : now.concat([label]);
      put(setPicked, field.id, next);
      if (field.kind === "single") put(setWriting, field.id, false);
    }
    function toggleOwn(field) {
      const next = field.kind === "single" ? true : !writing[field.id];
      put(setWriting, field.id, next);
      if (field.kind === "single") put(setPicked, field.id, []);
    }
    function answers() {
      const out = [];
      props.fields.forEach(function (field) {
        const hasOptions = Array.isArray(field.options) && field.options.length > 0;
        const written = !hasOptions || writing[field.id] ? String(own[field.id] || "").trim() : "";
        const chosen = field.kind === "single" && written ? [] : (picked[field.id] || []);
        const answer = chosen.concat(written ? [written] : []).join(", ");
        if (answer) out.push({ prompt: field.label, answer: answer });
      });
      return out;
    }

    return React.createElement(NewIntentSays, { user: props.user },
      props.feedback || "help me understand what you're looking for.",
      React.createElement("div", { className: "idx-ni-fields" },
        props.fields.map(function (field) {
          const type = field.kind === "single" ? "radio" : "checkbox";
          const options = Array.isArray(field.options) ? field.options : [];
          const value = own[field.id] || "";
          return React.createElement("div", { key: field.id, className: "idx-ni-field" },
            React.createElement("div", { className: "idx-ni-label" }, field.label),
            React.createElement("div", { className: "idx-ni-chips" },
              options.map(function (option) {
                return React.createElement("label", { key: option.label },
                  React.createElement("input", {
                    type: type,
                    name: "ni-" + field.id,
                    checked: (picked[field.id] || []).indexOf(option.label) >= 0,
                    onChange: function () { toggle(field, option.label); },
                  }),
                  option.label);
              }),
              options.length
                ? React.createElement("label", { className: "idx-ni-else" },
                  React.createElement("input", {
                    type: type,
                    name: "ni-" + field.id,
                    checked: !!writing[field.id],
                    onChange: function () { toggleOwn(field); },
                    "aria-label": "something else",
                  }),
                  React.createElement("input", {
                    type: "text",
                    value: value,
                    maxLength: INTENT_MAX,
                    placeholder: "something else…",
                    size: Math.max(15, value.length + 1),
                    "aria-label": field.label + ": something else",
                    onFocus: function () { if (field.kind === "single" && !writing[field.id]) toggleOwn(field); },
                    onChange: function (e) {
                      const v = e.target.value;
                      put(setOwn, field.id, v);
                      if (v.trim() && !writing[field.id]) toggleOwn(field);
                    },
                  }))
                : React.createElement("input", {
                  type: "text",
                  className: "idx-ni-answer",
                  value: value,
                  maxLength: INTENT_MAX,
                  placeholder: field.placeholder || "type your answer",
                  "aria-label": field.label,
                  onChange: function (e) { put(setOwn, field.id, e.target.value); },
                })));
        })),
      React.createElement("div", { className: "idx-ni-actions" },
        React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: function () { props.onSubmit(answers()); } }, "create intent")));
  }

  function IntentList(props) {
    const intents = Array.isArray(props.intents) ? props.intents : [];
    return React.createElement("div", { className: "index-dashboard__intent-list" },
      props.error && intents.length === 0
        ? React.createElement(EmptyState, { tone: "error", message: "couldn't load your intents.", action: props.onRetry ? { label: "try again", onClick: props.onRetry } : null })
        : intents.length === 0
        ? React.createElement(EmptyState, {
          message: "no intents yet. start one and your agent goes looking.",
          action: props.onStartIntent ? { label: "start an intent", onClick: props.onStartIntent } : null,
        })
        : intents.map(function (intent) {
          return React.createElement(IntentRow, { key: intent.id, intent: intent, selected: props.selectedId === intent.id, onSelect: props.onSelect });
        }),
    );
  }

  /**
   * The head of the intent pane: what the intent asks for, the controls that
   * hold or end it, and what its agent is doing — the mac app's intent window
   * header (apps/mac/src/ui/mainview/conversation.jsx).
   */
  function IntentHead(props) {
    return React.createElement("div", { className: "index-dashboard__intent-head" },
      React.createElement("div", { className: "index-dashboard__detail-title-row" },
        React.createElement("h2", { className: "index-dashboard__detail-title" }, props.title),
        props.actions ? React.createElement("div", { className: "flex items-center gap-1 shrink-0" }, props.actions) : null,
      ),
      React.createElement("div", { className: "index-dashboard__detail-live" },
        React.createElement("span", { className: "index-dashboard__live" + (props.paused ? " index-dashboard__live--paused" : "") },
          React.createElement("span", { className: "index-dashboard__live-dot" }),
          props.paused ? "paused" : "live",
        ),
        React.createElement("span", { className: "index-dashboard__detail-live-text" }, props.paused ? "agent on hold" : "agent is looking in the background"),
      ),
    );
  }

  /**
   * Whose agent is speaking. One named counterparty puts their name on the
   * turn, several share one line, and anything else is the owner's own agent.
   */
  function agentSpeaker(source) {
    const matches = Array.isArray(source.matches) ? source.matches : [];
    const people = matches
      .map(function (match) { return match && match.counterparty; })
      .filter(function (person) { return person && person.name; });
    if (people.length === 1) {
      return { label: people[0].name + "\u2019s agent", id: people[0].id || "" };
    }
    if (people.length > 1) {
      return {
        label: people.map(function (person) { return person.name; }).join(", ") + "\u2019s agents",
        id: "",
      };
    }
    return { label: source.scope === "match" ? "this match\u2019s agent" : "your agent", id: "" };
  }

  // ── Discovery trace: the mac app's reading of the agent's working notes.
  // A Progress note opens a run; the briefs and decisions after it are who
  // that run reached, keyed by opportunity.

  /** A Progress note's plan, queries and counts, or null for a plain sentence. */
  function parseDiscoveryProgress(text) {
    if (typeof text !== "string" || !text) return null;
    try {
      const data = JSON.parse(text);
      if (data && Array.isArray(data.queries)) {
        const queries = data.queries.filter(function (query) { return typeof query === "string" && query; });
        const counted = typeof data.discovered === "number";
        if (!queries.length && !counted) return null;
        return {
          plan: typeof data.plan === "string" ? data.plan : "",
          queries: queries,
          discovered: counted ? data.discovered : null,
          reached: counted ? (typeof data.reached === "number" ? data.reached : data.discovered) : null,
        };
      }
    } catch (e) { /* a plain progress sentence */ }
    const match = /^Discovered (\d+) people and reached out to (\d+)\.$/.exec(text);
    if (!match) return null;
    return { plan: "", queries: [], discovered: Number(match[1]), reached: Number(match[2]) };
  }

  function sameDiscovery(left, right) {
    return left.plan === right.plan
      && left.queries.length === right.queries.length
      && left.queries.every(function (query, index) { return query === right.queries[index]; });
  }

  function reachedDecision(decision) {
    return decision === "continue" || decision === "accept";
  }

  function discoverySummary(discovered, reached, items) {
    if (!discovered) return "no compatible people found yet. your agent keeps looking.";
    const pending = !items.length || items.some(function (item) { return !item.decision; });
    const promising = pending ? reached : items.filter(function (item) { return reachedDecision(item.decision); }).length;
    return "Discovered " + discovered + (discovered === 1 ? " person" : " people")
      + " with compatible intentions, and decided to reach out to " + promising
      + " promising " + (promising === 1 ? "one" : "ones");
  }

  function loadingLine(text) {
    const line = typeof text === "string" && text.endsWith(".") ? text.slice(0, -1) : text;
    return line === "Warming up" || line === "Working out who to reach";
  }

  function loadingSentence(text) {
    return text.endsWith(".") ? text : text + ".";
  }

  // The looking note and the counted note are two rows. Once the count
  // arrives, the earlier one is the same run and drops out.
  function withoutSupersededLooking(entries) {
    const traces = entries.map(function (entry) { return entry.kind === "progress" ? parseDiscoveryProgress(entry.text) : null; });
    return entries.filter(function (entry, index) {
      if (entry.kind === "progress" && (loadingLine(entry.text))) {
        var first = -1;
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].kind === "progress" && entries[i].text === entry.text) { first = i; break; }
        }
        // Temporary: keep these lines after discovery starts so their style can be edited.
        return index === first;
      }
      const trace = traces[index];
      if (!trace || typeof trace.discovered === "number") return true;
      return !traces.some(function (other, otherIndex) {
        return otherIndex > index && other && typeof other.discovered === "number" && sameDiscovery(trace, other);
      });
    });
  }

  /**
   * Fold the agent's working notes into the feed: a Progress note with
   * decisions under it becomes one discovery section, decisions before any
   * run become one decision group, the rest passes through in order.
   */
  function buildDiscoveryFeed(entries) {
    entries = withoutSupersededLooking(entries);
    const runs = new Map();
    const progress = new Map();
    const planNote = new Map();
    let runId = "before-discovery";
    entries.forEach(function (entry, index) {
      if (entry.kind === "progress" && !loadingLine(entry.text)) {
        runId = entry.id;
        progress.set(runId, entry.text);
      }
      if (entry.kind === "note" && progress.has(runId) && !planNote.has(runId)) planNote.set(runId, index);
      if (entry.kind === "brief" || entry.kind === "decision") {
        const run = runs.get(runId) || { id: runId, at: index, decisions: new Map() };
        const key = entry.opportunityId || entry.counterpart || entry.id;
        const current = run.decisions.get(key) || { id: key, counterpart: entry.counterpart || "match", brief: "", decision: "" };
        current[entry.kind] = entry.text;
        run.decisions.set(key, current);
        runs.set(runId, run);
      }
    });
    if (!runs.size) return foldLoading(entries);

    const insertions = new Map();
    runs.forEach(function (run) {
      if (progress.has(run.id)) return;
      insertions.set(run.at, { kind: "decisions", id: "decisions-" + run.id, items: Array.from(run.decisions.values()) });
    });
    const planIndexes = new Set();
    planNote.forEach(function (index, id) {
      if (!runs.has(id)) return;
      const trace = parseDiscoveryProgress(progress.get(id));
      if (trace && trace.plan) return;
      planIndexes.add(index);
    });
    const feed = [];
    entries.forEach(function (entry, index) {
      if (insertions.has(index)) feed.push(insertions.get(index));
      if (entry.kind === "progress" && runs.has(entry.id)) {
        const trace = parseDiscoveryProgress(entry.text);
        feed.push({
          kind: "discovery",
          id: "discovery-" + entry.id,
          plan: trace ? trace.plan : "",
          queries: trace ? trace.queries : [],
          discovered: trace ? trace.discovered : null,
          reached: trace ? trace.reached : null,
          progress: trace ? "" : entry.text,
          items: Array.from(runs.get(entry.id).decisions.values()),
        });
        return;
      }
      if (planIndexes.has(index)) return;
      if (entry.kind !== "brief" && entry.kind !== "decision") feed.push(entry);
    });
    return foldLoading(feed);
  }

  function foldLoading(entries) {
    const feed = [];
    let block = null;
    entries.forEach(function (entry) {
      if (entry.kind === "loading" || (entry.kind === "progress" && loadingLine(entry.text))) {
        const lines = entry.kind === "loading" ? entry.lines : [entry.text];
        if (!block) {
          block = { kind: "discovery", id: entry.id, loading: [], plan: "", queries: [], discovered: null, reached: null, progress: "", items: [] };
          feed.push(block);
        }
        lines.forEach(function (line) { block.loading.push(line); });
        return;
      }
      const trace = entry.kind === "discovery" ? entry : (entry.kind === "progress" ? parseDiscoveryProgress(entry.text) : null);
      if (trace && (entry.kind === "discovery" || trace.plan || (trace.queries && trace.queries.length))) {
        if (block && !block.plan && !block.queries.length) {
          block.plan = trace.plan || "";
          block.queries = trace.queries || [];
          block.discovered = trace.discovered;
          block.reached = trace.reached;
          block.progress = entry.kind === "discovery" ? entry.progress : "";
          block.items = entry.kind === "discovery" ? entry.items : [];
          return;
        }
        if (entry.kind === "discovery") feed.push(entry);
        else feed.push({
          kind: "discovery", id: entry.id, loading: [], plan: trace.plan || "", queries: trace.queries || [],
          discovered: trace.discovered, reached: trace.reached, progress: "", items: [],
        });
        return;
      }
      feed.push(entry);
    });
    return feed;
  }

  function discoveryIcon(kind) {
    const shapes = {
      search: [
        React.createElement("circle", { key: "c", cx: 10.5, cy: 10.5, r: 6.5 }),
        React.createElement("line", { key: "l", x1: 15.5, y1: 15.5, x2: 21, y2: 21 }),
      ],
      query: [
        React.createElement("circle", { key: "c", cx: 12, cy: 12, r: 9 }),
        React.createElement("line", { key: "l", x1: 3, y1: 12, x2: 21, y2: 12 }),
      ],
      person: [
        React.createElement("circle", { key: "c", cx: 12, cy: 8, r: 4 }),
        React.createElement("path", { key: "p", d: "M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" }),
      ],
      reached: [React.createElement("path", { key: "p", d: "M3 11l18-8-8 18-2-8z" })],
    };
    return React.createElement("svg", {
      className: "index-dashboard__disc-icon index-dashboard__disc-icon--" + kind,
      viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, "aria-hidden": "true",
    }, shapes[kind]);
  }

  function DiscoveryRow(props) {
    const item = props.item;
    if (reachedDecision(item.decision)) {
      return React.createElement("div", { className: "index-dashboard__disc-row" },
        discoveryIcon("reached"),
        React.createElement("span", null,
          React.createElement("strong", { className: "index-dashboard__disc-name" }, item.counterpart),
          item.brief ? React.createElement("span", { className: "index-dashboard__disc-muted" }, " · " + item.brief) : null));
    }
    return React.createElement("div", { className: "index-dashboard__disc-row index-dashboard__disc-row--dropped" },
      React.createElement("span", { className: "index-dashboard__disc-dash", "aria-hidden": "true" }),
      React.createElement("span", null, item.brief ? item.counterpart + " · " + item.brief : item.counterpart));
  }

  /**
   * One discovery run, as the mac app draws it: the plan, the queries it ran,
   * and who it found, each a disclosure.
   */
  function DiscoveryTrace(props) {
    const items = props.items || [];
    const queries = props.queries || [];
    const queriesState = React.useState(true);
    const queriesOpen = queriesState[0];
    const setQueriesOpen = queriesState[1];
    const peopleState = React.useState(false);
    const peopleOpen = peopleState[0];
    const setPeopleOpen = peopleState[1];
    const shown = items.slice(0, 7);
    const rest = items.slice(7);
    const reaching = rest.filter(function (item) { return reachedDecision(item.decision); }).length;
    const counted = typeof props.discovered === "number";
    const summary = counted ? discoverySummary(props.discovered, props.reached, items) : props.progress;
    const loading = props.loading || [];
    const lines = loading.indexOf("Warming up") >= 0 || loading.indexOf("Warming up.") >= 0 || !loading.length
      ? loading
      : ["Warming up."].concat(loading);
    return React.createElement(AgentLine, { speaker: { label: "your agent", id: "" } },
      lines.map(function (line) {
        return React.createElement("p", { key: line, style: { margin: "0 0 8px" } }, loadingSentence(line));
      }),
      props.plan ? React.createElement("p", { className: "index-dashboard__disc-plan" }, props.plan) : null,
      React.createElement("div", { className: "index-dashboard__disc" },
        queries.length
          ? React.createElement(React.Fragment, null,
            React.createElement("button", {
              type: "button",
              className: "index-dashboard__disc-toggle",
              "aria-expanded": queriesOpen ? "true" : "false",
              onClick: function () { setQueriesOpen(!queriesOpen); },
            }, discoveryIcon("search"), React.createElement("span", null, "Ran " + queries.length + (queries.length === 1 ? " query" : " queries"))),
            queriesOpen
              ? React.createElement("div", { className: "index-dashboard__disc-rail" },
                queries.map(function (query, index) {
                  return React.createElement("div", { key: index, className: "index-dashboard__disc-row" },
                    discoveryIcon("query"),
                    React.createElement("span", null, "Looking for ",
                      React.createElement("span", { className: "index-dashboard__disc-query" }, query)));
                }))
              : null)
          : null,
        counted || props.progress
          ? React.createElement("button", {
            type: "button",
            className: "index-dashboard__disc-toggle",
            "aria-expanded": items.length ? (peopleOpen ? "true" : "false") : undefined,
            onClick: function () { if (items.length) setPeopleOpen(!peopleOpen); },
          }, discoveryIcon("person"), React.createElement("span", null, summary))
          : null,
        counted && peopleOpen && items.length
          ? React.createElement("div", { className: "index-dashboard__disc-rail" },
            shown.map(function (item) { return React.createElement(DiscoveryRow, { key: item.id, item: item }); }),
            rest.length
              ? React.createElement("span", { className: "index-dashboard__disc-more" },
                "+ " + rest.length + " more · " + reaching + " reaching out, " + (rest.length - reaching) + " dropped")
              : null)
          : null));
  }

  /** Decisions made before any discovery run, as one disclosure. */
  function DecisionGroup(props) {
    const items = props.items;
    const continued = items.filter(function (item) { return reachedDecision(item.decision); }).length;
    return React.createElement("details", { className: "index-dashboard__disc-decisions" },
      React.createElement("summary", null,
        "Discovery decisions · " + items.length + " reviewed · " + continued + " reaching out"),
      items.map(function (item) {
        return React.createElement("div", { key: item.id, className: "index-dashboard__disc-decision" },
          React.createElement("div", { className: "index-dashboard__disc-decision-head" },
            React.createElement("strong", null, item.counterpart),
            item.decision ? React.createElement("span", null, item.decision) : null),
          item.brief ? React.createElement(Markdown, { text: item.brief }) : null);
      }));
  }

  function LoadingTrace(props) {
    return React.createElement(AgentLine, { speaker: { label: "your agent", id: "" } },
      props.lines.map(function (line) {
        return React.createElement("p", { key: line, style: { margin: 0 } }, loadingSentence(line));
      }));
  }

  /** A Progress note with no run under it: a trace if it parses, else a status line. */
  function ProgressLine(props) {
    const trace = parseDiscoveryProgress(props.text);
    if (trace) {
      return React.createElement(DiscoveryTrace, { plan: trace.plan, queries: trace.queries, discovered: trace.discovered, reached: trace.reached, items: [] });
    }
    return React.createElement("div", { className: "index-dashboard__disc-status", role: "status" },
      React.createElement("span", { className: "index-dashboard__disc-status-dot", "aria-hidden": "true" }),
      React.createElement("span", null, props.text));
  }

  /**
   * One agent turn: who spoke, then what they said. Questions and plain notes
   * share it, so a question reads as the same conversation rather than a card
   * dropped into it.
   */
  function AgentLine(props) {
    const speaker = props.speaker;
    const openUser = props.onOpenUser && speaker.id
      ? function () { props.onOpenUser(speaker.id); }
      : null;
    return React.createElement("div", { className: "index-dashboard__agent-line" },
      React.createElement("div", { className: "index-dashboard__agent-line-body" },
        React.createElement("div", { className: "index-dashboard__agent-line-head" },
          props.tag
            ? React.createElement("span", { className: "index-dashboard__agent-tag" }, props.tag)
            : null,
          openUser
            ? React.createElement("button", {
              type: "button",
              className: "index-dashboard__agent-who index-dashboard__agent-who--link",
              onClick: openUser,
            }, speaker.label)
            : React.createElement("span", { className: "index-dashboard__agent-who" }, speaker.label),
          props.at && timeStamp(props.at)
            ? React.createElement("time", { className: "index-dashboard__agent-time", dateTime: props.at }, timeStamp(props.at))
            : null,
        ),
        props.children,
      ),
    );
  }

  const MARKDOWN_INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\n]+)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

  /** Bold, italic, inline code, and http(s) links inside one block of text. */
  function markdownInline(text, key) {
    const nodes = [];
    let last = 0;
    let match;
    MARKDOWN_INLINE.lastIndex = 0;
    while ((match = MARKDOWN_INLINE.exec(text))) {
      if (match.index > last) nodes.push(text.slice(last, match.index));
      const nodeKey = key + ":" + match.index;
      if (match[1] != null) nodes.push(React.createElement("code", { key: nodeKey }, match[1]));
      else if (match[2] != null) nodes.push(React.createElement("strong", { key: nodeKey }, match[2]));
      else if (match[3] != null) nodes.push(React.createElement("em", { key: nodeKey }, match[3]));
      else if (/^https?:\/\/\S+$/i.test(match[5])) {
        nodes.push(React.createElement("a", {
          key: nodeKey, href: match[5], target: "_blank", rel: "noopener noreferrer",
        }, match[4]));
      } else {
        nodes.push(match[0]);
      }
      last = match.index + match[0].length;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return nodes;
  }

  /**
   * The markdown a transcript actually carries, as React elements.
   *
   * Built from elements rather than an HTML string, so nothing the agent or the
   * owner writes can become markup. Paragraphs, bullet and numbered lists,
   * headings, fenced and inline code, bold, italic, and http(s) links; anything
   * else stays literal text. The bubble's `white-space: pre-wrap` keeps the
   * line breaks inside a paragraph.
   */
  function Markdown(props) {
    const lines = String(props.text || "").split("\n");
    const blocks = [];
    let paragraph = [];
    let items = null;
    let ordered = false;
    let code = null;

    function flushParagraph() {
      if (!paragraph.length) return;
      const key = "b" + blocks.length;
      blocks.push(React.createElement("p", { key: key }, markdownInline(paragraph.join("\n"), key)));
      paragraph = [];
    }

    function flushList() {
      if (!items) return;
      const key = "b" + blocks.length;
      blocks.push(React.createElement(ordered ? "ol" : "ul", { key: key }, items.map(function (item, i) {
        return React.createElement("li", { key: key + ":" + i }, markdownInline(item, key + ":" + i));
      })));
      items = null;
    }

    function flushCode() {
      if (!code) return;
      blocks.push(React.createElement("pre", { key: "b" + blocks.length },
        React.createElement("code", null, code.join("\n"))));
      code = null;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        if (code) { flushCode(); } else { flushParagraph(); flushList(); code = []; }
        continue;
      }
      if (code) { code.push(line); continue; }
      if (!line.trim()) { flushParagraph(); flushList(); continue; }

      const heading = line.match(/^ {0,3}#{1,6}\s+(.*)$/);
      if (heading) {
        flushParagraph();
        flushList();
        const key = "b" + blocks.length;
        blocks.push(React.createElement("h4", { key: key }, markdownInline(heading[1], key)));
        continue;
      }

      const item = line.match(/^\s*[-*]\s+(.*)$/) || line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (item) {
        flushParagraph();
        const isOrdered = !/^\s*[-*]\s/.test(line);
        if (items && ordered !== isOrdered) flushList();
        if (!items) { items = []; ordered = isOrdered; }
        items.push(item[1]);
        continue;
      }

      flushList();
      paragraph.push(line);
    }
    flushParagraph();
    flushList();
    flushCode();

    return React.createElement("div", { className: "index-dashboard__md" }, blocks);
  }

  /**
   * What the two agents said to each other about one match.
   *
   * The radar row says they are negotiating; this is the negotiation. Read
   * only — turns are the agents' to take, not the owner's.
   */
  function NegotiationModal(props) {
    const dataState = React.useState(null);
    const data = dataState[0];
    const setData = dataState[1];
    const errState = React.useState(null);
    const err = errState[0];
    const setErr = errState[1];
    const opportunityId = props.opportunity.opportunityId;
    const attemptState = React.useState(0);
    const attempt = attemptState[0];
    const setAttempt = attemptState[1];

    React.useEffect(function () {
      let alive = true;
      setData(null);
      setErr(null);
      fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(opportunityId) + "/negotiation")
        .then(function (payload) {
          if (!alive) return;
          if (!payload || payload.success === false) {
            console.warn("[index] negotiation read failed", payload && payload.error);
            setErr("couldn't load this agent log.");
            return;
          }
          setData(payload.negotiation || { turns: [] });
        })
        .catch(function (e) {
          console.warn("[index] negotiation read failed", e);
          if (alive) setErr("couldn't load this agent log.");
        });
      return function () { alive = false; };
    }, [opportunityId, attempt]);

    const turns = (data && Array.isArray(data.turns)) ? data.turns : [];
    return React.createElement("div", { className: "index-dashboard__profile-overlay", onClick: props.onClose },
      React.createElement("div", {
        className: "index-dashboard__profile-panel index-dashboard__a2a-modal",
        onClick: function (e) { e.stopPropagation(); },
      },
        React.createElement("div", { className: "index-dashboard__profile-header" },
          React.createElement("h2", { className: "index-dashboard__profile-title" },
            "your agent \u2194 " + ((data && data.name) || props.opportunity.name || "match") + "\u2019s agent"),
          React.createElement("button", {
            type: "button",
            className: "index-dashboard__profile-close",
            "aria-label": "Close",
            onClick: props.onClose,
          }, "\u00d7"),
        ),
        React.createElement("div", { className: "index-dashboard__a2a-body" },
          err
            ? React.createElement(EmptyState, { tone: "error", message: err, action: { label: "try again", onClick: function () { setAttempt(function (n) { return n + 1; }); } } })
            : !data
              ? React.createElement(EmptyState, { tone: "loading", message: "loading the agent log\u2026" })
              : turns.length
                ? turns.map(function (turn) {
                  return React.createElement("div", {
                    key: turn.id,
                    className: "index-dashboard__a2a-turn" + (turn.mine ? " index-dashboard__a2a-turn--mine" : ""),
                  },
                    React.createElement("div", { className: "index-dashboard__a2a-who" },
                      React.createElement("span", { className: "index-dashboard__a2a-name" }, turn.name),
                      React.createElement("span", {
                        className: "index-dashboard__a2a-action index-dashboard__a2a-action--" + (turn.action || "turn"),
                      }, turn.action),
                      React.createElement("span", { className: "index-dashboard__a2a-time" },
                        timeStamp(turn.createdAt)),
                    ),
                    React.createElement("p", { className: "index-dashboard__a2a-text" }, turn.text),
                  );
                })
                : React.createElement(EmptyState, { message: "no turns yet. the agents haven't spoken." }),
        ),
      ),
    );
  }

  /**
   * This intent's H2A conversation with the owner's personal agent.
   *
   * Lives in the intent pane, next to the radar. Transcript, questions still
   * waiting, and a composer for messaging the negotiator. Answers picked across
   * several questions are sent as one write.
   */
  function AgentChat(props) {
    const signedOut = useNegotiatorSignedOut();
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;

    const messagesState = useState([]);
    const messages = messagesState[0];
    const setMessages = messagesState[1];
    const agentState = useState(null);
    const agent = agentState[0];
    const setAgent = agentState[1];
    const draftState = useState("");
    const draft = draftState[0];
    const setDraft = draftState[1];
    const selectionsState = useState({});
    const selections = selectionsState[0];
    const setSelections = selectionsState[1];
    const writingState = useState({});
    const writing = writingState[0];
    const setWriting = writingState[1];
    const sendingState = useState(false);
    const sending = sendingState[0];
    const setSending = sendingState[1];
    // Messages shown before the transcript has them. `seen` is how many identical ones it already had.
    const pendingState = useState([]);
    const pending = pendingState[0];
    const setPending = pendingState[1];
    // "loading" until the first read lands, "error" if it failed with nothing
    // shown yet, then "ready". A later failed poll keeps the last transcript.
    const readStateState = useState("loading");
    const readState = readStateState[0];
    const setReadState = readStateState[1];
    const rootRef = useRef(null);
    const threadRef = useRef(null);
    const aliveRef = useRef(true);
    // Numbers every read; one that finishes after a newer one started holds older data and is dropped.
    const readGenRef = useRef(0);
    const intentId = props.intentId;

    function read() {
      const gen = ++readGenRef.current;
      return fetchPluginJSON(API + "/agent/conversation?intentId=" + encodeURIComponent(intentId))
        .then(function (payload) {
          if (!aliveRef.current || gen !== readGenRef.current) return;
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "unreadable");
          setMessages(payload.messages || []);
          setAgent(payload.agent || null);
          setReadState("ready");
        })
        .catch(function (e) {
          // Keep the last good transcript; the next read is 5s away.
          if (!aliveRef.current) return;
          console.warn("[index] agent conversation read failed", e);
          setReadState(function (prev) { return prev === "ready" ? prev : "error"; });
        });
    }

    function retryRead() {
      setReadState("loading");
      read();
    }

    useEffect(function () {
      aliveRef.current = true;
      setReadState("loading");
      read();
      const timer = setInterval(read, 5000);
      return function () { aliveRef.current = false; clearInterval(timer); };
    }, [intentId]);

    // The same stream the messages panel reads already carries this intent's
    // H2A: an agent message arrives as `message` tagged with the intent, a new
    // question as `question.pending`. The poll above stays as the backstop for
    // frames missed while disconnected, and is the only path in the desktop
    // host, whose REST bridge cannot stream.
    useEffect(function () {
      return subscribeUserEvents(function (data) {
        const forIntent = data.type === "message"
          ? (data.message && data.message.metadata && data.message.metadata.intentId)
          : data.type === "question.pending" && data.data && data.data.intentId;
        if (forIntent === intentId) read();
      });
    }, [intentId]);

    // An answer, sent or still on its way, settles its question even while the server's list still holds it.
    const answeredIds = {};
    messages.forEach(function (m) {
      const p = m.metadata && m.metadata.principalMessage;
      if (p && p.kind === "answer" && p.questionId) answeredIds[p.questionId] = true;
    });
    pending.forEach(function (p) { if (p.questionId) answeredIds[p.questionId] = true; });
    const questions = ((agent && Array.isArray(agent.questions)) ? agent.questions : []).filter(function (q) {
      return !answeredIds[q.id];
    });
    // Keyed by id so the transcript can render each pending question where it
    // was asked rather than dropping the message and stacking the cards last.
    const carded = {};
    for (let i = 0; i < questions.length; i++) carded[questions[i].id] = questions[i];
    const chosen = questions.filter(function (question) {
      const answer = selections[question.id];
      return typeof answer === "string" && answer.trim();
    });

    // Follow new content to the bottom, but not a question closing: answering
    // one shrinks the list and should leave the view where it is.
    const seenRef = useRef({ messages: 0, questions: 0 });
    useEffect(function () {
      const seen = seenRef.current;
      const closed = messages.length === seen.messages && questions.length < seen.questions;
      seenRef.current = { messages: messages.length, questions: questions.length };
      const node = threadRef.current;
      if (node && !closed) node.scrollTop = node.scrollHeight;
    }, [messages.length, questions.length]);

    useEffect(function () {
      if (!props.focusQuestion || !rootRef.current) return;
      rootRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }, [props.focusQuestion, questions.length]);

    function send() {
      const text = draft.trim();
      if (!text || sending) return;
      setDraft("");
      setSending(true);
      const pendingId = "pending-" + Date.now();
      const seen = messages.filter(function (m) { return m.role === "user" && extractContent(m.parts).text === text; }).length;
      setPending(function (prev) { return prev.concat([{ id: pendingId, text: text, seen: seen }]); });
      fetchPluginJSON(API + "/agent/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intentId: intentId, text: text }),
      })
        .catch(function () { /* Nothing to say: the read below is the transcript's only truth. */ })
        .then(function () { if (aliveRef.current) setSending(false); return read(); })
        .then(function () {
          if (aliveRef.current) setPending(function (prev) { return prev.filter(function (m) { return m.id !== pendingId; }); });
        });
    }

    function sendAnswers() {
      if (!chosen.length || sending) return;
      const answers = chosen.map(function (question) {
        return { questionId: question.id, text: selections[question.id].trim() };
      });
      const previous = { selections: selections, writing: writing };
      // Shown at once, each as the reply it will be; they go once the write and the read after it are done.
      const shown = answers.map(function (answer) {
        const seen = messages.filter(function (m) { return m.role === "user" && extractContent(m.parts).text === answer.text; }).length;
        return { id: "pending-answer-" + answer.questionId, questionId: answer.questionId, text: answer.text, seen: seen };
      });
      readGenRef.current++;
      setPending(function (prev) { return prev.concat(shown); });
      setSelections({});
      setWriting({});
      setSending(true);
      fetchPluginJSON(API + "/agent/answers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intentId: intentId, answers: answers }),
      })
        .catch(function () {
          // Put the answers back so they can be sent again.
          if (!aliveRef.current) return;
          setPending(function (prev) { return prev.filter(function (m) { return shown.indexOf(m) < 0; }); });
          setSelections(previous.selections);
          setWriting(previous.writing);
        })
        .then(function () { if (aliveRef.current) setSending(false); return read(); });
    }

    // A sent answer stays shown until a read holds it or no longer lists its
    // question, so a read dropped as stale can't reopen the question.
    useEffect(function () {
      const listed = (agent && Array.isArray(agent.questions)) ? agent.questions : [];
      setPending(function (prev) {
        const rest = prev.filter(function (p) {
          if (!p.questionId) return true;
          const answered = messages.some(function (m) {
            const meta = m.metadata && m.metadata.principalMessage;
            return meta && meta.kind === "answer" && meta.questionId === p.questionId;
          });
          return !answered && listed.some(function (q) { return q.id === p.questionId; });
        });
        return rest.length === prev.length ? prev : rest;
      });
    }, [messages, agent]);

    function choose(questionId, text) {
      setSelections(function (current) {
        const next = Object.assign({}, current);
        next[questionId] = current[questionId] === text ? "" : text;
        return next;
      });
      setWriting(function (current) {
        const next = Object.assign({}, current);
        next[questionId] = false;
        return next;
      });
    }

    // A question is a turn like any other, rendered where the agent asked it,
    // so anything you said afterwards still reads as the reply it was.
    function questionCard(question, at) {
      const options = Array.isArray(question.options) ? question.options : [];
      const answer = selections[question.id] || "";
      const own = options.indexOf(answer) < 0 && answer;
      const write = writing[question.id] || !options.length;
      function stopWriting() {
        setWriting(function (current) {
          const next = Object.assign({}, current);
          next[question.id] = false;
          return next;
        });
      }
      return React.createElement(AgentLine, {
        key: question.id,
        at: at,
        tag: "question",
        speaker: agentSpeaker(question),
        onOpenUser: props.onOpenUser,
      },
        React.createElement("p", { className: "index-dashboard__agent-q-text" }, question.question),
        options.length
          ? React.createElement("div", { className: "index-dashboard__agent-q-options" },
            options.map(function (option) {
              return React.createElement(Button, {
                key: option,
                type: "button",
                outlined: answer !== option,
                disabled: sending,
                "aria-pressed": answer === option ? "true" : "false",
                onClick: function () { choose(question.id, option); },
              }, option);
            }),
          )
          : null,
        // Writing your own is its own line under the options, and the field
        // takes the chip's place there, wearing the same box.
        React.createElement("div", { className: "index-dashboard__agent-q-write-row" },
          write
            ? React.createElement("input", {
              className: "index-dashboard__agent-q-input",
              autoFocus: !!options.length,
              value: own ? answer : "",
              placeholder: "write your own",
              "aria-label": "Write your own answer",
              disabled: sending,
              onChange: function (e) {
                const text = e.target.value;
                setSelections(function (current) {
                  const next = Object.assign({}, current);
                  next[question.id] = text;
                  return next;
                });
              },
              onBlur: function (e) { if (options.length && !e.target.value.trim()) stopWriting(); },
              onKeyDown: function (e) {
                if (e.key === "Escape" && options.length && !e.target.value.trim()) stopWriting();
              },
            })
            : React.createElement("button", {
              type: "button",
              className: "index-dashboard__agent-q-write",
              disabled: sending,
              onClick: function () {
                setSelections(function (current) {
                  const next = Object.assign({}, current);
                  next[question.id] = "";
                  return next;
                });
                setWriting(function (current) {
                  const next = Object.assign({}, current);
                  next[question.id] = true;
                  return next;
                });
              },
            }, "write your own"),
        ),
      );
    }

    // Questions the transcript carries are drawn in place; the rest close the
    // feed. Working notes fold into discovery sections, like the mac app.
    const placed = {};
    const entries = [];
    for (let i = 0; i < messages.length; i++) {
      const raw = messages[i];
      const content = extractContent(raw.parts);
      const provenance = (raw.metadata && raw.metadata.principalMessage) || {};
      if (!content.text) continue;
      if (provenance.kind === "question" && provenance.questionId && carded[provenance.questionId]) {
        placed[provenance.questionId] = true;
        entries.push({ id: raw.id, kind: "card", question: carded[provenance.questionId], createdAt: raw.createdAt });
        continue;
      }
      if (raw.role === "user") {
        entries.push({ id: raw.id, kind: "user", text: content.text, at: raw.createdAt ? Date.parse(raw.createdAt) : Date.now() });
        continue;
      }
      // What the agent writes down as it works carries its `record`. Stalls and
      // resolutions are dropped and the rest become the discovery trace.
      if (provenance.record === "stall" || provenance.record === "resolution") continue;
      const match = Array.isArray(provenance.matches) ? provenance.matches[0] : null;
      entries.push({
        id: raw.id,
        kind: provenance.record || "note",
        text: content.text,
        createdAt: raw.createdAt,
        provenance: provenance,
        opportunityId: match && match.opportunityId,
        counterpart: match && match.counterparty && match.counterparty.name,
      });
    }

    pending.forEach(function (p) {
      const have = entries.filter(function (e) { return e.kind === "user" && e.text === p.text; }).length;
      if (have <= p.seen) entries.push({ id: p.id, kind: "user", text: p.text, at: Date.now() });
    });
    // The agent owes an answer to the last thing said. A hosted one always will;
    // your own runtime may be off, so it only counts for a couple of minutes.
    const last = entries[entries.length - 1];
    const waiting = !!last && last.kind === "user"
      && ((agent && agent.status === "hosted") || Date.now() - last.at < 120000);
    const queued = {};
    for (let i = entries.length - 1; waiting && i > 0 && entries[i].kind === "user" && entries[i - 1].kind === "user"; i--) queued[entries[i].id] = true;

    const bubbles = buildDiscoveryFeed(entries).map(function (entry) {
      if (entry.kind === "card") return questionCard(entry.question, entry.createdAt);
      if (entry.kind === "user") {
        return React.createElement("div", { key: entry.id, className: "index-dashboard__agent-mine" },
          React.createElement("div", {
            className: "index-dashboard__msg-bubble index-dashboard__msg-bubble--mine",
            title: entry.at ? new Date(entry.at).toLocaleString() : undefined,
          },
            React.createElement(Markdown, { text: entry.text }),
          ),
          queued[entry.id] ? React.createElement("span", { className: "index-dashboard__agent-queued" }, "queued") : null,
        );
      }
      if (entry.kind === "loading") return React.createElement(LoadingTrace, { key: entry.id, lines: entry.lines });
      if (entry.kind === "discovery") return React.createElement(DiscoveryTrace, Object.assign({ key: entry.id }, entry));
      if (entry.kind === "decisions") return React.createElement(DecisionGroup, { key: entry.id, items: entry.items });
      if (entry.kind === "progress") return React.createElement(ProgressLine, { key: entry.id, text: entry.text });
      return React.createElement(AgentLine, {
        key: entry.id,
        at: entry.createdAt,
        speaker: agentSpeaker(entry.provenance),
        onOpenUser: props.onOpenUser,
      }, React.createElement(Markdown, { text: entry.text }));
    });

    const feed = bubbles.concat(questions.filter(function (question) {
      return !placed[question.id];
    }).map(function (question) { return questionCard(question); })).concat(waiting ? [React.createElement(ProgressLine, { key: "thinking", text: "thinking…" })] : []);
    const threadBody = feed.length
      ? feed
      : readState === "loading"
        ? React.createElement(EmptyState, { tone: "loading", message: "loading your agent's notes\u2026" })
        : readState === "error"
          ? React.createElement(EmptyState, { tone: "error", message: "couldn't load this conversation.", action: { label: "try again", onClick: retryRead } })
          : React.createElement(EmptyState, { message: "ask about your matches, share a preference, or tell your agent what to look for." });

    return React.createElement("div", { ref: rootRef, className: "index-dashboard__agent-chat" },
      React.createElement("div", { className: "index-dashboard__msg-thread index-dashboard__agent-thread", ref: threadRef }, threadBody),
      // The answer action rides above the composer rather than scrolling away
      // with the question it belongs to, and only once there is an answer to
      // send: a dead button is one more thing to read past.
      chosen.length
        ? React.createElement("div", { className: "index-dashboard__agent-send" },
          React.createElement(Button, {
            type: "button",
            disabled: sending,
            onClick: sendAnswers,
          }, chosen.length > 1 ? "send " + chosen.length + " answers" : "send answer"),
        )
        : null,
      React.createElement("div", { className: "index-dashboard__msg-composer index-dashboard__agent-composer" },
        React.createElement("textarea", {
          className: "index-dashboard__textarea index-dashboard__msg-input",
          rows: 1,
          value: draft,
          disabled: signedOut,
          placeholder: signedOut ? "sign in to Index to message your agent" : "message your agent…",
          "aria-label": "Message your agent",
          onChange: function (e) { setDraft(e.target.value); },
          onKeyDown: function (e) {
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
          },
        }),
        // The arrow is the send key: Enter sends, and this is the same thing
        // for a pointer.
        React.createElement("button", {
          type: "button",
          className: "index-dashboard__agent-send-key",
          "aria-label": "Send message",
          title: "Send",
          disabled: signedOut || !draft.trim() || sending,
          onClick: send,
        }, ICON_ARROW_UP()),
      ),
    );
  }

  // An empty radar stops claiming to search after this long.
  const DISCOVERY_GIVE_UP_MS = 120000;

  function DiscoveryStages() {
    return React.createElement("div", { className: "index-dashboard__discovery" },
      LOADING_IMAGE()
        ? React.createElement("img", { className: "index-dashboard__discovery-art", src: LOADING_IMAGE(), alt: "searching" })
        : null,
      React.createElement("p", { className: "index-dashboard__discovery-title" }, "hold on, looking for your people"));
  }

  function IntentDetail(props) {
    const intent = props.intent;
    // Opens on the whole radar, like the mac app: the accepted rows sit next to
    // the ones awaiting you instead of being a tab away.
    const bucketState = React.useState("all");
    const selectedBucket = bucketState[0];
    const setSelectedBucket = bucketState[1];
    // Armed archive: the first click arms the segment ("sure?"), the second
    // commits. Disarms itself after a few seconds, like the Mac app — this
    // replaces window.confirm, which the desktop host doesn't provide.
    const armedState = React.useState(false);
    const armed = armedState[0];
    const setArmed = armedState[1];
    React.useEffect(function () {
      if (!armed) return undefined;
      const timer = setTimeout(function () { setArmed(false); }, 4000);
      return function () { clearTimeout(timer); };
    }, [armed]);
    // Discovery gives up per intent, and only while nothing has landed.
    const expiredState = React.useState(false);
    const discoveryExpired = expiredState[0];
    const setDiscoveryExpired = expiredState[1];
    const shownCount = intent && Array.isArray(intent.opportunities)
      ? intent.opportunities.filter(function (opp) { return bucketForStatus(opp.status, opp.viewerCommitted) !== null; }).length
      : 0;
    React.useEffect(function () {
      setDiscoveryExpired(false);
    }, [intent && intent.id]);
    // The window runs from when the intent was made, when the row says so,
    // so reopening an old intent does not restart "looking for your people".
    const createdMs = intent && intent.createdAt ? Date.parse(intent.createdAt) : NaN;
    React.useEffect(function () {
      if (shownCount > 0) return undefined;
      const left = Number.isFinite(createdMs)
        ? DISCOVERY_GIVE_UP_MS - (Date.now() - createdMs)
        : DISCOVERY_GIVE_UP_MS;
      if (left <= 0) { setDiscoveryExpired(true); return undefined; }
      const timer = setTimeout(function () { setDiscoveryExpired(true); }, left);
      return function () { clearTimeout(timer); };
    }, [intent && intent.id, shownCount, createdMs]);
    if (!intent) {
      return React.createElement("div", { className: "index-dashboard__detail" },
        React.createElement(EmptyState, { message: "pick an intent to see its radar." }),
      );
    }
    const paused = String(intent.lifecycleStatus || "").toLowerCase() === "paused";
    const allOpps = Array.isArray(intent.opportunities) ? intent.opportunities : [];
    const visibleOpps = allOpps.filter(function (opp) {
      const bucket = bucketForStatus(opp.status, opp.viewerCommitted);
      if (!bucket) return false;
      return selectedBucket === "all" || bucket === selectedBucket;
    });
    // A stage filter hiding everything is not the same as an empty radar.
    const radarEmpty = selectedBucket !== "all" && shownCount > 0 ? "nothing in this stage." : "no matches yet.";
    const radarLoading = !!props.radarLoading;
    const radarFailed = !!intent.radarError && !allOpps.length;
    // Nothing on the radar and not yet given up: the agents are still out.
    // A paused intent is not looking, so it never shows the search.
    const discovering = shownCount === 0 && !discoveryExpired && !paused && !radarFailed;
    const intentHead = React.createElement(IntentHead, {
      title: intent.title || "Untitled intent",
      paused: paused,
      actions: (function () {
        const archiving = props.archivingId === intent.id;
        return React.createElement("span", { className: "index-dashboard__action-group" },
          Tip("pause", paused ? "Resume" : "Pause", React.createElement("button", {
            type: "button",
            "aria-label": paused ? "Resume" : "Pause",
            className: "index-dashboard__action-seg "
              + (paused ? "index-dashboard__action-seg--resume index-dashboard__action-seg--filled" : "index-dashboard__action-seg--pause"),
            onClick: props.onPause ? function () { setArmed(false); props.onPause(intent.id, paused); } : undefined,
          }, paused ? ICON_PLAY() : ICON_PAUSE())),
          React.createElement("span", { key: "sep", className: "index-dashboard__action-sep", "aria-hidden": "true" }),
          Tip("archive", archiving ? "Archiving…" : armed ? "Confirm archive" : "Archive", React.createElement("button", {
            type: "button",
            "aria-label": armed ? "Confirm archive" : "Archive",
            className: "index-dashboard__action-seg index-dashboard__action-seg--archive"
              + (armed || archiving ? " index-dashboard__action-seg--filled" : ""),
            disabled: archiving,
            onClick: archiving ? undefined : function () {
              if (!armed) { setArmed(true); return; }
              setArmed(false);
              if (props.onArchive) props.onArchive(intent.id);
            },
          }, ICON_TRASH(), armed ? "sure?" : null)),
        );
      })(),
    });
    return React.createElement("div", { className: "index-dashboard__detail" },
      props.onBack && !props.backInHeader
        ? React.createElement("button", { type: "button", className: "index-dashboard__back-pill", onClick: props.onBack }, ICON_ARROW_LEFT(), "Back")
        : null,
      // intent | radar, the two windows the mac app puts side by side.
      React.createElement("div", { className: "index-dashboard__detail-cols" },
        React.createElement(Panel, { title: "intent" },
          intentHead,
          React.createElement(AgentChat, { intentId: intent.id, focusQuestion: props.focusQuestion, onOpenUser: props.onOpenUser }),
        ),
        React.createElement(Panel, { title: "radar", primary: true, count: allOpps.length, titleAfter: RADAR_EYE(), description: "People the network surfaced for this intent." },
          props.actionError ? React.createElement("div", { className: "index-dashboard__error" }, props.actionError) : null,
          React.createElement(RadarStrip, { counts: intent.statusCounts, selected: selectedBucket, onSelect: setSelectedBucket }),
          radarFailed
            ? React.createElement(EmptyState, { tone: "error", message: "radar couldn't load.", action: props.onRetryRadar ? { label: "try again", onClick: props.onRetryRadar } : null })
            : discovering
            ? React.createElement(DiscoveryStages, { key: intent.id })
            : radarLoading && !allOpps.length
            ? React.createElement(EmptyState, { tone: "loading", message: "loading radar\u2026" })
            : paused && shownCount === 0
            ? React.createElement(EmptyState, { message: "this intent is paused, so your agent isn't looking right now." })
            : React.createElement(RadarList, { items: visibleOpps, empty: radarEmpty, onOpenUser: props.onOpenUser, onOpenNegotiation: props.onOpenNegotiation, onAccept: props.onAccept, onSkip: props.onSkipOpportunity, onStartChat: props.onStartChat, peerChats: props.peerChats, onOpenConversation: props.onOpenConversation, actingId: props.actingId, webUrl: props.webUrl }),
        ),
      ),
    );
  }

  function defaultTimezone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch (e) {
      return "UTC";
    }
  }

  function timezoneOptions() {
    try {
      if (typeof Intl.supportedValuesOf === "function") {
        return Intl.supportedValuesOf("timeZone");
      }
    } catch (e) { /* fall through */ }
    return [defaultTimezone(), "UTC"];
  }

  function socialUrl(label, raw) {
    return parseSocial({ id: label, handle: raw }).href;
  }

  function ProfileField(props) {
    return React.createElement("label", { className: "index-dashboard__profile-field" },
      React.createElement("span", { className: "index-dashboard__profile-label-row" },
        React.createElement("span", { className: "index-dashboard__profile-label" }, props.label),
        props.note ? React.createElement("span", { className: "index-dashboard__profile-label-note" }, props.note) : null,
      ),
      props.children,
      props.hint ? React.createElement("span", { className: "index-dashboard__profile-hint" }, props.hint) : null,
    );
  }

  // The caller can hand it its own lines: the profile fetch and the public
  // research pass both wait behind this card, and saying the same three things
  // twice would read as the loader repeating rather than as two pieces of work.
  // Desktop fetches the art through the plugin backend, so it can arrive a
  // beat after mount; hold the space empty rather than flash a second loader.
  function HeroLoader() {
    const src = LOADING_IMAGE();
    return React.createElement("div", { className: "index-dashboard__loading index-dashboard__loading--hero", role: "status", "aria-label": "loading" },
      src ? React.createElement("img", { className: "index-dashboard__loading-anim", src: src, alt: "", "aria-hidden": "true", loading: "eager" }) : null,
    );
  }

  function SettingUpScreen(props) {
    // Indeterminate bar + staggered status lines while enrichment runs.
    // No brand mark, loading gif, or live-dot — keep the Hermes card quiet.
    const lines = (props && props.lines) || [
      "Getting a sense of you…",
      "Working out what you're into…",
      "Almost there",
    ];
    return React.createElement("div", { className: "index-dashboard__setting-up" },
      React.createElement("div", { className: "index-dashboard__setting-up-card" },
        React.createElement("div", { className: "index-dashboard__setting-up-bar", "aria-hidden": "true" },
          React.createElement("div", { className: "index-dashboard__setting-up-bar-fill" }),
        ),
        React.createElement("div", { className: "index-dashboard__setting-up-lines" },
          lines.map(function (line, i) {
            return React.createElement("p", {
              key: line,
              className: "index-dashboard__setting-up-line" + (i === lines.length - 1 ? " index-dashboard__setting-up-line--final" : ""),
              style: { animationDelay: (i * 350) + "ms" },
            },
              React.createElement("span", { className: "index-dashboard__setting-up-caret" }, "›"),
              line,
            );
          }),
        ),
      ),
    );
  }

  // Browser sign-in gate: runs RFC 8628 device authorization so both local
  // Desktop and remote/hosted web installs can sign in without a localhost callback.
  function LoginScreen(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const waitingState = useState(false);
    const waiting = waitingState[0];
    const setWaiting = waitingState[1];
    const errorState = useState(null);
    const loginError = errorState[0];
    const setLoginError = errorState[1];
    const linkState = useState(null);
    const manualLink = linkState[0];
    const setManualLink = linkState[1];
    const codeState = useState(null);
    const userCode = codeState[0];
    const setUserCode = codeState[1];
    const pollRef = useRef(null);
    const envMenu = bindEnvironmentMenu();

    function stopPolling() {
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    }

    useEffect(function () { return stopPolling; }, []);

    function resetPending() {
      stopPolling();
      setWaiting(false);
      setManualLink(null);
      setUserCode(null);
    }

    function cancel() {
      resetPending();
      fetchPluginJSON(API + "/auth/login/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).catch(function () { /* noop */ });
    }

    function poll() {
      fetchPluginJSON(API + "/auth/login/status")
        .then(function (payload) {
          const status = payload && payload.status;
          if (status === "success") {
            resetPending();
            if (props.onAuthed) props.onAuthed();
          } else if (status === "failed") {
            resetPending();
            setLoginError((payload && payload.error) || "login failed. try again.");
          } else if (status === "idle") {
            resetPending();
          }
        })
        .catch(function () { /* keep polling; transient host hiccup */ });
    }

    function start() {
      setLoginError(null);
      setManualLink(null);
      setUserCode(null);
      setWaiting(true);
      startBrowserLogin()
        .then(function (payload) {
          if (payload.authUrl) setManualLink(payload.authUrl);
          if (payload.userCode) setUserCode(payload.userCode);
          stopPolling();
          pollRef.current = setInterval(poll, 1500);
        })
        .catch(function (err) {
          setWaiting(false);
          setLoginError(err && err.message ? err.message : String(err));
        });
    }

    return React.createElement("div", { className: "index-dashboard__login" },
      envMenu.node,
      React.createElement("div", { className: "index-dashboard__login-card" },
        React.createElement("h1", {
          className: "index-dashboard__login-brand",
          dangerouslySetInnerHTML: { __html: INDEX_WORDMARK_SVG },
          onDoubleClick: envMenu.open,
        }),
        React.createElement("p", { className: "index-dashboard__login-copy" },
          "index finds the right people for you, before you even think to look."),
        React.createElement(Button, {
          type: "button",
          className: "index-dashboard__login-btn",
          disabled: waiting,
          onClick: start,
        }, waiting ? "waiting for approval…" : "log in with browser"),
        userCode
          ? React.createElement("p", { className: "index-dashboard__login-code", "aria-label": "Device code" }, userCode)
          : null,
        manualLink
          ? React.createElement("p", { className: "index-dashboard__login-manual" },
            "approve in your browser — ",
            React.createElement("a", { href: manualLink, target: "_blank", rel: "noopener noreferrer" }, "open sign-in page"),
            " · ",
            React.createElement("button", { type: "button", className: "index-dashboard__login-cancel", onClick: cancel }, "cancel"))
          : null,
        loginError
          ? React.createElement("p", { className: "index-dashboard__login-error" }, loginError)
          : null,
        React.createElement("p", { className: "index-dashboard__login-foot" },
          "index only acts on what you tell it. you can stop any intent at any time."),
      ),
    );
  }

  // Mac AskName parity: the one thing the agent cannot work out on its own,
  // asked before it goes looking. A name is what the public research runs on,
  // and the account name from a browser handshake is often a handle or wrong.
  //
  // Deliberately the sign-in card's shape rather than the review form's: asking
  // one thing inside a form built to review a whole profile leaves a screen of
  // fields nobody can fill in yet.
  function AskNameCard(props) {
    const nameState = React.useState(props.initialName || "");
    const name = nameState[0];
    const setName = nameState[1];
    const ready = !!name.trim();
    return React.createElement("div", { className: "index-dashboard__login" },
      React.createElement("form", {
        className: "index-dashboard__login-card",
        onSubmit: function (e) { e.preventDefault(); if (ready) props.onSubmit(name.trim()); },
      },
        React.createElement("h1", { className: "index-dashboard__ask-name-title" }, "What's your name?"),
        React.createElement("p", { className: "index-dashboard__login-copy" },
          "I'll use it to find what's already public about you, so you don't have to type it all out."),
        React.createElement("input", {
          className: "index-dashboard__ask-name-input",
          value: name,
          autoFocus: true,
          placeholder: "Your name",
          "aria-label": "Your name",
          onChange: function (e) { setName(e.target.value); },
          // Enter continues even if the host Button doesn't render as a submit button.
          onKeyDown: function (e) {
            if (e.key !== "Enter" || (e.nativeEvent && e.nativeEvent.isComposing)) return;
            e.preventDefault();
            if (ready) props.onSubmit(name.trim());
          },
        }),
        React.createElement(Button, {
          type: "submit",
          className: "index-dashboard__login-btn",
          disabled: !ready,
        }, "Continue"),
      ),
    );
  }

  function usableEnriched(res) {
    const p = res && res["profile"];
    return !!(p && (String(p.intro || "").trim() || (p.socials && p.socials.length)));
  }

  // The runtime this Hermes registers as when it is chosen to negotiate.
  const HERMES_AGENT_NAME = "Hermes";

  /* Which agent negotiates for you — the same single choice as the web Agents
     page, offered here as an optional step rather than part of signing in.

     Hosted is not a row to bind: Index reads a cleared binding as "the hosted
     negotiator runs", so choosing it releases whichever agent holds the slot.
     Hermes is listed before it exists, because registering it is exactly what
     choosing it means; every row's checked state comes from the server, so a
     refused write leaves the previous selection standing. Choosing Hermes also
     starts this machine's runner; choosing any other row stops it. */
  function NegotiatorSettings() {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const agentsState = useState(null);
    const agents = agentsState[0];
    const setAgents = agentsState[1];
    const loadingState = useState(true);
    const loading = loadingState[0];
    const setLoading = loadingState[1];
    const errorState = useState(null);
    const error = errorState[0];
    const setError = errorState[1];
    const busyState = useState(false);
    const busy = busyState[0];
    const setBusy = busyState[1];

    function load() {
      setLoading(true);
      fetchPluginJSON(API + "/agents")
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Agents could not be loaded.");
          }
          setAgents(Array.isArray(payload.agents) ? payload.agents : []);
          setError(null);
        })
        .catch(function (err) { setError(err && err.message ? err.message : String(err)); })
        .finally(function () { setLoading(false); });
    }

    useEffect(function () { load(); }, []);

    function setBinding(agentId, handleNegotiations) {
      return fetchPluginJSON(API + "/agents/" + encodeURIComponent(agentId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handleNegotiations: handleNegotiations }),
      });
    }

    const rows = agents || [];
    const selected = rows.filter(function (a) { return a.handleNegotiations; })[0] || null;

    // `row` is null for the hosted negotiator, and carries an empty id for a
    // runtime that still has to be registered before it can hold the slot.
    function select(row) {
      if (busy) return;
      setBusy(true);
      setError(null);
      let step;
      if (!row) {
        step = selected
          ? setBinding(selected.id, false)
          : Promise.resolve({ success: true });
      } else if (row.id) {
        step = setBinding(row.id, true);
      } else {
        step = fetchPluginJSON(API + "/agents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: row.name }),
        }).then(function (payload) {
          const created = (payload && payload.agent) || {};
          if (!payload || payload.success === false || !created.id) {
            throw new Error((payload && payload.error) || (row.name + " could not be registered."));
          }
          return setBinding(created.id, true);
        });
      }
      step
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "The negotiator could not be changed.");
          }
          load();
        })
        .catch(function (err) { setError(err && err.message ? err.message : String(err)); })
        .finally(function () { setBusy(false); });
    }

    function optionRow(key, name, sub, checked, onSelect) {
      return React.createElement("label", {
        key: key,
        className: "index-dashboard__agent-row" + (checked ? " index-dashboard__agent-row--selected" : ""),
      },
        React.createElement("input", {
          type: "radio",
          name: "index-negotiator",
          className: "index-dashboard__agent-radio",
          checked: checked,
          disabled: busy,
          onChange: onSelect,
        }),
        React.createElement("span", { className: "index-dashboard__agent-meta" },
          React.createElement("strong", { className: "index-dashboard__agent-name" }, name),
          React.createElement("span", { className: "index-dashboard__agent-sub" }, sub),
        ),
        checked ? React.createElement("span", { className: "index-dashboard__agent-active" }, "active") : null,
      );
    }

    if (loading && !agents) {
      return React.createElement("div", { className: "index-dashboard__loading" }, "Loading agents…");
    }

    const named = rows.some(function (a) {
      return String(a.name || "").toLowerCase() === HERMES_AGENT_NAME.toLowerCase();
    });
    const options = named ? rows : rows.concat([{ id: "", name: HERMES_AGENT_NAME, handleNegotiations: false }]);

    return React.createElement("div", { className: "index-dashboard__profile-section" },
      error ? React.createElement("div", { className: "index-dashboard__error" }, error) : null,
      React.createElement(ProfileField, {
        label: "Which agent speaks for you",
        hint: "index negotiates for you until you choose one of your own agents.",
      },
        React.createElement("div", { className: "index-dashboard__agent-rows" },
          [optionRow(
            "hosted",
            "Index Negotiator",
            "Hosted by Index. Runs for your active intents.",
            !selected,
            function () { select(null); },
          )].concat(options.map(function (agent) {
            const here = String(agent.name || "").toLowerCase() === HERMES_AGENT_NAME.toLowerCase();
            return optionRow(
              agent.id || ("new-" + agent.name),
              agent.name,
              here
                ? "Runs in this Hermes. Keep the gateway running."
                : agent.id
                  ? (agent.description || "Your registered agent.")
                  : "Not registered yet. Choosing it registers it.",
              !!agent.handleNegotiations,
              function () { select(agent); },
            );
          })),
        ),
      ),
    );
  }

  function ProfilePanel(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const loadingState = useState(true);
    const loading = loadingState[0];
    const setLoading = loadingState[1];
    const errorState = useState(null);
    const panelError = errorState[0];
    const setPanelError = errorState[1];
    // Why the profile read failed, when it did: "notfound" (a real 404) or
    // "error". Save failures stay in panelError.
    const loadErrorState = useState(null);
    const loadError = loadErrorState[0];
    const setLoadError = loadErrorState[1];
    // First run: whether the public lookup came back with anything to review.
    const enrichFoundState = useState(true);
    const enrichFound = enrichFoundState[0];
    const setEnrichFound = enrichFoundState[1];
    const tabState = useState(props.initialTab || "profile");
    const tab = tabState[0];
    const setTab = tabState[1];
    useEffect(function () {
      if (props.initialTab) setTab(props.initialTab);
    }, [props.initialTab]);
    const formState = useState(null);
    const form = formState[0];
    const setForm = formState[1];
    const dirtyState = useState(false);
    const dirty = dirtyState[0];
    const setDirty = dirtyState[1];
    const savingState = useState(false);
    const saving = savingState[0];
    const setSaving = savingState[1];
    const noteState = useState(null);
    const note = noteState[0];
    const setNote = noteState[1];
    const avatarPreviewState = useState(null);
    const avatarPreview = avatarPreviewState[0];
    const setAvatarPreview = avatarPreviewState[1];
    // First run only, in Mac's screen order: "name" → "looking-up" → "review".
    const stepState = useState("name");
    const step = stepState[0];
    const setStep = stepState[1];
    const assembledRef = useRef(null);

    const readOnly = !!props.readOnly;
    const gettingStarted = !!props.gettingStarted;
    // The negotiator pane owns the whole body: it does not edit the
    // profile, so the form's save bar has nothing to do while it is open.
    const paneTab = !readOnly && !gettingStarted && tab === "agents";

    function applyProfile(p) {
      const next = {
        id: p.id || "",
        name: p.name || "",
        intro: p.intro || "",
        location: p.location || "",
        email: p.email || "",
        avatar: p.avatar || "",
        context: p.context || "",
        timezone: p.timezone || defaultTimezone(),
        socials: Array.isArray(p.socials) ? p.socials.slice() : [],
        notificationPreferences: p.notificationPreferences || {},
      };
      // The stored rows are bucketed by what each value resolves to, not by the
      // label it arrived under, so a linkedin URL stored as 'custom' still edits
      // in the linkedin row instead of showing up as a stray website.
      const split = splitProfileSocials(next.socials);
      next.socialHandles = split.handles;
      next.websites = split.websites;
      assembledRef.current = next;
      setForm(next);
      setDirty(false);
    }

    function adoptEnrichment(enriched, base) {
      const p = (enriched && enriched["profile"]) || {};
      const next = Object.assign({}, base || assembledRef.current || {}, {
        name: (base && base.name) || p.name || "",
        intro: (base && base.intro) || p.intro || "",
        location: (base && base.location) || p.location || "",
        avatar: (base && base.avatar) || p.avatar || "",
        socials: (p.socials && p.socials.length)
          ? p.socials.slice()
          : ((base && base.socials) || []),
        context: (base && base.context) || p.intro || "",
      });
      // Enrichment is the messiest source (packed multi-value fields, handles
      // labelled 'custom'), so its rows are re-bucketed the same way.
      const enrichedSplit = splitProfileSocials(next.socials);
      next.socialHandles = enrichedSplit.handles;
      next.websites = enrichedSplit.websites;
      assembledRef.current = next;
      setForm(next);
      setDirty(false);
    }

    function load() {
      setLoading(true);
      setPanelError(null);
      setLoadError(null);
      const profileUrl = props.userId ? API + "/profile/" + encodeURIComponent(props.userId) : API + "/profile";
      fetchPluginJSON(profileUrl)
        .then(function (payload) {
          if (!payload || payload.success === false) {
            const failure = new Error((payload && payload.error) || "Profile could not be loaded.");
            failure.status = payload && payload.status;
            throw failure;
          }
          applyProfile(payload["profile"] || {});
          return null;
        })
        .catch(function (err) {
          console.warn("[index] profile read failed", err);
          setLoadError(err && err.status === 404 ? "notfound" : "error");
        })
        .finally(function () {
          setLoading(false);
        });
    }

    useEffect(function () { load(); }, []);

    // First run: the public research runs on the name just confirmed rather than
    // on whatever the handshake supplied, and the confirmed name then wins over
    // both the account record and whatever the lookup returns. Nothing found is
    // not a failure — the review just opens on the baseline profile.
    function continueFromName(confirmed) {
      assembledRef.current = Object.assign({}, assembledRef.current, { name: confirmed });
      setForm(assembledRef.current);
      setStep("looking-up");
      fetchPluginJSON(API + "/onboarding/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: confirmed }),
      })
        .then(function (enriched) {
          const found = !!(enriched && enriched.success !== false && usableEnriched(enriched));
          setEnrichFound(found);
          if (found) {
            adoptEnrichment(enriched, Object.assign({}, assembledRef.current, { name: confirmed }));
          }
        })
        .catch(function () { setEnrichFound(false); /* keep the baseline profile */ })
        .finally(function () { setStep("review"); });
    }

    function patchForm(patch) {
      setForm(function (prev) { return Object.assign({}, prev, patch); });
      setDirty(true);
      setNote(null);
    }

    function getSocial(platform) {
      return (form.socialHandles || {})[platform] || "";
    }

    // The field holds whatever was typed, handle or pasted URL, and is only
    // resolved on save; resolving each keystroke would rewrite the text under
    // the cursor while someone is still typing it.
    function setSocial(platform, value) {
      setForm(function (prev) {
        const handles = Object.assign({}, prev.socialHandles || {});
        handles[platform] = value;
        return Object.assign({}, prev, { socialHandles: handles });
      });
      setDirty(true);
      setNote(null);
    }

    function customSocials() {
      return form.websites || [];
    }

    function updateCustom(index, value) {
      setForm(function (prev) {
        const next = (prev.websites || []).slice();
        next[index] = value;
        return Object.assign({}, prev, { websites: next });
      });
      setDirty(true);
      setNote(null);
    }

    function removeCustom(index) {
      setForm(function (prev) {
        const next = (prev.websites || []).filter(function (_, i) { return i !== index; });
        return Object.assign({}, prev, { websites: next });
      });
      setDirty(true);
      setNote(null);
    }

    function addCustom() {
      setForm(function (prev) {
        return Object.assign({}, prev, { websites: (prev.websites || []).concat([""]) });
      });
      setDirty(true);
      setNote(null);
    }

    function onAvatarFile(event) {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function (e) {
        setAvatarPreview(e.target ? e.target.result : null);
        setDirty(true);
        setNote(null);
      };
      reader.readAsDataURL(file);
    }

    function save() {
      setSaving(true);
      setNote(null);
      setPanelError(null);

      function persist(avatarUrl) {
        const body = {
          name: form.name,
          intro: form.intro,
          location: form.location,
          timezone: form.timezone,
          // The fields hold a handle or a pasted URL; buildProfileSocials turns
          // both into the API's {label, value} rows, drops what cannot resolve
          // to an openable address, and deduplicates.
          socials: buildProfileSocials(form.socialHandles, form.websites),
          notificationPreferences: form.notificationPreferences,
          context: form.context || "",
        };
        if (avatarUrl) body.avatar = avatarUrl;
        if (gettingStarted) {
          body.draft = {
            identity: { name: (form.name || "").trim(), bio: (form.intro || "").trim(), location: (form.location || "").trim() },
            narrative: { context: (form.context || form.intro || "").trim() },
            attributes: { skills: [], interests: [] },
          };
          return fetchPluginJSON(API + "/onboarding/confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }).then(function (payload) {
            if (!payload || payload.success === false) {
              throw new Error((payload && payload.error) || "Profile could not be confirmed.");
            }
            setDirty(false);
            setNote("Confirmed.");
            if (typeof props.onConfirmed === "function") props.onConfirmed();
          });
        }
        return fetchPluginJSON(API + "/profile", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Profile could not be saved.");
          }
          if (avatarUrl) {
            setForm(function (prev) { return Object.assign({}, prev, { avatar: avatarUrl }); });
            setAvatarPreview(null);
          }
          setDirty(false);
          setNote("Saved.");
        });
      }

      const uploadStep = avatarPreview
        ? fetchPluginJSON(API + "/profile/avatar", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dataUrl: avatarPreview }),
          }).then(function (payload) {
            if (!payload || payload.success === false) {
              throw new Error((payload && payload.error) || "Avatar could not be uploaded.");
            }
            return payload.avatarUrl || "";
          })
        : Promise.resolve("");

      uploadStep
        .then(function (avatarUrl) { return persist(avatarUrl); })
        .catch(function (err) {
          setPanelError(err && err.message ? err.message : String(err));
        })
        .finally(function () {
          setSaving(false);
        });
    }

    function resetAssembled() {
      if (!assembledRef.current) return;
      setForm(Object.assign({}, assembledRef.current));
      setAvatarPreview(null);
      setDirty(false);
      setNote(null);
    }

    function tabButton(id, label) {
      const active = tab === id;
      return React.createElement("button", {
        type: "button",
        className: "index-dashboard__profile-tab" + (active ? " index-dashboard__profile-tab--active" : ""),
        onClick: function () { setTab(id); },
      }, label);
    }

    function socialRows() {
      return EDITABLE_PLATFORMS.map(function (platform) {
        return React.createElement("div", { key: platform, className: "index-dashboard__profile-social" },
          React.createElement("span", { className: "index-dashboard__profile-social-prefix" }, SOCIAL_PREFIX[platform]),
          React.createElement("input", {
            className: "index-dashboard__profile-input index-dashboard__profile-social-input",
            value: getSocial(platform),
            onChange: function (e) { setSocial(platform, e.target.value); },
          }),
        );
      }).concat(customSocials().map(function (site, index) {
        return React.createElement("div", { key: "custom-" + index, className: "index-dashboard__profile-social" },
          React.createElement("input", {
            className: "index-dashboard__profile-input index-dashboard__profile-social-input",
            value: site,
            placeholder: "https://example.com",
            onChange: function (e) { updateCustom(index, e.target.value); },
          }),
          React.createElement("button", {
            type: "button",
            className: "index-dashboard__profile-social-remove",
            "aria-label": "Remove link",
            onClick: function () { removeCustom(index); },
          }, "×"),
        );
      }));
    }

    function profileTab() {
      const avatarSrc = avatarPreview || form.avatar;
      return React.createElement("div", { className: "index-dashboard__profile-section" },
        React.createElement("div", { className: "index-dashboard__profile-identity" },
          React.createElement("label", { className: "index-dashboard__profile-avatar" },
            React.createElement(UserAvatar, {
              id: form.id,
              name: form.name,
              avatar: avatarSrc,
              className: "index-dashboard__avatar index-dashboard__profile-avatar-circle",
            }),
            React.createElement("input", { type: "file", accept: "image/*", className: "index-dashboard__profile-avatar-input", onChange: onAvatarFile }),
          ),
          React.createElement("div", { className: "index-dashboard__profile-identity-main" },
            React.createElement("strong", { className: "index-dashboard__profile-identity-name" }, form.name || "Your name"),
            form.location ? React.createElement("span", { className: "index-dashboard__profile-identity-sub" }, form.location) : null,
          ),
          React.createElement("label", { className: "index-dashboard__profile-photo-link" },
            "Change photo",
            React.createElement("input", { type: "file", accept: "image/*", className: "index-dashboard__profile-avatar-input", onChange: onAvatarFile }),
          ),
        ),
        React.createElement("div", { className: "index-dashboard__profile-grid" },
          React.createElement(ProfileField, { label: "Name" },
            React.createElement("input", { className: "index-dashboard__profile-input", value: form.name, placeholder: "your name", onChange: function (e) { patchForm({ name: e.target.value }); } }),
          ),
          React.createElement(ProfileField, { label: "Location" },
            React.createElement("input", { className: "index-dashboard__profile-input", value: form.location, placeholder: "city, country", onChange: function (e) { patchForm({ location: e.target.value }); } }),
          ),
        ),
        React.createElement(ProfileField, { label: "Introduction", note: "agents share this when negotiating" },
          React.createElement("textarea", { className: "index-dashboard__textarea", rows: 4, value: form.intro, placeholder: "Tell others about yourself…", onChange: function (e) { patchForm({ intro: e.target.value }); } }),
        ),
        React.createElement(ProfileField, { label: "Socials" },
          React.createElement("div", { className: "index-dashboard__profile-socials" }, socialRows()),
          customSocials().length < 3
            ? React.createElement("button", { type: "button", className: "index-dashboard__profile-add", onClick: addCustom }, "+ add website")
            : null,
        ),
      );
    }

    function notificationsTab() {
      const prefs = form.notificationPreferences || {};
      function setPref(key, value) {
        patchForm({ notificationPreferences: Object.assign({}, prefs, (function () { const o = {}; o[key] = value; return o; })()) });
      }
      return React.createElement("div", { className: "index-dashboard__profile-section" },
        React.createElement(ProfileField, { label: "Timezone" },
          React.createElement("select", {
            className: "index-dashboard__profile-input index-dashboard__profile-select",
            value: form.timezone,
            onChange: function (e) { patchForm({ timezone: e.target.value }); },
          }, timezoneOptions().map(function (tz) {
            return React.createElement("option", { key: tz, value: tz }, tz.replace(/_/g, " "));
          })),
        ),
        React.createElement(ProfileField, { label: "Notifications" },
          React.createElement("div", { className: "index-dashboard__profile-checks" },
          [
            ["opportunity", "an opportunity surfaces", "your agent found someone who meets your intents and wants you to review."],
            ["accepted", "an intro is accepted", "both of you said yes, and the chat opens on both sides."],
            ["messages", "a message arrives", "a connection wrote to you."],
            ["morningBrief", "daily brief", "off until you turn it on. At 08:00 your agent wakes once per active networked intent."],
          ].map(function (row) {
            const key = row[0];
            return React.createElement("label", { key: key, className: "index-dashboard__profile-check" },
              React.createElement("div", null,
                React.createElement("p", { className: "index-dashboard__profile-check-label" }, row[1]),
                React.createElement("p", { className: "index-dashboard__profile-check-desc" }, row[2]),
              ),
              React.createElement("input", { type: "checkbox", checked: prefs[key] !== false, onChange: function (e) { setPref(key, e.target.checked); } }),
            );
          }),
          ),
        ),
      );
    }

    function readOnlyView() {
      const socials = displayProfileSocials(form.socials);
      return React.createElement("div", { className: "index-dashboard__profile-section" },
        React.createElement("div", { className: "index-dashboard__profile-identity" },
          React.createElement(UserAvatar, {
            id: form.id,
            name: form.name,
            avatar: form.avatar,
            className: "index-dashboard__avatar index-dashboard__profile-avatar-circle",
          }),
          React.createElement("div", { className: "index-dashboard__profile-identity-main" },
            React.createElement("strong", { className: "index-dashboard__profile-identity-name" }, form.name || "Profile"),
            form.location ? React.createElement("span", { className: "index-dashboard__profile-identity-sub" }, form.location) : null,
          ),
        ),
        form.intro
          ? React.createElement(ProfileField, { label: "Intro" }, React.createElement("p", { className: "index-dashboard__profile-read-text" }, form.intro))
          : null,
        form.context
          ? React.createElement(ProfileField, { label: "Context" }, React.createElement("p", { className: "index-dashboard__profile-read-text" }, form.context))
          : null,
        socials.length > 0
          ? React.createElement(ProfileField, { label: "Socials" },
            React.createElement("div", { className: "index-dashboard__profile-read-socials" },
              socials.map(function (s, index) {
                return React.createElement("a", {
                  key: String(index) + s.href,
                  className: "index-dashboard__profile-read-social",
                  href: s.href,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, s.text);
              }),
            ),
          )
          : null,
        !form.intro && !form.context && socials.length === 0
          ? React.createElement(EmptyState, { message: "this person hasn't shared profile details yet." })
          : null,
      );
    }

    // A failed read: a real 404 on someone else's profile is "not found",
    // anything else is retryable.
    function renderLoadError() {
      if (loadError === "notfound" && readOnly) {
        return React.createElement(EmptyState, { tone: "error", message: "couldn't find this person." });
      }
      return React.createElement(EmptyState, {
        tone: "error",
        message: readOnly ? "couldn't load this profile." : "couldn't load your profile.",
        action: { label: "try again", onClick: load },
      });
    }

    const inline = !!props.inline;
    const title = gettingStarted
      ? "Getting started"
      : (readOnly ? ((form && form.name) || "Profile") : (tab === "profile" ? "profile" : "settings"));

    const panel = React.createElement("div", {
      className: "index-dashboard__profile-panel"
        + (gettingStarted ? " index-dashboard__profile-panel--getting-started" : "")
        + (inline ? " index-dashboard__profile-panel--inline" : ""),
      onClick: (gettingStarted || inline) ? undefined : function (e) { e.stopPropagation(); },
    },
      React.createElement("div", { className: "index-dashboard__profile-header" },
        React.createElement("h2", { className: "index-dashboard__profile-title" }, title),
        React.createElement("div", { className: "index-dashboard__profile-header-actions" },
          (!gettingStarted && !readOnly && props.onSignOut)
            ? React.createElement("button", { type: "button", className: "index-dashboard__profile-signout", onClick: props.onSignOut }, "Sign out")
            : null,
          (gettingStarted || inline)
            ? null
            : React.createElement("button", { type: "button", className: "index-dashboard__profile-close", "aria-label": "Close", onClick: props.onClose }, "×"),
        ),
      ),
      gettingStarted
        ? React.createElement("p", { className: "index-dashboard__getting-started-copy" },
          enrichFound
            ? "here's what I pulled together. make sure it's right."
            : "nothing public turned up for that name. add what you'd like your agent to share.")
        : null,
      (readOnly || gettingStarted) ? null : React.createElement("div", { className: "index-dashboard__profile-tabs" },
        tabButton("profile", "Profile"),
        tabButton("notifications", "Notifications"),
        tabButton("agents", "Negotiator"),
      ),
      panelError ? React.createElement("div", { className: "index-dashboard__error" }, panelError) : null,
      paneTab
        // The pane loads its own data, so it opens without waiting on the
        // profile fetch behind it.
        ? React.createElement("div", { className: "index-dashboard__profile-body" },
          React.createElement(NegotiatorSettings),
        )
        : (loadError && !form
          ? React.createElement("div", { className: "index-dashboard__profile-body" }, renderLoadError())
          : loading || !form
          ? React.createElement("div", { className: "index-dashboard__profile-body" },
            React.createElement(EmptyState, { tone: "loading", message: "loading profile\u2026" }))
          : React.createElement("div", { className: "index-dashboard__profile-body" },
            readOnly ? readOnlyView() : (tab === "notifications" && !gettingStarted ? notificationsTab() : profileTab()),
          )),
      (!readOnly && form && !paneTab)
        ? React.createElement("div", { className: "index-dashboard__profile-bar" },
          React.createElement("span", { className: "index-dashboard__profile-note" },
            note || (gettingStarted ? (dirty ? "Edit anything that looks off" : "") : (dirty ? "\u25cf unsaved changes" : ""))),
          React.createElement("div", { className: "index-dashboard__profile-bar-actions" },
            gettingStarted
              ? React.createElement(Button, {
                type: "button",
                outlined: true,
                className: "index-dashboard__getting-started-btn",
                disabled: saving || !dirty,
                onClick: resetAssembled,
              }, "Reset")
              : React.createElement("button", { type: "button", className: "index-dashboard__profile-discard", disabled: saving || !dirty, onClick: load }, "Discard"),
            React.createElement(Button, {
              type: "button",
              className: gettingStarted ? "index-dashboard__getting-started-btn" : "index-dashboard__profile-save",
              disabled: saving || (!gettingStarted && !dirty),
              onClick: save,
            }, saving
              ? (gettingStarted ? "Confirming…" : "Saving…")
              : (gettingStarted ? "Looks good" : "Save changes")),
          ),
        )
        : null,
    );

    // Mac parity: first run is three screens in sequence — confirm the name,
    // look the person up behind the loader, then review what came back. The
    // review form only ever appears filled.
    if (gettingStarted) {
      const wrap = function (child) {
        return React.createElement("div", { className: "index-dashboard__getting-started" }, child);
      };
      // The first-run loader only covers a read in flight; a failed read
      // says so with a retry instead of looping the setting-up lines.
      if (loadError && !form) {
        return wrap(React.createElement("div", { className: "index-dashboard__page-state" }, renderLoadError()));
      }
      if (loading || !form) return wrap(React.createElement(SettingUpScreen));
      if (step === "name") {
        return wrap(React.createElement(AskNameCard, {
          initialName: form.name,
          onSubmit: continueFromName,
        }));
      }
      if (step === "looking-up") {
        return wrap(React.createElement(SettingUpScreen, {
          lines: [
            "Looking you up…",
            "Reading what's already public…",
            "Almost there",
          ],
        }));
      }
      return wrap(panel);
    }
    if (inline) {
      return React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" }, panel),
      );
    }
    return React.createElement("div", { className: "index-dashboard__profile-overlay", onClick: props.onClose }, panel);
  }

  function extractContent(parts) {
    // Mirrors the web app: message text lives either in a data part
    // (data.message / data.assessment.reasoning) or in a plain text part.
    // Parts use `kind` (agent A2A) or `type` (plain) as the discriminator.
    // A data part carrying only reasoning (no message, no plain text) is an
    // internal agent assessment and is styled distinctly.
    if (!Array.isArray(parts)) return { text: "", isInternal: false };
    let dataPart = null;
    let textPart = null;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p || typeof p !== "object") continue;
      if (!dataPart && (p.kind === "data" || p.type === "data") && p.data) dataPart = p;
      if (!textPart && typeof p.text === "string" && p.text.trim()) textPart = p;
    }
    let message = "";
    let reasoning = "";
    if (dataPart && dataPart.data) {
      if (typeof dataPart.data.message === "string") message = dataPart.data.message.trim();
      const assessment = dataPart.data.assessment;
      if (assessment && typeof assessment.reasoning === "string") reasoning = assessment.reasoning.trim();
    }
    const plain = textPart ? textPart.text.trim() : "";
    return {
      text: message || reasoning || plain,
      isInternal: !message && !plain && !!reasoning,
    };
  }

  function normalizeMessage(raw, currentUserId) {
    if (!raw || typeof raw !== "object") return null;
    const senderId = raw.senderId || "";
    const content = extractContent(raw.parts);
    // The user's own side may be either the bare userId (DMs) or the
    // `agent:<userId>` participant (negotiation/opportunity threads).
    const mine = !!currentUserId && (senderId === currentUserId || senderId === "agent:" + currentUserId);
    return {
      id: raw.id || (senderId + ":" + (raw.createdAt || "")),
      senderId: senderId,
      text: content.text,
      isInternal: content.isInternal,
      createdAt: raw.createdAt || "",
      mine: mine,
    };
  }

  // A message's time, as the web and mac apps write it: "9:41 pm" today,
  // "apr 27, 9:41 pm" before. `coarse` is the list-row form: the clock today,
  // then a weekday, then a date.
  function timeStamp(iso, coarse) {
    if (!iso) return "";
    const at = new Date(iso);
    if (isNaN(at.getTime())) return "";
    const clock = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).toLowerCase();
    if (at.toDateString() === new Date().toDateString()) return clock;
    if (coarse) {
      const days = (Date.now() - at.getTime()) / 86400000;
      if (days < 7) return at.toLocaleDateString([], { weekday: "short" });
      return at.toLocaleDateString([], { month: "short", day: "numeric" });
    }
    return at.toLocaleDateString([], { month: "short", day: "numeric" }).toLowerCase() + ", " + clock;
  }

  function MessagesPanel(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;

    const convState = useState([]);
    const convs = convState[0];
    const setConvs = convState[1];
    const userIdState = useState("");
    const currentUserId = userIdState[0];
    const setCurrentUserId = userIdState[1];
    const activeState = useState(props.initialConversationId || null);
    const activeId = activeState[0];
    const setActiveId = activeState[1];
    const messagesState = useState([]);
    const messages = messagesState[0];
    const setMessages = messagesState[1];
    const listErrState = useState(null);
    const listErr = listErrState[0];
    const setListErr = listErrState[1];
    // Failed reads, drawn in place of the list / thread rather than as an
    // empty one. listErr above is only for a send that didn't go through.
    const listFailedState = useState(false);
    const listFailed = listFailedState[0];
    const setListFailed = listFailedState[1];
    const threadFailedState = useState(false);
    const threadFailed = threadFailedState[0];
    const setThreadFailed = threadFailedState[1];
    const listLoadingState = useState(true);
    const listLoading = listLoadingState[0];
    const setListLoading = listLoadingState[1];
    const threadLoadingState = useState(false);
    const threadLoading = threadLoadingState[0];
    const setThreadLoading = threadLoadingState[1];
    const inputState = useState("");
    const input = inputState[0];
    const setInput = inputState[1];
    const sendingState = useState(false);
    const sending = sendingState[0];
    const setSending = sendingState[1];
    const queryState = useState("");
    const query = queryState[0];
    const setQuery = queryState[1];
    const readState = useState(function () {
      try { return JSON.parse(window.localStorage.getItem("index_msg_read") || "{}") || {}; }
      catch (e) { return {}; }
    });
    const readMap = readState[0];
    const setReadMap = readState[1];

    const activeIdRef = useRef(props.initialConversationId || null);
    const userIdRef = useRef("");
    const threadRef = useRef(null);
    const composerRef = useRef(null);

    function markRead(id, at) {
      if (!id) return;
      setReadMap(function (prev) {
        const stamp = at || new Date().toISOString();
        if ((prev[id] || "") >= stamp) return prev;
        const next = Object.assign({}, prev);
        next[id] = stamp;
        try { window.localStorage.setItem("index_msg_read", JSON.stringify(next)); } catch (e) { /* noop */ }
        return next;
      });
    }
    activeIdRef.current = activeId;
    userIdRef.current = currentUserId;

    function appendMessage(msg) {
      if (!msg) return;
      setMessages(function (prev) {
        if (prev.some(function (m) { return m.id === msg.id; })) return prev;
        return prev.concat([msg]);
      });
    }

    function loadThread(id) {
      if (!id) return;
      setActiveId(id);
      setThreadLoading(true);
      setThreadFailed(false);
      setMessages([]);
      fetchPluginJSON(API + "/conversations/" + encodeURIComponent(id) + "/messages")
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Messages could not be loaded.");
          }
          const uid = payload.currentUserId || userIdRef.current || "";
          if (payload.currentUserId) setCurrentUserId(payload.currentUserId);
          const list = (payload.messages || [])
            .map(function (m) { return normalizeMessage(m, uid); })
            .filter(Boolean);
          setMessages(list);
        })
        .catch(function (err) {
          console.warn("[index] messages read failed", err);
          setThreadFailed(true);
        })
        .finally(function () { setThreadLoading(false); });
    }

    function loadList(selectId) {
      setListLoading(true);
      setListErr(null);
      setListFailed(false);
      fetchPluginJSON(API + "/conversations")
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Conversations could not be loaded.");
          }
          setCurrentUserId(payload.currentUserId || "");
          setConvs(payload.conversations || []);
          const target = selectId || activeIdRef.current;
          if (target) loadThread(target);
        })
        .catch(function (err) {
          console.warn("[index] conversations read failed", err);
          setListFailed(true);
        })
        .finally(function () { setListLoading(false); });
    }

    // Re-fetch the conversation list (e.g. when a message arrives for a
    // conversation not yet in the local list, mirroring the web app).
    function refreshList() {
      fetchPluginJSON(API + "/conversations")
        .then(function (payload) {
          if (!payload || payload.success === false) return;
          if (payload.currentUserId) setCurrentUserId(payload.currentUserId);
          setConvs(payload.conversations || []);
        })
        .catch(function () { /* ignore transient refresh errors */ });
    }

    useEffect(function () { loadList(props.initialConversationId || null); }, []);

    // Accept opens this panel on a thread. The composer is the place to type.
    useEffect(function () {
      if (!activeId || threadLoading) return;
      if (composerRef.current) composerRef.current.focus();
    }, [activeId, threadLoading]);

    // Authoritative realtime, mirroring the web app's ConversationContext:
    // dedup by message id, live conversation-summary updates, and
    // refresh-on-unknown.
    function applyIncoming(data) {
      if (data.type !== "message" || !data.message) return;
      const convId = data.conversationId || data.message.conversationId;
      if (!convId) return;
      const msg = normalizeMessage(data.message, userIdRef.current);
      if (convId === activeIdRef.current) appendMessage(msg);
      setConvs(function (prev) {
        if (!prev.some(function (c) { return c.id === convId; })) { refreshList(); return prev; }
        return prev.map(function (c) {
          if (c.id !== convId) return c;
          return Object.assign({}, c, { lastMessagePreview: msg ? msg.text : c.lastMessagePreview, lastMessageAt: msg ? msg.createdAt : c.lastMessageAt });
        });
      });
    }

    useEffect(function () {
      // Desktop host: the REST bridge buffers whole responses, so the SSE
      // relay can't stream — poll the list and the open thread instead.
      if (DESKTOP_ENV) {
        const pollId = setInterval(function () {
          refreshList();
          const active = activeIdRef.current;
          if (!active) return;
          fetchPluginJSON(API + "/conversations/" + encodeURIComponent(active) + "/messages")
            .then(function (payload) {
              if (!payload || payload.success === false) return;
              const uid = payload.currentUserId || userIdRef.current || "";
              const list = (payload.messages || [])
                .map(function (m) { return normalizeMessage(m, uid); })
                .filter(Boolean);
              if (activeIdRef.current === active) setMessages(list);
            })
            .catch(function () { /* transient poll errors */ });
        }, 15000);
        return function () { clearInterval(pollId); };
      }

      return subscribeUserEvents(applyIncoming);
    }, []);

    useEffect(function () {
      const node = threadRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }, [messages, threadLoading]);

    // Keep the open conversation marked as read up to its latest activity.
    useEffect(function () {
      if (!activeId) return;
      const conv = convs.filter(function (c) { return c.id === activeId; })[0];
      markRead(activeId, (conv && conv.lastMessageAt) || new Date().toISOString());
    }, [activeId, convs]);

    // Optimistic send, mirroring the web app: render the outgoing bubble and bump
    // the conversation summary immediately, then reconcile with the server row
    // (dedup by id in case SSE already delivered it), rolling back on failure.
    function send() {
      const text = input.trim();
      if (!text || !activeId || sending) return;
      const convId = activeId;
      const uid = userIdRef.current || "";
      const nowIso = new Date().toISOString();
      const optimisticId = (window.crypto && window.crypto.randomUUID)
        ? window.crypto.randomUUID()
        : ("optimistic-" + Date.now());
      const optimistic = { id: optimisticId, senderId: uid, text: text, isInternal: false, createdAt: nowIso, mine: true };
      setMessages(function (prev) { return prev.concat([optimistic]); });
      setConvs(function (prev) {
        return prev.map(function (c) {
          if (c.id !== convId) return c;
          return Object.assign({}, c, { lastMessagePreview: text, lastMessageAt: nowIso });
        });
      });
      setInput("");
      setSending(true);
      fetchPluginJSON(API + "/conversations/" + encodeURIComponent(convId) + "/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) {
            throw new Error((payload && payload.error) || "Message could not be sent.");
          }
          const real = normalizeMessage(payload.message, userIdRef.current);
          setMessages(function (prev) {
            const withReal = prev.map(function (m) { return m.id === optimisticId ? (real || m) : m; });
            const seen = {};
            return withReal.filter(function (m) {
              if (seen[m.id]) return false;
              seen[m.id] = true;
              return true;
            });
          });
        })
        .catch(function (err) {
          setMessages(function (prev) { return prev.filter(function (m) { return m.id !== optimisticId; }); });
          setInput(text);
          console.warn("[index] message send failed", err);
          setListErr("that didn't go through. try again.");
        })
        .finally(function () { setSending(false); });
    }

    function onComposerKey(event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    }

    const activeConv = convs.filter(function (c) { return c.id === activeId; })[0] || null;

    const q = query.trim().toLowerCase();
    const filteredConvs = convs
      .filter(function (c) {
        if (!q) return true;
        return ((c.title || "") + " " + (c.counterpartName || "") + " " + (c.lastMessagePreview || "")).toLowerCase().indexOf(q) >= 0;
      })
      .sort(function (a, b) { return (b.lastMessageAt || "").localeCompare(a.lastMessageAt || ""); });

    function isUnread(c) {
      return c.id !== activeId && !!c.lastMessageAt && c.lastMessageAt > (readMap[c.id] || "");
    }

    return React.createElement("div", { className: "index-dashboard__profile-overlay", onClick: props.onClose },
      React.createElement("div", { className: "index-dashboard__profile-panel index-dashboard__msg-panel", onClick: function (e) { e.stopPropagation(); } },
        React.createElement("div", { className: "index-dashboard__profile-header" },
          React.createElement("h2", { className: "index-dashboard__profile-title" }, "messages"),
          React.createElement("button", { type: "button", className: "index-dashboard__profile-close", "aria-label": "Close", onClick: props.onClose }, "×"),
        ),
        listErr ? React.createElement("div", { className: "index-dashboard__error" }, listErr) : null,
        React.createElement("div", { className: "index-dashboard__msg-body" },
          React.createElement("div", { className: "index-dashboard__msg-list" },
            React.createElement("div", { className: "index-dashboard__msg-search-bar" },
              React.createElement("input", {
                type: "search",
                className: "index-dashboard__msg-search",
                placeholder: "\u2315 search conversations…",
                value: query,
                onChange: function (e) { setQuery(e.target.value); },
                "aria-label": "Search conversations",
              }),
            ),
            React.createElement("div", { className: "index-dashboard__msg-convs" },
            listLoading
              ? React.createElement(EmptyState, { tone: "loading", message: "loading conversations\u2026" })
              : listFailed
              ? React.createElement(EmptyState, { tone: "error", message: "couldn't load conversations.", action: { label: "try again", onClick: function () { loadList(); } } })
              : (convs.length === 0
                ? React.createElement(EmptyState, {
                  message: "no conversations yet. a chat opens when you and someone both accept an intro.",
                  action: props.onStartIntent ? { label: "start an intent", onClick: props.onStartIntent } : null,
                })
                : (filteredConvs.length === 0
                  ? React.createElement(EmptyState, { message: "no matches." })
                  : filteredConvs.map(function (c) {
                    const active = c.id === activeId;
                    const unread = isUnread(c);
                    return React.createElement("button", {
                      key: c.id,
                      type: "button",
                      className: "index-dashboard__msg-conv" + (active ? " index-dashboard__msg-conv--active" : "") + (unread ? " index-dashboard__msg-conv--unread" : ""),
                      onClick: function () { loadThread(c.id); },
                    },
                      React.createElement(UserAvatar, {
                        id: c.counterpartUserId,
                        name: c.counterpartName || c.title,
                        avatar: c.avatar,
                        className: "index-dashboard__avatar index-dashboard__msg-conv-avatar",
                      }),
                      React.createElement("span", { className: "index-dashboard__msg-conv-main" },
                        React.createElement("span", { className: "index-dashboard__msg-conv-top" },
                          React.createElement("span", { className: "index-dashboard__msg-conv-name" },
                            c.title || "Conversation",
                            c.kind === "negotiation" ? React.createElement("span", { className: "index-dashboard__msg-conv-badge" }, "Agent") : null,
                          ),
                          React.createElement("span", { className: "index-dashboard__msg-conv-time" }, timeStamp(c.lastMessageAt, true)),
                        ),
                        React.createElement("span", { className: "index-dashboard__msg-conv-preview" }, c.lastMessagePreview || "no messages yet."),
                      ),
                      unread ? React.createElement("span", { className: "index-dashboard__msg-conv-dot", "aria-hidden": "true" }) : null,
                    );
                  }))),
            ),
          ),
          React.createElement("div", { className: "index-dashboard__msg-thread-col" },
            activeId
              ? React.createElement(React.Fragment, null,
                activeConv
                  ? React.createElement("div", props.onOpenUser && activeConv.counterpartUserId
                    ? {
                      className: "index-dashboard__msg-thread-head index-dashboard__opp-id--clickable",
                      role: "button",
                      tabIndex: 0,
                      title: "View " + (activeConv.counterpartName || "profile"),
                      onClick: function () { props.onOpenUser(activeConv.counterpartUserId); },
                      onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); props.onOpenUser(activeConv.counterpartUserId); } },
                    }
                    : { className: "index-dashboard__msg-thread-head" },
                    React.createElement(UserAvatar, {
                      id: activeConv.counterpartUserId,
                      name: activeConv.counterpartName || activeConv.title,
                      avatar: activeConv.avatar,
                      className: "index-dashboard__avatar index-dashboard__msg-thread-avatar",
                    }),
                    React.createElement("span", { className: "index-dashboard__msg-thread-name" }, activeConv.title || "Conversation"),
                  )
                  : null,
                React.createElement("div", { className: "index-dashboard__msg-thread", ref: threadRef },
                  threadLoading
                    ? React.createElement(EmptyState, { tone: "loading", message: "loading messages\u2026" })
                    : threadFailed
                    ? React.createElement(EmptyState, { tone: "error", message: "couldn't load messages.", action: { label: "try again", onClick: function () { loadThread(activeId); } } })
                    : (function () {
                        const visible = messages.filter(function (m) { return m.text && m.text.trim(); });
                        if (visible.length === 0) return React.createElement(EmptyState, { message: "no messages yet. say hello." });
                        return visible.map(function (m) {
                          let cls = "index-dashboard__msg-bubble";
                          if (m.mine) cls += " index-dashboard__msg-bubble--mine";
                          if (m.isInternal) cls += " index-dashboard__msg-bubble--internal";
                          return React.createElement("div", {
                            key: m.id,
                            className: "index-dashboard__msg-row" + (m.mine ? " index-dashboard__msg-row--mine" : ""),
                          },
                            m.isInternal
                              ? React.createElement("div", { className: cls },
                                React.createElement("span", { className: "index-dashboard__msg-internal-label" }, "Internal assessment"),
                                React.createElement("span", null, m.text),
                              )
                              : React.createElement("div", { className: cls }, m.text),
                            React.createElement("span", { className: "index-dashboard__msg-time" }, timeStamp(m.createdAt)),
                          );
                        });
                      })(),
                ),
                React.createElement("div", { className: "index-dashboard__msg-composer" },
                  React.createElement("textarea", {
                    ref: composerRef,
                    className: "index-dashboard__textarea index-dashboard__msg-input",
                    rows: 1,
                    value: input,
                    placeholder: "write a message…",
                    onChange: function (e) { setInput(e.target.value); },
                    onKeyDown: onComposerKey,
                  }),
                  React.createElement("button", {
                    type: "button",
                    className: "index-dashboard__msg-send",
                    "aria-label": "Send",
                    disabled: sending || !input.trim(),
                    onClick: send,
                  }, "\u2191"),
                ),
              )
              : React.createElement("div", { className: "index-dashboard__msg-thread" },
                React.createElement(EmptyState, { message: "pick a conversation." }),
              ),
          ),
        ),
      ),
    );
  }

  // ── New Index Web UX parity helpers & views ─────────────────────────────
  const HOME_STATUS_LINES = [
    "good things are taking shape.",
    "the world is rearranging around your intentions.",
    "an opportunity is taking shape.",
    "your next coincidence is in the making.",
    "possibilities are finding their way to you.",
    "your intentions are finding their counterparts.",
  ];
  const HOME_STATUS_LINE = HOME_STATUS_LINES[Math.floor(Math.random() * HOME_STATUS_LINES.length)];
  const SKIP_ANSWER = "skip this one. use your best judgement.";
  const STAGE_RANK = { awaiting: 0, talks: 1, chat: 2, closed: 3 };
  const PLEASANTRY_RE = /^(thank you|thanks|hi|hello|hey|great|glad|appreciate|happy to hear)\b/i;
  const THEIR_VERB = { propose: "wrote", counter: "replied", accept: "agreed", decline: "passed" };
  const OWN_VERB = { propose: "wrote to", counter: "replied to", accept: "agreed with", decline: "passed on" };

  function stageOfItem(item, hasChat) {
    const bucket = bucketForStatus(item && item.status, item && item.viewerCommitted);
    if (bucket === "closed") return "closed";
    if (bucket === "accepted") return "chat";
    if (bucket === "awaiting you") return hasChat ? "chat" : "awaiting";
    if (bucket === "negotiating") return "talks";
    return "talks";
  }

  function personKeyOf(item) {
    return (item && (item.counterpartUserId || item.userId || item.opportunityId)) || "";
  }

  function shortDateText(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }).toLowerCase();
    } catch (e) {
      return "";
    }
  }

  function agoText(iso, now) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "";
    const seconds = Math.max(0, Math.floor(((now || Date.now()) - t) / 1000));
    if (seconds < 60) return "now";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "m";
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + "h";
    const days = Math.floor(hours / 24);
    return days < 7 ? days + "d" : Math.floor(days / 7) + "w";
  }

  function gistSentence(message) {
    const text = String(message || "").trim().replace(/\s+/g, " ");
    if (!text) return "";
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'\u201c])/).filter(Boolean);
    const chosen = sentences.filter(function (s) { return !PLEASANTRY_RE.test(s); })[0];
    return chosen || sentences[0] || text;
  }

  function moveWordsFor(action, own) {
    if (own) return { before: "your agent " + (OWN_VERB[action] || "wrote to") + " ", after: "'s agent" };
    return { before: "", after: "'s agent " + (THEIR_VERB[action] || "wrote") };
  }

  function joinPickedAnswers(list) {
    if (list.length < 2) return list.join("");
    return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
  }

  function questionAskerInfo(q) {
    const matches = Array.isArray(q && q.matches) ? q.matches : [];
    const seen = {};
    const people = [];
    matches.forEach(function (m) {
      const cp = m && m.counterparty;
      if (cp && cp.name && !seen[cp.id || cp.name]) {
        seen[cp.id || cp.name] = true;
        people.push(cp);
      }
    });
    if (people.length === 1) {
      return { owner: people[0], people: people, label: people[0].name.split(" ")[0] + "'s agent", wants: matches[0] && matches[0].counterparty && matches[0].counterparty.wants };
    }
    return { owner: null, people: people, label: "your agent", wants: null };
  }

  function HomeQuestionCard(props) {
    const q = props.question;
    const ownState = React.useState("");
    const own = ownState[0];
    const setOwn = ownState[1];
    const pickedState = React.useState([]);
    const picked = pickedState[0];
    const setPicked = pickedState[1];
    const options = Array.isArray(q.options) ? q.options : [];
    const multiple = !!q.multiple && options.length > 1;
    const asker = questionAskerInfo(q);
    const lead = asker.owner || asker.people[0] || null;
    const reach = Array.isArray(q.intentIds) && q.intentIds.length > 1 ? "for " + q.intentIds.length + " of your intents" : null;

    function toggle(opt) {
      setPicked(function (cur) {
        return cur.indexOf(opt) >= 0 ? cur.filter(function (v) { return v !== opt; }) : cur.concat([opt]);
      });
    }

    function submit(text, label) {
      const value = String(text || "").trim();
      if (!value || !props.onAnswer) return;
      props.onAnswer(q, value, label);
    }

    const sentLabel = asker.owner ? "answered. your agent takes it back to " + asker.label + "." : null;
    return React.createElement("div", { className: "idx-card idx-card--static idx-qcard" },
      lead
        ? React.createElement(UserAvatar, { id: lead.id || lead.name, name: lead.name, avatar: lead.avatar, className: "idx-card__avatar" })
        : React.createElement("span", { className: "idx-card__avatar idx-card__avatar--agent", "aria-hidden": "true" }, "H"),
      React.createElement("div", { className: "idx-card__body" },
        React.createElement("div", { className: "idx-qhead" },
          React.createElement("b", null, asker.label),
          asker.wants ? React.createElement("span", { className: "idx-via" }, " \u00b7 looking for " + asker.wants) : null,
          reach ? React.createElement("span", { className: "idx-via" }, " \u00b7 " + reach) : null,
          multiple ? React.createElement("span", { className: "idx-via" }, " \u00b7 pick any") : null,
          React.createElement("span", { className: "idx-via" }, " \u00b7 "),
          React.createElement("button", {
            type: "button",
            className: "idx-link",
            onClick: function () { submit(SKIP_ANSWER, "question skipped"); },
          }, "skip"),
        ),
        React.createElement("div", { className: "idx-blurb" }, q.question),
        React.createElement("div", { className: "idx-chips" + (multiple ? "" : " idx-chips--one") },
          options.map(function (opt) {
            const on = multiple && picked.indexOf(opt) >= 0;
            return React.createElement("button", {
              key: opt,
              type: "button",
              className: "idx-chip" + (on ? " idx-chip--picked" : ""),
              "aria-pressed": multiple ? (on ? "true" : "false") : undefined,
              onClick: function () {
                if (multiple) toggle(opt);
                else submit(opt, sentLabel || ("answered \u201c" + opt + "\u201d"));
              },
            }, opt);
          }),
          React.createElement("form", {
            className: "idx-chip idx-chip--ghost idx-chip--own",
            onSubmit: function (e) {
              e.preventDefault();
              const answer = multiple
                ? joinPickedAnswers(options.filter(function (o) { return picked.indexOf(o) >= 0; }).concat(own.trim() ? [own.trim()] : []))
                : own.trim();
              if (answer) submit(answer, sentLabel || ("answered \u201c" + answer + "\u201d"));
            },
          },
            React.createElement("input", {
              value: own,
              onChange: function (e) { setOwn(e.target.value); },
              placeholder: options.length ? (multiple ? "anything else\u2026" : "something else\u2026") : "type your answer\u2026",
              "aria-label": "Your answer",
              size: Math.max(15, own.length + 1),
            }),
            (own.trim() || (multiple && picked.length > 0))
              ? React.createElement("button", { type: "submit", className: "idx-chip__send" }, "send")
              : null,
          ),
        ),
      ),
    );
  }

  function InlineDmThread(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const convIdState = useState(props.conversationId || null);
    const convId = convIdState[0];
    const setConvId = convIdState[1];
    const messagesState = useState([]);
    const messages = messagesState[0];
    const setMessages = messagesState[1];
    const loadingState = useState(true);
    const loading = loadingState[0];
    const setLoading = loadingState[1];
    const failedState = useState(false);
    const failed = failedState[0];
    const setFailed = failedState[1];
    const inputState = useState("");
    const input = inputState[0];
    const setInput = inputState[1];
    const sendingState = useState(false);
    const sending = sendingState[0];
    const setSending = sendingState[1];
    const sendErrState = useState(null);
    const sendErr = sendErrState[0];
    const setSendErr = sendErrState[1];
    const threadRef = useRef(null);
    const convIdRef = useRef(convId);
    convIdRef.current = convId;
    const currentUserId = props.currentUserId || "";

    function markConvRead(id, at) {
      if (!id) return;
      try {
        const map = JSON.parse(window.localStorage.getItem("index_msg_read") || "{}") || {};
        const stamp = at || new Date().toISOString();
        if ((map[id] || "") < stamp) {
          map[id] = stamp;
          window.localStorage.setItem("index_msg_read", JSON.stringify(map));
        }
      } catch (e) { /* noop */ }
      if (props.onRead) props.onRead(id);
    }

    function loadMessages(id) {
      if (!id) return;
      setLoading(true);
      setFailed(false);
      fetchPluginJSON(API + "/conversations/" + encodeURIComponent(id) + "/messages")
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "unreadable");
          const uid = payload.currentUserId || currentUserId;
          const list = (payload.messages || [])
            .map(function (m) { return normalizeMessage(m, uid); })
            .filter(Boolean);
          setMessages(list);
          if (props.onCount) props.onCount(list.filter(function (m) { return m.text && m.text.trim(); }).length);
          const last = list[list.length - 1];
          markConvRead(id, last && last.createdAt);
        })
        .catch(function () { setFailed(true); })
        .finally(function () { setLoading(false); });
    }

    useEffect(function () {
      let alive = true;
      setMessages([]);
      setSendErr(null);
      if (props.conversationId) {
        setConvId(props.conversationId);
        loadMessages(props.conversationId);
        return function () { alive = false; };
      }
      if (!props.peerUserId) {
        setConvId(null);
        setLoading(false);
        return function () { alive = false; };
      }
      setLoading(true);
      setFailed(false);
      fetchPluginJSON(API + "/conversations/dm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peerUserId: props.peerUserId }),
      })
        .then(function (payload) {
          if (!alive) return;
          const id = payload && (payload.conversationId || (payload.conversation && payload.conversation.id));
          if (!id) throw new Error((payload && payload.error) || "Could not open chat.");
          setConvId(id);
          loadMessages(id);
        })
        .catch(function () {
          if (alive) { setFailed(true); setLoading(false); }
        });
      return function () { alive = false; };
    }, [props.conversationId, props.peerUserId]);

    useEffect(function () {
      if (!convId) return undefined;
      return subscribeUserEvents(function (frame) {
        if (!frame || frame.type !== "message" || frame.conversationId !== convIdRef.current) return;
        const msg = normalizeMessage(frame.message, currentUserId);
        if (!msg) return;
        setMessages(function (prev) {
          if (prev.some(function (m) { return m.id === msg.id; })) return prev;
          const next = prev.concat([msg]);
          if (props.onCount) props.onCount(next.filter(function (m) { return m.text && m.text.trim(); }).length);
          return next;
        });
        markConvRead(convIdRef.current, msg.createdAt);
      });
    }, [convId, currentUserId]);

    useEffect(function () {
      const node = threadRef.current;
      if (node) node.scrollTop = node.scrollHeight;
    }, [messages.length]);

    function send() {
      const text = input.trim();
      if (!text || !convId || sending) return;
      setSending(true);
      setSendErr(null);
      fetchPluginJSON(API + "/conversations/" + encodeURIComponent(convId) + "/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Message could not be sent.");
          const msg = normalizeMessage(payload.message, currentUserId);
          setInput("");
          if (msg) {
            setMessages(function (prev) {
              if (prev.some(function (m) { return m.id === msg.id; })) return prev;
              const next = prev.concat([msg]);
              if (props.onCount) props.onCount(next.filter(function (m) { return m.text && m.text.trim(); }).length);
              return next;
            });
            markConvRead(convId, msg.createdAt);
          } else {
            loadMessages(convId);
          }
        })
        .catch(function (err) { setSendErr(err && err.message ? err.message : String(err)); })
        .finally(function () { setSending(false); });
    }

    const visible = messages.filter(function (m) { return m.text && m.text.trim(); });
    return React.createElement("div", { className: "idx-dm" },
      React.createElement("div", { className: "idx-dm__thread", ref: threadRef },
        loading
          ? React.createElement(EmptyState, { tone: "loading", message: "loading messages\u2026" })
          : failed
          ? React.createElement(EmptyState, { tone: "error", message: "couldn't load messages.", action: convId ? { label: "try again", onClick: function () { loadMessages(convId); } } : null })
          : visible.length === 0
          ? React.createElement(EmptyState, { message: "no messages yet. say hello." })
          : visible.map(function (m) {
            let cls = "index-dashboard__msg-bubble";
            if (m.mine) cls += " index-dashboard__msg-bubble--mine";
            if (m.isInternal) cls += " index-dashboard__msg-bubble--internal";
            return React.createElement("div", {
              key: m.id,
              className: "index-dashboard__msg-row" + (m.mine ? " index-dashboard__msg-row--mine" : ""),
            },
              React.createElement("div", { className: cls }, m.text),
              React.createElement("span", { className: "index-dashboard__msg-time" }, timeStamp(m.createdAt)),
            );
          }),
      ),
      sendErr ? React.createElement("div", { className: "index-dashboard__error", style: { margin: "0 0.75rem 0.5rem" } }, sendErr) : null,
      React.createElement("div", { className: "index-dashboard__msg-composer" },
        React.createElement("textarea", {
          className: "index-dashboard__textarea index-dashboard__msg-input",
          rows: 1,
          value: input,
          placeholder: "write a message\u2026",
          onChange: function (e) { setInput(e.target.value); },
          onKeyDown: function (e) {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
          },
        }),
        React.createElement("button", {
          type: "button",
          className: "index-dashboard__msg-send",
          "aria-label": "Send",
          disabled: sending || !input.trim() || !convId,
          onClick: send,
        }, "\u2191"),
      ),
    );
  }

  function PersonPane(props) {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const person = props.person;
    const userId = person && person.userId;
    const tabState = useState(person && person.view === "chat" ? "chat" : "summary");
    const tab = tabState[0];
    const setTab = tabState[1];
    const profileState = useState(null);
    const profile = profileState[0];
    const setProfile = profileState[1];
    const sharedState = useState(null);
    const shared = sharedState[0];
    const setShared = sharedState[1];
    const oppsState = useState(null);
    const opps = oppsState[0];
    const setOpps = oppsState[1];
    const openOppState = useState((person && person.openOppId) || null);
    const openOpp = openOppState[0];
    const setOpenOpp = openOppState[1];
    const turnsByOppState = useState({});
    const turnsByOpp = turnsByOppState[0];
    const setTurnsByOpp = turnsByOppState[1];
    const showClosedState = useState(false);
    const showClosed = showClosedState[0];
    const setShowClosed = showClosedState[1];
    const chatCountState = useState(0);
    const chatCount = chatCountState[0];
    const setChatCount = chatCountState[1];

    useEffect(function () {
      setTab(person && person.view === "chat" ? "chat" : "summary");
      setOpenOpp((person && person.openOppId) || null);
      setShowClosed(false);
      setChatCount(0);
    }, [userId, person && person.opportunityId, person && person.view, person && person.openOppId]);

    useEffect(function () {
      if (!userId || (person && person.notOnIndex)) { setProfile(null); setShared(null); return undefined; }
      let alive = true;
      setProfile(null);
      setShared(null);
      fetchPluginJSON(API + "/profile/" + encodeURIComponent(userId))
        .then(function (p) { if (alive && p && p.success !== false && p.profile) setProfile(p.profile); })
        .catch(function () {});
      fetchPluginJSON(API + "/networks/shared/" + encodeURIComponent(userId))
        .then(function (p) { if (alive && p && p.success !== false) setShared(Array.isArray(p.networks) ? p.networks : []); })
        .catch(function () { if (alive) setShared([]); });
      return function () { alive = false; };
    }, [userId, person && person.notOnIndex]);

    useEffect(function () {
      if (!userId) { setOpps(null); return undefined; }
      let alive = true;
      let fullDone = false;
      setOpps(null);
      fetchPluginJSON(API + "/opportunities?peerUserId=" + encodeURIComponent(userId) + "&presentation=skeleton")
        .then(function (p) { if (alive && !fullDone && p && p.success !== false && Array.isArray(p.items)) setOpps(p.items); })
        .catch(function () {});
      fetchPluginJSON(API + "/opportunities?peerUserId=" + encodeURIComponent(userId))
        .then(function (p) {
          fullDone = true;
          if (alive && p && p.success !== false && Array.isArray(p.items)) setOpps(p.items);
        })
        .catch(function () { if (alive) setOpps(function (cur) { return cur || []; }); });
      return function () { alive = false; };
    }, [userId]);

    useEffect(function () {
      if (!openOpp || turnsByOpp[openOpp]) return undefined;
      let alive = true;
      setTurnsByOpp(function (prev) { return Object.assign({}, prev, { [openOpp]: { loading: true, turns: [] } }); });
      fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(openOpp) + "/negotiation")
        .then(function (p) {
          if (!alive) return;
          const turns = p && p.negotiation && Array.isArray(p.negotiation.turns) ? p.negotiation.turns : [];
          setTurnsByOpp(function (prev) { return Object.assign({}, prev, { [openOpp]: { loading: false, turns: turns } }); });
        })
        .catch(function () {
          if (alive) setTurnsByOpp(function (prev) { return Object.assign({}, prev, { [openOpp]: { loading: false, turns: [], error: true } }); });
        });
      return function () { alive = false; };
    }, [openOpp]);

    if (!person) return null;
    const displayName = (profile && profile.name) || person.name || "Member";
    const displayAvatar = (profile && profile.avatar) || person.avatar;
    const first = displayName.split(/\s+/)[0] || "them";
    const knownConvId = person.conversationId || (userId && props.peerChats && props.peerChats[userId]) || null;
    const decision = props.decisions && props.decisions[person.key];
    const hasChat = !!knownConvId || decision === "accepted" || person.stage === "chat";
    const canChat = hasChat && !!userId && !person.notOnIndex;
    const awaiting = person.stage === "awaiting" && !decision && !knownConvId;
    const busy = !!(props.actingId && person.entries && person.entries.some(function (e) { return e.opportunityId === props.actingId; }));
    const socials = profile && profile.socials ? displayProfileSocials(profile.socials) : [];

    const allOpps = (opps && opps.length) ? opps : (Array.isArray(person.entries) ? person.entries : []);
    const ranked = allOpps.map(function (item) {
      const st = stageOfItem(item, !!knownConvId);
      const label = st === "chat" ? "accepted"
        : st === "awaiting" ? "waiting on you"
        : st === "talks" ? "in progress"
        : (item.status === "rejected" ? "not a fit" : "missed");
      return { item: item, stage: st, label: label };
    }).sort(function (a, b) { return (STAGE_RANK[a.stage] || 0) - (STAGE_RANK[b.stage] || 0); });
    const liveOpps = ranked.filter(function (r) { return r.stage !== "closed"; });
    const closedOpps = ranked.filter(function (r) { return r.stage === "closed"; });

    function renderOppRow(row) {
      const item = row.item;
      const isOpen = openOpp === item.opportunityId;
      const headline = item.headline || item.mainText || "an opportunity";
      const why = item.personalizedSummary || (item.mainText && item.mainText !== headline ? item.mainText : "");
      const turnState = turnsByOpp[item.opportunityId];
      return React.createElement("div", {
        key: item.opportunityId,
        className: "idx-orow" + (isOpen ? " idx-orow--open" : "") + (row.stage === "closed" ? " idx-orow--closed" : ""),
      },
        React.createElement("button", {
          type: "button",
          className: "idx-orow__head",
          "aria-expanded": isOpen ? "true" : "false",
          onClick: function () { setOpenOpp(isOpen ? null : item.opportunityId); },
        },
          React.createElement("span", { className: "idx-orow__meta" },
            React.createElement("span", { className: "idx-status idx-status--" + row.stage }, row.label),
            item.createdAt ? React.createElement("span", { className: "idx-via" }, shortDateText(item.createdAt)) : null,
            React.createElement("span", { className: "idx-orow__chev", "aria-hidden": "true" }, isOpen ? "\u25be" : "\u203a"),
          ),
          React.createElement("span", { className: "idx-orow__title" }, headline),
        ),
        isOpen
          ? React.createElement("div", { className: "idx-orow__log" },
            why ? React.createElement("p", { className: "idx-orow__why" }, why) : null,
            !turnState || turnState.loading
              ? React.createElement("div", { className: "idx-via" }, "loading agent log\u2026")
              : turnState.turns && turnState.turns.length
              ? React.createElement("div", { className: "idx-alog" },
                React.createElement("div", { className: "idx-alog__rail" },
                  turnState.turns.map(function (t, i) {
                    const own = t.side === "mine" || String(t.speaker || "").toLowerCase().indexOf("your") === 0;
                    return React.createElement("div", { key: i, className: "idx-alog__le" + (own ? " idx-alog__le--own" : "") },
                      React.createElement("div", { className: "idx-alog__lh" },
                        t.speaker || "agent",
                        t.createdAt ? React.createElement("time", null, " \u00b7 " + shortDateText(t.createdAt)) : null,
                      ),
                      React.createElement("div", { className: "idx-alog__lm" }, t.text || ""),
                    );
                  }),
                ),
              )
              : React.createElement("div", { className: "idx-via" }, "no agent turns yet."),
          )
          : null,
      );
    }

    const chatOff = canChat ? null
      : person.stage === "awaiting" ? ("accept and your chat with " + first + " starts right here.")
      : person.notOnIndex || !userId ? (first + " isn't on index yet. the chat opens here once they join.")
      : person.stage === "closed" ? "this one is closed."
      : "opens here once you both accept.";

    return React.createElement("aside", { className: "idx-pane" + (props.grow ? " idx-pane--grow" : ""), "aria-label": "you and " + first },
      React.createElement("header", { className: "idx-pane__head" },
        !props.pinned && props.onClose
          ? React.createElement("button", { type: "button", className: "idx-pane__close", "aria-label": "Close (Esc)", title: "Close (Esc)", onClick: props.onClose }, "\u00d7")
          : null,
        React.createElement("div", { className: "idx-pane__id" },
          React.createElement(UserAvatar, { id: userId || person.opportunityId || displayName, name: displayName, avatar: displayAvatar, className: "idx-pane__avatar" }),
          React.createElement("div", { className: "idx-pane__who" },
            React.createElement("div", { className: "idx-pane__name" }, displayName),
            React.createElement("div", { className: "idx-pane__sub" },
              person.notOnIndex ? "not on index yet"
                : (profile && profile.username ? "@" + profile.username : (profile && profile.location) || ""),
            ),
          ),
          awaiting
            ? React.createElement("div", { className: "idx-actions idx-pane__acts" },
              React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: busy, onClick: function () { if (props.onDecide) props.onDecide(person, "accepted"); } }, busy ? "accepting\u2026" : "accept"),
              React.createElement("button", { type: "button", className: "idx-btn-sm", disabled: busy, onClick: function () { if (props.onDecide) props.onDecide(person, "rejected"); } }, "pass"),
            )
            : null,
        ),
        React.createElement("div", { className: "idx-pane__tabs", role: "tablist" },
          React.createElement("button", { type: "button", role: "tab", className: "idx-pane__tab" + (tab === "summary" ? " idx-pane__tab--on" : ""), "aria-selected": tab === "summary" ? "true" : "false", onClick: function () { setTab("summary"); } }, "summary"),
          React.createElement("button", { type: "button", role: "tab", className: "idx-pane__tab" + (tab === "chat" ? " idx-pane__tab--on" : ""), "aria-selected": tab === "chat" ? "true" : "false", onClick: function () { setTab("chat"); } },
            "chat",
            canChat && chatCount > 0 ? React.createElement("span", { className: "idx-pane__tab-n" }, String(chatCount)) : null,
          ),
        ),
      ),
      tab === "chat"
        ? (canChat
          ? React.createElement("div", { className: "idx-chat-wrap" },
            React.createElement(InlineDmThread, {
              key: (knownConvId || "") + ":" + (userId || ""),
              conversationId: knownConvId,
              peerUserId: userId,
              currentUserId: props.currentUserId,
              onCount: setChatCount,
              onRead: props.onConversationRead,
            }),
          )
          : React.createElement("div", { className: "idx-chat-wrap" },
            React.createElement("div", { className: "idx-chat-well" },
              React.createElement("div", { className: "idx-chat-wait" }, chatOff),
            ),
            awaiting
              ? React.createElement("div", { className: "idx-chat-wellbar" },
                React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: busy, onClick: function () { if (props.onDecide) props.onDecide(person, "accepted"); } }, busy ? "accepting\u2026" : "accept"),
                React.createElement("button", { type: "button", className: "idx-btn-sm", disabled: busy, onClick: function () { if (props.onDecide) props.onDecide(person, "rejected"); } }, "pass"),
              )
              : null,
          ))
        : React.createElement("div", { className: "idx-pane__body" },
          userId && !person.notOnIndex
            ? React.createElement(React.Fragment, null,
              React.createElement("h4", { className: "idx-pane__h4" }, "bio"),
              React.createElement("p", { className: "idx-pane__p" },
                profile ? (profile.intro || "no bio yet.") : "loading bio\u2026",
              ),
              profile && profile.location
                ? React.createElement(React.Fragment, null,
                  React.createElement("h4", { className: "idx-pane__h4" }, "based in"),
                  React.createElement("p", { className: "idx-pane__p" }, profile.location),
                )
                : null,
              socials.length
                ? React.createElement(React.Fragment, null,
                  React.createElement("h4", { className: "idx-pane__h4" }, "elsewhere"),
                  React.createElement("div", { className: "idx-pane__tags" },
                    socials.map(function (s, i) {
                      return React.createElement("a", {
                        key: s.href || String(i),
                        className: "idx-pane__tag",
                        href: s.href,
                        target: "_blank",
                        rel: "noopener noreferrer",
                      }, s.handle || s.label);
                    }),
                  ),
                )
                : null,
              shared && shared.length
                ? React.createElement(React.Fragment, null,
                  React.createElement("h4", { className: "idx-pane__h4" }, "networks"),
                  React.createElement("div", { className: "idx-pane__tags" },
                    shared.map(function (n) {
                      const count = (n._count && n._count.members) || n.memberCount;
                      return React.createElement("span", { key: n.id || n.title, className: "idx-pane__tag" },
                        n.title + (count ? " \u00b7 " + count : ""),
                      );
                    }),
                  ),
                )
                : null,
            )
            : null,
          React.createElement("h4", { className: "idx-pane__h4" }, "opportunities"),
          opps === null && !allOpps.length
            ? React.createElement("div", { className: "idx-via" }, "loading opportunities\u2026")
            : !ranked.length
            ? React.createElement("div", { className: "idx-via" }, "nothing between you two yet.")
            : React.createElement("div", { className: "idx-olist" },
              liveOpps.map(renderOppRow),
              closedOpps.length
                ? React.createElement("button", {
                  type: "button",
                  className: "idx-ofold",
                  "aria-expanded": showClosed ? "true" : "false",
                  onClick: function () { setShowClosed(function (v) { return !v; }); },
                }, closedOpps.length + " closed " + (showClosed ? "\u25be" : "\u203a"))
                : null,
              showClosed ? closedOpps.map(renderOppRow) : null,
            ),
        ),
    );
  }

  function HomeView(props) {
    const wireOpenState = React.useState(false);
    const wireOpen = wireOpenState[0];
    const setWireOpen = wireOpenState[1];
    const showAllQsState = React.useState(false);
    const showAllQs = showAllQsState[0];
    const setShowAllQs = showAllQsState[1];
    const showAllWaitState = React.useState(false);
    const showAllWait = showAllWaitState[0];
    const setShowAllWait = showAllWaitState[1];
    const nowState = React.useState(function () { return Date.now(); });
    const now = nowState[0];
    const setNow = nowState[1];
    React.useEffect(function () {
      const t = window.setInterval(function () { setNow(Date.now()); }, 30000);
      return function () { window.clearInterval(t); };
    }, []);

    const questions = props.questions || [];
    const waitingPeople = props.waitingPeople || [];
    const talkingPeople = props.talkingPeople || [];
    const negotiations = props.negotiations || [];
    const currentUser = props.currentUser || null;
    const first = currentUser && currentUser.name ? currentUser.name.split(/\s+/)[0].toLowerCase() : "";
    const greeting = (first ? "hi " + first + ". " : "hi. ") + HOME_STATUS_LINE;

    const negoByOpp = {};
    negotiations.forEach(function (n) { if (n && n.opportunityId) negoByOpp[n.opportunityId] = n; });

    const lastMoveByPerson = {};
    talkingPeople.forEach(function (p) {
      p.entries.forEach(function (e) {
        if (e._stage !== "talks") return;
        const nego = negoByOpp[e.opportunityId];
        const turn = nego && nego.lastTurn;
        if (!nego || !turn) return;
        const prev = lastMoveByPerson[p.key];
        if (!prev || Date.parse(turn.createdAt) > Date.parse(prev.turn.createdAt)) {
          lastMoveByPerson[p.key] = { entry: e, nego: nego, turn: turn };
        }
      });
    });
    const sortedTalking = talkingPeople.slice().sort(function (a, b) {
      const ta = lastMoveByPerson[a.key] ? Date.parse(lastMoveByPerson[a.key].turn.createdAt) : 0;
      const tb = lastMoveByPerson[b.key] ? Date.parse(lastMoveByPerson[b.key].turn.createdAt) : 0;
      return tb - ta;
    });

    const visibleQs = showAllQs ? questions : questions.slice(0, 3);
    const visibleWaiting = showAllWait ? waitingPeople : waitingPeople.slice(0, 5);
    const pendingWaitingCount = waitingPeople.filter(function (p) { return !props.decisions[p.key]; }).length;
    const isBrandNew = props.intentsLoaded && !(props.intents && props.intents.length) && props.questionsLoaded && !questions.length && props.oppsLoaded && !waitingPeople.length && !talkingPeople.length;

    if (isBrandNew) {
      return React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" },
          React.createElement("header", { className: "idx-page-head" },
            React.createElement("h1", { className: "idx-page-title" }, greeting),
            React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: props.onNewIntent }, "+ new intent"),
          ),
          React.createElement("div", { className: "idx-empty-inline" },
            React.createElement("p", { className: "idx-welcome__title" }, "welcome to index."),
            React.createElement("p", { className: "idx-welcome__copy" }, "tell your agent who you want to meet. it goes looking, talks to other agents, and brings you the people worth meeting."),
            React.createElement("div", { className: "idx-actions" },
              React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: props.onNewIntent }, "+ start an intent"),
            ),
          ),
        ),
      );
    }

    return React.createElement("div", { className: "idx-page-scroll" },
      React.createElement("div", { className: "idx-page-col" },
        React.createElement("header", { className: "idx-page-head" },
          React.createElement("h1", { className: "idx-page-title" }, greeting),
          React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: props.onNewIntent }, "+ new intent"),
        ),

        props.actionError ? React.createElement("div", { className: "index-dashboard__error", style: { margin: "0 20px 12px" } }, props.actionError) : null,

        React.createElement("div", { className: "idx-sec-head", id: "idx-home-q" },
          React.createElement("span", null, "agents are asking you \u00b7 " + (props.questionsLoaded ? questions.length : "\u2026")),
          questions.length > 3
            ? React.createElement("button", { type: "button", className: "idx-open", onClick: function () { setShowAllQs(function (v) { return !v; }); } }, showAllQs ? "show fewer" : "show all \u203a")
            : null,
        ),
        !props.questionsLoaded
          ? React.createElement("div", { className: "idx-empty-inline" }, "loading questions\u2026")
          : questions.length === 0
          ? React.createElement("div", { className: "idx-empty-inline" }, "nothing to answer yet. your agent asks here when it needs a call from you.")
          : visibleQs.map(function (q) {
            return React.createElement(HomeQuestionCard, { key: q.groupId || q.id, question: q, onAnswer: props.onAnswerQuestion });
          }),

        React.createElement("div", { className: "idx-sec-head", id: "idx-home-w" },
          React.createElement("span", null, "agents agreed. your call \u00b7 " + (props.oppsLoaded ? pendingWaitingCount : "\u2026")),
          waitingPeople.length > 5
            ? React.createElement("button", { type: "button", className: "idx-open", onClick: function () { setShowAllWait(function (v) { return !v; }); } }, showAllWait ? "show fewer" : "show all \u203a")
            : null,
        ),
        !props.oppsLoaded && !waitingPeople.length
          ? React.createElement("div", { className: "idx-empty-inline" }, "loading people\u2026")
          : waitingPeople.length === 0
          ? React.createElement("div", { className: "idx-empty-inline" }, "nobody yet. your agents are still looking.")
          : visibleWaiting.map(function (person) {
            const lead = person.entries[0];
            const blurb = lead.headline || lead.mainText || "";
            const dec = props.decisions[person.key];
            const isOpen = props.activePerson && props.activePerson.key === person.key;
            const busy = person.entries.some(function (e) { return e.opportunityId === props.actingId; });
            const canChat = dec === "accepted" && !!person.userId && !person.notOnIndex;
            return React.createElement("div", {
              key: person.key,
              className: "idx-card" + (isOpen ? " idx-card--on" : ""),
              onClick: function (e) {
                if (e.target.closest("a, button, input")) return;
                props.onSelectPerson(isOpen ? null : person, "summary");
              },
            },
              React.createElement(UserAvatar, { id: person.userId || person.key, name: person.name, avatar: person.avatar, className: "idx-card__avatar" }),
              React.createElement("div", { className: "idx-card__body" },
                lead.introducer
                  ? React.createElement("div", { className: "idx-intro-line" }, lead.introducer.name.split(" ")[0] + " introduced you")
                  : null,
                React.createElement("div", { className: "idx-card__row" },
                  React.createElement("b", null, person.name),
                  person.notOnIndex ? React.createElement("span", { className: "idx-via" }, "\u00b7 not on index") : null,
                  canChat
                    ? React.createElement("button", { type: "button", className: "idx-open", onClick: function () { props.onSelectPerson(person, "chat"); } }, "open chat \u203a")
                    : null,
                ),
                blurb ? React.createElement("div", { className: "idx-blurb" }, blurb) : null,
                !dec
                  ? React.createElement("div", { className: "idx-actions" },
                    React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: busy, onClick: function () { props.onDecide(person, "accepted"); } }, busy ? "accepting\u2026" : "accept"),
                    React.createElement("button", { type: "button", className: "idx-btn-sm", disabled: busy, onClick: function () { props.onDecide(person, "rejected"); } }, "pass"),
                  )
                  : null,
              ),
            );
          }),

        talkingPeople.length > 0
          ? React.createElement(React.Fragment, null,
            React.createElement("div", { className: "idx-sec-head", id: "idx-home-p" },
              React.createElement("span", null, "in progress"),
            ),
            React.createElement("div", {
              className: "idx-wire-strip",
              onClick: function (e) { if (!e.target.closest("button")) setWireOpen(function (v) { return !v; }); },
            },
              React.createElement("span", { className: "idx-stack" },
                talkingPeople.slice(0, 5).map(function (p) {
                  return React.createElement(UserAvatar, { key: p.key, id: p.userId || p.key, name: p.name, avatar: p.avatar, className: "idx-stack__av" });
                }),
              ),
              React.createElement("span", { className: "idx-wire-strip__text" },
                "your agent is talking with " + talkingPeople.length + " " + (talkingPeople.length === 1 ? "person" : "people"),
              ),
              React.createElement("button", {
                type: "button",
                className: "idx-open",
                "aria-expanded": wireOpen ? "true" : "false",
                onClick: function () { setWireOpen(function (v) { return !v; }); },
              }, wireOpen ? "show fewer" : "see all \u203a"),
            ),
            wireOpen
              ? React.createElement("div", { className: "idx-wire-rows" },
                sortedTalking.map(function (person) {
                  const move = lastMoveByPerson[person.key];
                  const entry = (move && move.entry) || person.entries.filter(function (e) { return e._stage === "talks"; })[0] || person.entries[0];
                  const isOpen = props.activePerson && props.activePerson.key === person.key;
                  let line = entry.headline || entry.mainText || "agents talking";
                  if (move) {
                    const words = moveWordsFor(move.turn.action, move.turn.seatUserId === (currentUser && currentUser.id));
                    const cpFirst = ((move.nego.counterparty && move.nego.counterparty.name) || person.name).split(" ")[0];
                    line = words.before + cpFirst + words.after + ": " + gistSentence(move.turn.message);
                  }
                  return React.createElement("div", {
                    key: person.key,
                    className: "idx-wire-row" + (isOpen ? " idx-wire-row--on" : ""),
                    onClick: function (e) {
                      if (e.target.closest("button")) return;
                      props.onSelectPerson(person, "summary", entry.opportunityId);
                    },
                  },
                    React.createElement(UserAvatar, { id: person.userId || person.key, name: person.name, avatar: person.avatar, className: "idx-card__avatar idx-card__avatar--sm" }),
                    React.createElement("div", { className: "idx-wire-row__body" },
                      React.createElement("div", { className: "idx-card__row" },
                        React.createElement("b", null, person.name),
                        move ? React.createElement("span", { className: "idx-via" }, "\u00b7 " + agoText(move.turn.createdAt, now)) : null,
                      ),
                      React.createElement("div", { className: "idx-blurb idx-blurb--clamp" }, line),
                    ),
                    React.createElement("button", {
                      type: "button",
                      className: "idx-open",
                      onClick: function () { props.onSelectPerson(person, "summary", entry.opportunityId); },
                    }, "agent log \u203a"),
                  );
                }),
              )
              : null,
          )
          : null,
      ),
    );
  }

  function IntentsListView(props) {
    const filterState = React.useState("all");
    const filter = filterState[0];
    const setFilter = filterState[1];
    const intents = props.intents || [];
    function isPaused(i) { return String(i.lifecycleStatus || i.status || "").toLowerCase() === "paused"; }
    const liveCount = intents.filter(function (i) { return !isPaused(i); }).length;
    const pausedCount = intents.length - liveCount;
    const shown = (filter === "all" ? intents : intents.filter(function (i) { return isPaused(i) === (filter === "paused"); }))
      .slice()
      .sort(function (a, b) {
        const pa = isPaused(a) ? 1 : 0;
        const pb = isPaused(b) ? 1 : 0;
        return pa - pb || String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
      });

    return React.createElement("div", { className: "idx-page-scroll" },
      React.createElement("div", { className: "idx-page-col" },
        React.createElement("header", { className: "idx-page-head idx-page-head--stack" },
          React.createElement("div", { className: "idx-page-head__row" },
            React.createElement("h1", { className: "idx-page-title" }, "intents"),
            React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", onClick: props.onNewIntent }, "+ new intent"),
          ),
          React.createElement("div", { className: "idx-seg", role: "tablist" },
            [["all", "all", intents.length], ["live", "live", liveCount], ["paused", "paused", pausedCount]].map(function (row) {
              return React.createElement("button", {
                key: row[0],
                type: "button",
                className: "idx-seg__btn" + (filter === row[0] ? " idx-seg__btn--on" : ""),
                "aria-pressed": filter === row[0] ? "true" : "false",
                onClick: function () { setFilter(row[0]); },
              }, row[1], React.createElement("span", { className: "idx-seg__n" }, String(row[2])));
            }),
          ),
        ),
        React.createElement("div", { className: "idx-page-list" },
          props.error && !intents.length
            ? React.createElement("div", { className: "idx-empty-inline" }, "couldn't load your intents. ", React.createElement("button", { type: "button", className: "idx-link", onClick: props.onRetry }, "try again"))
            : !intents.length
            ? React.createElement("div", { className: "idx-empty-inline" }, "none yet. ", React.createElement("button", { type: "button", className: "idx-link", onClick: props.onNewIntent }, "write your first intent"))
            : !shown.length
            ? React.createElement("div", { className: "idx-empty-inline" }, filter === "paused" ? "nothing paused." : "nothing live. resume an intent or write a new one.")
            : shown.map(function (intent) {
              const paused = isPaused(intent);
              const waiting = intent.pendingCount || 0;
              return React.createElement("div", {
                key: intent.id,
                className: "idx-card idx-icard" + (paused ? " idx-icard--paused" : ""),
                onClick: function () { props.onSelect(intent.id); },
              },
                React.createElement("div", { className: "idx-card__body" },
                  React.createElement("div", { className: "idx-icard__text" }, intent.title || "Untitled intent"),
                  React.createElement("div", { className: "idx-icard__meta" },
                    paused
                      ? React.createElement("span", { className: "idx-via" }, "paused")
                      : React.createElement("span", { className: "idx-status idx-status--talks" }, "agents in talks"),
                    intent.createdAt ? React.createElement("span", { className: "idx-via" }, " \u00b7 since " + shortDateText(intent.createdAt)) : null,
                  ),
                ),
                !paused && waiting > 0
                  ? React.createElement("span", { className: "idx-badge idx-icard__badge", title: waiting + " waiting on you" }, String(waiting))
                  : null,
              );
            }),
        ),
      ),
    );
  }

  function IntentDetailView(props) {
    const intent = props.intent;
    const armedState = React.useState(false);
    const armed = armedState[0];
    const setArmed = armedState[1];
    const showClosedState = React.useState(false);
    const showClosed = showClosedState[0];
    const setShowClosed = showClosedState[1];

    React.useEffect(function () {
      if (!armed) return undefined;
      const t = window.setTimeout(function () { setArmed(false); }, 4000);
      return function () { window.clearTimeout(t); };
    }, [armed]);

    if (!intent) {
      return React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" },
          React.createElement(EmptyState, { tone: "loading", message: "loading intent\u2026" }),
        ),
      );
    }

    const paused = String(intent.lifecycleStatus || intent.status || "").toLowerCase() === "paused";
    const archiving = props.archivingId === intent.id;
    const allOpps = Array.isArray(intent.opportunities) ? intent.opportunities : [];
    const questions = (props.questions || []).filter(function (q) {
      return q.intentId === intent.id || (Array.isArray(q.intentIds) && q.intentIds.indexOf(intent.id) >= 0);
    });

    const buckets = { awaiting: [], talks: [], chat: [], closed: [] };
    allOpps.forEach(function (opp) {
      const uid = opp.counterpartUserId || opp.userId;
      const hasChat = !!(uid && props.peerChats && props.peerChats[uid]);
      const st = stageOfItem(opp, hasChat);
      const key = personKeyOf(opp);
      if (st === "awaiting" && props.decisions && props.decisions[key] === "rejected") return;
      buckets[st].push({
        key: key,
        userId: uid || null,
        name: opp.name || "Member",
        avatar: opp.avatar || null,
        notOnIndex: !!opp.notOnIndex,
        stage: st,
        opportunityId: opp.opportunityId,
        intentScopeId: intent.id,
        entries: [Object.assign({}, opp, { intentScopeId: intent.id, _stage: st })],
      });
    });
    const waitingCards = buckets.awaiting.concat(buckets.chat);

    function renderPersonCard(person) {
      const lead = person.entries[0];
      const dec = props.decisions && props.decisions[person.key];
      const hasChat = !!(person.userId && props.peerChats && props.peerChats[person.userId]) || dec === "accepted" || person.stage === "chat";
      const canOpenChat = !!person.userId && !person.notOnIndex && hasChat;
      const isOpen = props.activePerson && props.activePerson.key === person.key;
      const busy = props.actingId === lead.opportunityId;
      const chip = person.stage === "talks" ? "agents talking"
        : person.stage === "closed" ? (lead.status === "rejected" ? "not a fit" : "missed")
        : null;
      return React.createElement("div", {
        key: lead.opportunityId,
        className: "idx-card" + (person.stage === "closed" ? " idx-card--closed" : "") + (isOpen ? " idx-card--on" : ""),
        onClick: function (e) {
          if (e.target.closest("a, button, input")) return;
          props.onSelectPerson(isOpen ? null : person, "summary");
        },
      },
        React.createElement(UserAvatar, { id: person.userId || person.key, name: person.name, avatar: person.avatar, className: "idx-card__avatar" }),
        React.createElement("div", { className: "idx-card__body" },
          React.createElement("div", { className: "idx-card__row" },
            React.createElement("b", null, person.name),
            person.notOnIndex ? React.createElement("span", { className: "idx-via" }, "\u00b7 not on index") : null,
            canOpenChat
              ? React.createElement("button", { type: "button", className: "idx-open", onClick: function () { props.onSelectPerson(person, "chat"); } }, "open chat \u203a")
              : (chip ? React.createElement("span", { className: "idx-chip-tag" }, chip) : null),
          ),
          (lead.headline || lead.mainText) ? React.createElement("div", { className: "idx-blurb" }, lead.headline || lead.mainText) : null,
          person.stage === "awaiting" && !hasChat
            ? React.createElement("div", { className: "idx-actions" },
              React.createElement("button", { type: "button", className: "idx-btn-sm idx-btn-sm--go", disabled: busy, onClick: function () { props.onDecide(person, "accepted"); } }, busy ? "accepting\u2026" : "accept"),
              React.createElement("button", { type: "button", className: "idx-btn-sm", disabled: busy, onClick: function () { props.onDecide(person, "rejected"); } }, "pass"),
            )
            : null,
        ),
      );
    }

    const intentTitleText = intent.title || "Untitled intent";
    return React.createElement("div", { className: "idx-page-scroll" },
      React.createElement("div", { className: "idx-page-col" },
        React.createElement("header", { className: "idx-page-head idx-page-head--stack" },
          React.createElement("button", { type: "button", className: "idx-back", onClick: props.onBack }, "\u25c2 intents"),
          React.createElement("div", { className: "idx-page-head__row" },
            React.createElement("h1", { className: "idx-page-title" + (intentTitleText.length > 90 ? " idx-page-title--long" : "") }, intentTitleText),
            React.createElement("div", { className: "idx-actions", style: { marginTop: 0 } },
              React.createElement("button", {
                type: "button",
                className: "idx-btn-sm" + (props.agentOpen ? " idx-btn-sm--on" : ""),
                onClick: props.onToggleAgent,
              }, props.agentOpen ? "hide agent" : "agent chat"),
              React.createElement("button", {
                type: "button",
                className: "idx-btn-sm",
                onClick: function () { setArmed(false); props.onPause(intent.id, paused); },
              }, paused ? "\u25b6 resume" : "\u275a\u275a pause"),
              React.createElement("button", {
                type: "button",
                className: "idx-btn-sm idx-btn-sm--danger",
                disabled: archiving,
                onClick: function () {
                  if (!armed) { setArmed(true); return; }
                  setArmed(false);
                  props.onArchive(intent.id);
                },
              }, archiving ? "archiving\u2026" : (armed ? "archive, sure?" : "archive")),
            ),
          ),
          React.createElement("div", { className: "idx-page-sub" },
            React.createElement("span", { className: "idx-sdot" + (paused ? " idx-sdot--off" : "") }),
            paused ? "paused, your agent isn't looking" : "live, your agent is looking in the background",
            intent.createdAt ? " \u00b7 since " + shortDateText(intent.createdAt) : "",
          ),
        ),
        props.actionError ? React.createElement("div", { className: "index-dashboard__error", style: { marginBottom: "0.75rem" } }, props.actionError) : null,

        questions.length > 0
          ? React.createElement(React.Fragment, null,
            React.createElement("div", { className: "idx-sec-head" }, React.createElement("span", null, "questions \u00b7 " + questions.length)),
            questions.map(function (q) {
              return React.createElement(HomeQuestionCard, { key: q.groupId || q.id, question: q, onAnswer: props.onAnswerQuestion });
            }),
          )
          : null,

        intent.radarError && !allOpps.length
          ? React.createElement(EmptyState, { tone: "error", message: "couldn't load people.", action: { label: "try again", onClick: props.onRetryRadar } })
          : props.radarLoading && !allOpps.length
          ? React.createElement("div", { className: "idx-empty-inline" }, "loading people\u2026")
          : React.createElement(React.Fragment, null,
            React.createElement("div", { className: "idx-sec-head" }, React.createElement("span", null, "waiting on you \u00b7 " + waitingCards.length)),
            waitingCards.length
              ? waitingCards.map(renderPersonCard)
              : React.createElement("div", { className: "idx-empty-inline" },
                buckets.talks.length ? "good things are in the works. your agent is talking with people right now."
                  : paused ? "this intent is paused, so your agent isn't looking right now."
                  : "nobody yet. your agent is still looking.",
              ),
            buckets.talks.length > 0
              ? React.createElement(React.Fragment, null,
                React.createElement("div", { className: "idx-sec-head" }, React.createElement("span", null, "in progress \u00b7 " + buckets.talks.length)),
                buckets.talks.map(renderPersonCard),
              )
              : null,
            buckets.closed.length > 0
              ? React.createElement(React.Fragment, null,
                React.createElement("div", { className: "idx-sec-head" },
                  React.createElement("span", null, "closed \u00b7 " + buckets.closed.length),
                  React.createElement("button", { type: "button", className: "idx-open", onClick: function () { setShowClosed(function (v) { return !v; }); } }, showClosed ? "hide" : "show all \u203a"),
                ),
                showClosed ? buckets.closed.map(renderPersonCard) : null,
              )
              : null,
          ),
      ),
    );
  }

  function ConversationsView(props) {
    const queryState = React.useState("");
    const query = queryState[0];
    const setQuery = queryState[1];
    const convs = props.conversations || [];
    const activeId = props.activeId || (convs[0] && convs[0].id) || null;
    const readMap = (function () {
      try { return JSON.parse(window.localStorage.getItem("index_msg_read") || "{}") || {}; }
      catch (e) { return {}; }
    })();
    const needle = query.trim().toLowerCase();
    const filtered = needle
      ? convs.filter(function (c) {
        return String(c.title || "").toLowerCase().indexOf(needle) >= 0
          || String(c.lastMessagePreview || "").toLowerCase().indexOf(needle) >= 0;
      })
      : convs;
    const activeConv = convs.filter(function (c) { return c.id === activeId; })[0] || null;
    const activePerson = activeConv
      ? {
        key: activeConv.counterpartUserId || activeConv.id,
        userId: activeConv.counterpartUserId || null,
        name: activeConv.counterpartName || activeConv.title || "Conversation",
        avatar: activeConv.avatar || null,
        stage: "chat",
        conversationId: activeConv.id,
        view: "chat",
      }
      : null;

    if (!props.loading && !props.failed && convs.length === 0) {
      return React.createElement("div", { className: "idx-page-scroll" },
        React.createElement("div", { className: "idx-page-col" },
          React.createElement("header", { className: "idx-page-head" },
            React.createElement("h1", { className: "idx-page-title" }, "conversations"),
          ),
          React.createElement(EmptyState, {
            message: "no conversations yet. a chat opens when you and someone both accept an intro.",
            action: { label: "start an intent", onClick: props.onNewIntent },
          }),
        ),
      );
    }

    return React.createElement("div", { className: "idx-split" },
      React.createElement("div", { className: "idx-split__list" },
        React.createElement("div", { className: "idx-split__search" },
          React.createElement("input", {
            type: "search",
            className: "index-dashboard__msg-search",
            placeholder: "\u2315 search conversations\u2026",
            value: query,
            onChange: function (e) { setQuery(e.target.value); },
            "aria-label": "Search conversations",
          }),
        ),
        React.createElement("div", { className: "idx-split__scroll" },
          props.loading && !convs.length
            ? React.createElement(EmptyState, { tone: "loading", message: "loading conversations\u2026" })
            : props.failed && !convs.length
            ? React.createElement(EmptyState, { tone: "error", message: "couldn't load conversations.", action: { label: "try again", onClick: props.onRetry } })
            : filtered.length === 0
            ? React.createElement(EmptyState, { message: "no matches." })
            : filtered.map(function (c) {
              const on = c.id === activeId;
              const unreadN = Number(c.unreadCount || 0);
              return React.createElement("button", {
                key: c.id,
                type: "button",
                className: "idx-conv-row" + (on ? " idx-conv-row--on" : ""),
                onClick: function () { props.onSelect(c.id); },
              },
                React.createElement(UserAvatar, {
                  id: c.counterpartUserId || c.id,
                  name: c.counterpartName || c.title,
                  avatar: c.avatar,
                  className: "idx-card__avatar",
                }),
                React.createElement("span", { className: "idx-conv-row__body" },
                  React.createElement("span", { className: "idx-conv-row__top" },
                    React.createElement("span", { className: "idx-conv-row__name" }, c.title || "Conversation"),
                    React.createElement("span", { className: "idx-conv-row__time" }, timeStamp(c.lastMessageAt, true)),
                  ),
                  React.createElement("span", { className: "idx-conv-row__preview" }, c.lastMessagePreview || "no messages yet."),
                ),
                unreadN > 0 ? React.createElement("span", { className: "idx-badge" }, String(unreadN)) : null,
              );
            }),
        ),
      ),
      activePerson
        ? React.createElement(PersonPane, {
          key: activePerson.conversationId,
          person: activePerson,
          pinned: true,
          grow: true,
          currentUserId: props.currentUserId,
          peerChats: props.peerChats,
          decisions: props.decisions,
          onConversationRead: props.onConversationRead,
        })
        : React.createElement("div", { className: "idx-pane idx-pane--grow" },
          React.createElement("div", { className: "idx-pane__body" },
            React.createElement(EmptyState, { message: "pick a conversation." }),
          ),
        ),
    );
  }

  function IndexNetworkDashboard() {
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const initial = parseView();
    const rootRef = useRef(null);
    const scheme = useColorScheme(rootRef);
    SCHEME = scheme;

    const viewState = useState(initial.view || "home");
    const view = viewState[0];
    const setView = viewState[1];
    const selectedState = useState(initial.intentId);
    const selectedId = selectedState[0];
    const setSelectedId = selectedState[1];
    const messagesTargetState = useState(initial.messagesTarget || null);
    const messagesTarget = messagesTargetState[0];
    const setMessagesTarget = messagesTargetState[1];
    const activePersonState = useState(initial.viewUserId ? { key: initial.viewUserId, userId: initial.viewUserId, name: "Member", stage: "talks", entries: [] } : null);
    const activePerson = activePersonState[0];
    const setActivePerson = activePersonState[1];
    const intentAgentOpenState = useState(false);
    const intentAgentOpen = intentAgentOpenState[0];
    const setIntentAgentOpen = intentAgentOpenState[1];

    const summaryState = useState(null);
    const summary = summaryState[0];
    const setSummary = summaryState[1];
    const questionsState = useState([]);
    const questions = questionsState[0];
    const setQuestions = questionsState[1];
    const questionsLoadedState = useState(false);
    const questionsLoaded = questionsLoadedState[0];
    const setQuestionsLoaded = questionsLoadedState[1];
    const answeredQsState = useState({});
    const answeredQs = answeredQsState[0];
    const setAnsweredQs = answeredQsState[1];
    const allOppsState = useState([]);
    const allOpps = allOppsState[0];
    const setAllOpps = allOppsState[1];
    const oppsLoadedState = useState(false);
    const oppsLoaded = oppsLoadedState[0];
    const setOppsLoaded = oppsLoadedState[1];
    const negotiationsState = useState([]);
    const negotiations = negotiationsState[0];
    const setNegotiations = negotiationsState[1];
    const decisionsState = useState({});
    const decisions = decisionsState[0];
    const setDecisions = decisionsState[1];

    const networksState = useState(null);
    const networks = networksState[0];
    const setNetworks = networksState[1];
    const networksFailedState = useState(false);
    const networksFailed = networksFailedState[0];
    const setNetworksFailed = networksFailedState[1];
    const intentDetailsState = useState({});
    const intentDetails = intentDetailsState[0];
    const setIntentDetails = intentDetailsState[1];
    const radarLoadingState = useState(false);
    const radarLoading = radarLoadingState[0];
    const setRadarLoading = radarLoadingState[1];
    const needsOnboardingState = useState(false);
    const needsOnboarding = needsOnboardingState[0];
    const setNeedsOnboarding = needsOnboardingState[1];
    const loadingState = useState(true);
    const loading = loadingState[0];
    const setLoading = loadingState[1];
    const errorState = useState(null);
    const error = errorState[0];
    const setError = errorState[1];
    const actionErrorState = useState(null);
    const actionError = actionErrorState[0];
    const setActionError = actionErrorState[1];
    const actingState = useState(null);
    const actingId = actingState[0];
    const setActingId = actingState[1];
    const joiningState = useState(null);
    const joiningId = joiningState[0];
    const setJoiningId = joiningState[1];
    const networkRequestsState = useState([]);
    const networkRequests = networkRequestsState[0];
    const setNetworkRequests = networkRequestsState[1];
    // Bumped when the networks tab is picked, so it opens on the list rather than a network left open.
    const networksNavState = useState(0);
    const networksNav = networksNavState[0];
    const setNetworksNav = networksNavState[1];
    const createOpenState = useState(false);
    const createOpen = createOpenState[0];
    const setCreateOpen = createOpenState[1];
    // New intent is a page, not a modal: closing it returns to the view it was opened from.
    const newIntentFromRef = useRef("home");
    const editingRequestState = useState(null);
    const editingRequest = editingRequestState[0];
    const setEditingRequest = editingRequestState[1];
    const focusQuestionState = useState(0);
    const focusQuestion = focusQuestionState[0];
    const setFocusQuestion = focusQuestionState[1];
    const archivingState = useState(null);
    const archivingId = archivingState[0];
    const setArchivingId = archivingState[1];

    const conversationsState = useState([]);
    const conversations = conversationsState[0];
    const setConversations = conversationsState[1];
    const convsLoadingState = useState(true);
    const convsLoading = convsLoadingState[0];
    const setConvsLoading = convsLoadingState[1];
    const convsFailedState = useState(false);
    const convsFailed = convsFailedState[0];
    const setConvsFailed = convsFailedState[1];
    const unreadCountState = useState(0);
    const unreadCount = unreadCountState[0];
    const setUnreadCount = unreadCountState[1];
    const peerChatsState = useState({});
    const peerChats = peerChatsState[0];
    const setPeerChats = peerChatsState[1];

    const toastState = useState(null);
    const toast = toastState[0];
    const setToast = toastState[1];
    const toastTimerRef = useRef(null);
    const toastCommitRef = useRef(null);

    const authState = useState("checking");
    const auth = authState[0];
    const setAuth = authState[1];
    const loadRef = useRef(null);
    const loadIntentDetailRef = useRef(null);
    const selectedIdRef = useRef(selectedId);
    selectedIdRef.current = selectedId;
    const focusAppliedRef = useRef(null);
    const summaryRef = useRef(summary);
    summaryRef.current = summary;
    const shelfReady = !!summary;

    function flushToastCommit() {
      if (toastTimerRef.current) { window.clearTimeout(toastTimerRef.current); toastTimerRef.current = null; }
      if (toastCommitRef.current) { const fn = toastCommitRef.current; toastCommitRef.current = null; fn(); }
    }

    function scheduleUndo(label, commitFn, undoFn) {
      flushToastCommit();
      toastCommitRef.current = commitFn;
      setToast({ label: label, undo: undoFn });
      toastTimerRef.current = window.setTimeout(function () {
        toastTimerRef.current = null;
        const fn = toastCommitRef.current;
        toastCommitRef.current = null;
        setToast(null);
        if (fn) fn();
      }, 4000);
    }

    function triggerUndo() {
      if (toastTimerRef.current) { window.clearTimeout(toastTimerRef.current); toastTimerRef.current = null; }
      toastCommitRef.current = null;
      const current = toast;
      setToast(null);
      if (current && current.undo) current.undo();
    }

    useEffect(function () { return flushToastCommit; }, []);

    function loadQuestions() {
      fetchPluginJSON(API + "/questions")
        .then(function (payload) {
          if (payload && payload.success !== false && Array.isArray(payload.groups)) {
            setQuestions(payload.groups);
          }
          setQuestionsLoaded(true);
        })
        .catch(function () { setQuestionsLoaded(true); });
    }

    function loadAllOpportunities(passive) {
      let fullDone = false;
      const skel = passive
        ? Promise.resolve(null)
        : fetchPluginJSON(API + "/opportunities?presentation=skeleton")
            .then(function (p) {
              if (!fullDone && p && p.success !== false && Array.isArray(p.items)) {
                setAllOpps(p.items);
                setOppsLoaded(true);
              }
            })
            .catch(function () {});
      const full = fetchPluginJSON(API + "/opportunities")
        .then(function (p) {
          fullDone = true;
          if (p && p.success !== false && Array.isArray(p.items)) {
            setAllOpps(p.items);
          }
          setOppsLoaded(true);
        })
        .catch(function () { setOppsLoaded(true); });
      return Promise.all([skel, full]);
    }

    function loadNegotiations() {
      fetchPluginJSON(API + "/negotiations?state=open")
        .then(function (p) {
          if (p && p.success !== false && Array.isArray(p.negotiations)) {
            setNegotiations(p.negotiations);
          }
        })
        .catch(function () {});
    }

    function loadNetworks() {
      setNetworksFailed(false);
      fetchPluginJSON(API + "/networks/home")
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "unreadable");
          setNetworks(payload.networks || { items: [], count: 0, discover: [] });
        })
        .catch(function (e) {
          console.warn("[index] networks read failed", e);
          setNetworksFailed(true);
        });
    }

    function refreshConversations() {
      setConvsFailed(false);
      fetchPluginJSON(API + "/conversations")
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "unreadable");
          const convs = payload.conversations || [];
          setConversations(convs);
          let unread = 0;
          const peers = {};
          convs.forEach(function (c) {
            const n = Number(c.unreadCount || 0);
            if (n > 0) unread += n;
            if (c.counterpartUserId) peers[c.counterpartUserId] = c.id;
          });
          setUnreadCount(unread);
          setPeerChats(peers);
        })
        .catch(function () { setConvsFailed(true); })
        .finally(function () { setConvsLoading(false); });
    }

    function mergeIntentDetail(baseIntent, detail) {
      if (!baseIntent) return null;
      const opps = (detail && detail.opportunities) || [];
      const statusCounts = statusCountsFromOpportunities(opps);
      return Object.assign({}, baseIntent, {
        radarLoaded: !!(detail && detail.opportunities),
        radarError: !!(detail && detail.radarError),
        opportunities: opps,
        opportunityCount: statusCounts.pending || 0,
        totalOpportunityCount: opps.length,
        statusCounts: statusCounts,
      });
    }

    function loadIntentDetail(intentId, passive) {
      if (!intentId) return Promise.resolve();
      if (!passive) setRadarLoading(true);
      const seq = Date.now();
      const radarPath = API + "/intents/" + encodeURIComponent(intentId) + "/radar";
      function mergeDetail(patch) {
        if (selectedIdRef.current !== intentId) return;
        setIntentDetails(function (prev) {
          const existing = prev[intentId] || {};
          return Object.assign({}, prev, { [intentId]: Object.assign({}, existing, patch, { _seq: seq }) });
        });
      }
      let fullDone = false;
      const skeletonPromise = passive
        ? Promise.resolve(null)
        : fetchPluginJSON(radarPath + "?presentation=skeleton")
            .then(function (skeleton) {
              if (fullDone || selectedIdRef.current !== intentId) return;
              if (skeleton && skeleton.success !== false && Array.isArray(skeleton.items)) {
                mergeDetail({ opportunities: skeleton.items });
              }
            })
            .catch(function () { return null; });
      const radarPromise = fetchPluginJSON(radarPath)
        .then(function (radarPayload) {
          fullDone = true;
          if (selectedIdRef.current !== intentId) return;
          if (!radarPayload || radarPayload.success === false) throw new Error((radarPayload && radarPayload.error) || "unreadable");
          mergeDetail({ opportunities: radarPayload.items || [], radarError: false });
        })
        .catch(function (e) {
          console.warn("[index] radar read failed", e);
          mergeDetail({ radarError: true });
        })
        .finally(function () {
          if (selectedIdRef.current === intentId && !passive) setRadarLoading(false);
        });
      return Promise.all([skeletonPromise, radarPromise]);
    }

    function load(quiet) {
      if (quiet !== true) {
        setLoading(true);
        setError(null);
      }
      if (!SDK.fetchJSON && !window.fetch) {
        setError("This Hermes dashboard host does not expose authenticated plugin fetches.");
        setLoading(false);
        return Promise.resolve();
      }
      return fetchPluginJSON(API + "/bootstrap")
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "bootstrap failed");
          setSummary(payload);
          setError(null);
          setNeedsOnboarding(!!(payload.onboarding && payload.onboarding.needsProfileConfirm));
        })
        .catch(function (err) {
          console.warn("[index] bootstrap failed", err);
          setError("couldn't load your dashboard.");
        })
        .finally(function () { setLoading(false); });
    }

    // Group opportunities across all intents into one row per person (web Home parity).
    const groupedPeople = (function () {
      const map = {};
      const order = [];
      allOpps.forEach(function (item) {
        const key = personKeyOf(item);
        if (!key) return;
        const hasChat = !!(item.counterpartUserId && peerChats[item.counterpartUserId]);
        const entry = Object.assign({}, item, { _stage: stageOfItem(item, hasChat) });
        if (!map[key]) { map[key] = []; order.push(key); }
        map[key].push(entry);
      });
      const byStage = { awaiting: [], talks: [], chat: [], closed: [] };
      const talking = [];
      order.forEach(function (key) {
        const entries = map[key].slice().sort(function (a, b) {
          return (STAGE_RANK[a._stage] || 0) - (STAGE_RANK[b._stage] || 0);
        });
        const lead = entries[0];
        const person = {
          key: key,
          userId: lead.counterpartUserId || null,
          name: lead.name || "Member",
          avatar: lead.avatar || null,
          notOnIndex: !!lead.notOnIndex,
          stage: lead._stage,
          opportunityId: lead.opportunityId,
          intentScopeId: lead.intentScopeId || null,
          entries: entries,
        };
        byStage[lead._stage].push(person);
        if (entries.some(function (e) { return e._stage === "talks"; })) talking.push(person);
      });
      return { byStage: byStage, talking: talking };
    })();

    const openQuestions = questions.filter(function (q) {
      const ids = Array.isArray(q.questionIds) && q.questionIds.length ? q.questionIds : [q.id];
      return !ids.some(function (id) { return !!answeredQs[id]; });
    });

    const waitingPeople = groupedPeople.byStage.awaiting.filter(function (p) {
      return decisions[p.key] !== "rejected";
    });

    const pendingWaitingCount = waitingPeople.filter(function (p) { return !decisions[p.key]; }).length;
    const intents = (summary && summary.intents) || [];
    const fallbackAttention = intents.reduce(function (sum, intent) {
      if (!intent || intent.lifecycleStatus === "paused" || intent.status === "paused") return sum;
      return sum + (typeof intent.pendingCount === "number" && intent.pendingCount > 0 ? intent.pendingCount : 0);
    }, 0);
    const needsYou = oppsLoaded ? (openQuestions.length + pendingWaitingCount) : fallbackAttention;

    useEffect(function () {
      const n = auth === "authed" ? needsYou : 0;
      window.dispatchEvent(new CustomEvent("index-network-attention", { detail: n }));
    }, [auth, needsYou]);

    useEffect(function () {
      window.dispatchEvent(new CustomEvent("index-network-unread", { detail: unreadCount > 0 }));
    }, [unreadCount]);

    function answerQuestion(q, text, label) {
      const ids = Array.isArray(q.questionIds) && q.questionIds.length ? q.questionIds : [q.id];
      setAnsweredQs(function (prev) {
        const next = Object.assign({}, prev);
        ids.forEach(function (id) { next[id] = true; });
        return next;
      });
      scheduleUndo(
        label || "answered",
        function () {
          fetchPluginJSON(API + "/agent/answers", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ intentId: q.intentId, answers: [{ questionId: q.id, text: text }] }),
          })
            .then(function (payload) {
              if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Answer failed.");
              loadQuestions();
              loadAllOpportunities(true);
              if (selectedIdRef.current) loadIntentDetail(selectedIdRef.current, true);
            })
            .catch(function (err) {
              setAnsweredQs(function (prev) {
                const next = Object.assign({}, prev);
                ids.forEach(function (id) { delete next[id]; });
                return next;
              });
              setActionError(err && err.message ? err.message : "couldn't send your answer.");
            });
        },
        function () {
          setAnsweredQs(function (prev) {
            const next = Object.assign({}, prev);
            ids.forEach(function (id) { delete next[id]; });
            return next;
          });
        },
      );
    }

    function decidePerson(person, action) {
      if (!person) return;
      const key = person.key;
      setActionError(null);
      setDecisions(function (prev) { return Object.assign({}, prev, { [key]: action }); });
      const pending = (person.entries || []).filter(function (e) { return e._stage === "awaiting" || bucketForStatus(e.status, e.viewerCommitted) === "awaiting you"; });
      const targets = pending.length ? pending : (person.opportunityId ? [{ opportunityId: person.opportunityId, intentScopeId: person.intentScopeId }] : []);

      function commit(endpoint, openChatAfter) {
        const leadId = targets[0] && targets[0].opportunityId;
        if (leadId) setActingId(leadId);
        Promise.all(targets.map(function (entry) {
          const body = {};
          if (entry.intentScopeId) { body.scopeType = "intent"; body.scopeId = entry.intentScopeId; }
          return fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(entry.opportunityId) + "/" + endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        }))
          .then(function (results) {
            if (results.some(function (r) { return !r || r.success === false; })) {
              throw new Error("That action could not be completed.");
            }
            if (openChatAfter && leadId && person.userId && !person.notOnIndex) {
              const lead = targets[0];
              const body = {};
              if (lead.intentScopeId) { body.scopeType = "intent"; body.scopeId = lead.intentScopeId; }
              fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(leadId) + "/start-chat", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              })
                .then(function (p) {
                  if (p && p.conversationId) {
                    setActivePerson(function (cur) {
                      return cur && cur.key === key ? Object.assign({}, cur, { conversationId: p.conversationId, view: "chat" }) : cur;
                    });
                    refreshConversations();
                  }
                })
                .catch(function () {});
            }
            load(true);
            loadAllOpportunities(true);
            if (selectedIdRef.current) loadIntentDetail(selectedIdRef.current, true);
          })
          .catch(function (err) {
            setDecisions(function (prev) { const n = Object.assign({}, prev); delete n[key]; return n; });
            setActionError(err && err.message ? err.message : String(err));
          })
          .finally(function () { setActingId(null); });
      }

      if (action === "accepted") {
        if (person.userId && !person.notOnIndex) {
          setIntentAgentOpen(false);
          setActivePerson(Object.assign({}, person, { view: "chat" }));
        }
        commit("accept", true);
        return;
      }

      if (activePerson && activePerson.key === key) setActivePerson(null);
      scheduleUndo(
        "passed on " + person.name.split(" ")[0],
        function () { commit("skip", false); },
        function () {
          setDecisions(function (prev) { const n = Object.assign({}, prev); delete n[key]; return n; });
        },
      );
    }

    function selectPerson(person, paneView, openOppId) {
      if (!person) { setActivePerson(null); return; }
      setIntentAgentOpen(false);
      setActivePerson(Object.assign({}, person, { view: paneView || "summary", openOppId: openOppId || null }));
    }

    function selectView(nextView) {
      setView(nextView);
      setSelectedId(null);
      setIntentAgentOpen(false);
      if (nextView !== "home") setActivePerson(null);
      if (nextView === "chat") refreshConversations();
      if (nextView === "networks" && !networks) loadNetworks();
      if (nextView === "networks") { setNetworksNav(function (n) { return n + 1; }); closeCreate(); }
    }

    function selectIntent(id) {
      setView("intents");
      setSelectedId(id);
      setActivePerson(null);
      setIntentAgentOpen(false);
    }

    function goBack() {
      setSelectedId(null);
      setActivePerson(null);
      setIntentAgentOpen(false);
      setView("intents");
    }

    function applyIntentLifecycle(intentId, lifecycle) {
      setSummary(function (prev) {
        if (!prev || !Array.isArray(prev.intents)) return prev;
        return Object.assign({}, prev, {
          intents: prev.intents.map(function (intent) {
            if (intent.id !== intentId) return intent;
            return Object.assign({}, intent, { lifecycleStatus: lifecycle, status: lifecycle === "paused" ? "paused" : "live" });
          }),
        });
      });
    }

    function togglePauseIntent(intentId, paused) {
      if (!intentId) return;
      setActionError(null);
      applyIntentLifecycle(intentId, paused ? "active" : "paused");
      fetchPluginJSON(API + "/intents/" + encodeURIComponent(intentId) + "/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: paused ? "active" : "paused" }),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Intent status could not be updated.");
          load(true);
        })
        .catch(function (err) {
          applyIntentLifecycle(intentId, paused ? "paused" : "active");
          setActionError(err && err.message ? err.message : String(err));
        });
    }

    function archiveIntent(intentId) {
      if (!intentId) return;
      setArchivingId(intentId);
      setActionError(null);
      fetchPluginJSON(API + "/intents/" + encodeURIComponent(intentId) + "/archive", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Intent could not be archived.");
          goBack();
          load(true);
          loadAllOpportunities(true);
        })
        .catch(function (err) { setActionError(err && err.message ? err.message : String(err)); })
        .finally(function () { setArchivingId(null); });
    }

    function joinNetwork(networkId) {
      if (!networkId) return;
      setJoiningId(networkId);
      setActionError(null);
      fetchPluginJSON(API + "/networks/" + encodeURIComponent(networkId) + "/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
        .then(function (payload) {
          if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Could not join that network.");
          loadNetworks();
        })
        .catch(function (err) { setActionError(err && err.message ? err.message : String(err)); })
        .finally(function () { setJoiningId(null); });
    }

    function loadNetworkRequests() {
      fetchPluginJSON(API + "/network-requests")
        .then(function (payload) {
          if (!payload || payload.success === false) return;
          setNetworkRequests(Array.isArray(payload.requests) ? payload.requests : []);
        })
        .catch(function () {});
    }

    function submitNetworkRequest(input) {
      const editing = editingRequest;
      const path = editing ? API + "/network-requests/" + encodeURIComponent(editing.id) : API + "/network-requests";
      return fetchPluginJSON(path, {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }).then(function (payload) {
        if (!payload || payload.success === false) throw new Error((payload && payload.error) || "Your request could not be submitted.");
        loadNetworkRequests();
        return payload.request || { title: input.name };
      });
    }

    function dismissNetworkRequest(id) {
      if (!id) return;
      setNetworkRequests(function (prev) { return (prev || []).filter(function (r) { return r.id !== id; }); });
      fetchPluginJSON(API + "/network-requests/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function () { loadNetworkRequests(); })
        .catch(function () {});
    }

    function openCreate() { setEditingRequest(null); setCreateOpen(true); setView("networks"); }
    function editNetworkRequest(req) { setEditingRequest(req); setCreateOpen(true); setView("networks"); }
    function closeCreate() { setCreateOpen(false); setEditingRequest(null); }

    loadRef.current = load;
    loadIntentDetailRef.current = loadIntentDetail;

    function enterDashboard() {
      setAuth("authed");
      load();
      loadQuestions();
      loadAllOpportunities(false);
      loadNegotiations();
      refreshConversations();
      loadNetworks();
      loadNetworkRequests();
      if (initial.intentId) loadIntentDetail(initial.intentId);
    }

    function checkAuth() {
      setAuth("checking");
      fetchPluginJSON(API + "/auth/status")
        .then(function (payload) {
          if (payload && payload.needsLogin) {
            setAuth("needsLogin");
            setLoading(false);
          } else if (!payload || payload.success === false || payload.unreachable) {
            console.warn("[index] auth status unavailable", payload && payload.error);
            setAuth("unreachable");
            setLoading(false);
          } else {
            enterDashboard();
          }
        })
        .catch(function (e) {
          console.warn("[index] auth status failed", e);
          setAuth("unreachable");
          setLoading(false);
        });
    }

    useEffect(function () {
      function onEnvironmentSignOut() {
        setSummary(null);
        setNeedsOnboarding(false);
        setAuth("needsLogin");
      }
      window.addEventListener("index-network-sign-out", onEnvironmentSignOut);
      return function () { window.removeEventListener("index-network-sign-out", onEnvironmentSignOut); };
    }, []);

    useEffect(function () {
      function onToggleProfile() { selectView("profile"); }
      function onOpenMessages() { selectView("chat"); }
      window.addEventListener("index-network-toggle-profile", onToggleProfile);
      window.addEventListener("index-network-open-messages", onOpenMessages);
      return function () {
        window.removeEventListener("index-network-toggle-profile", onToggleProfile);
        window.removeEventListener("index-network-open-messages", onOpenMessages);
      };
    }, []);

    function signOut() {
      fetchPluginJSON(API + "/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).finally(function () {
        setSummary(null);
        setNeedsOnboarding(false);
        setAuth("needsLogin");
      });
    }

    useEffect(function () { checkAuth(); }, []);

    useEffect(function () {
      if (auth !== "authed" || !selectedId) return undefined;
      loadIntentDetail(selectedId);
      return undefined;
    }, [auth, selectedId]);

    useEffect(function () {
      if (auth !== "authed") return undefined;
      const id = window.setInterval(function () {
        if (loadRef.current) loadRef.current(true);
        loadQuestions();
        loadAllOpportunities(true);
        loadNegotiations();
        refreshConversations();
        if (selectedIdRef.current && loadIntentDetailRef.current) {
          loadIntentDetailRef.current(selectedIdRef.current, true);
        }
      }, 12000);
      return function () { window.clearInterval(id); };
    }, [auth]);

    useEffect(function () {
      function applyView() {
        const v = parseView();
        setView(v.view);
        setSelectedId(v.intentId);
        setMessagesTarget(v.messagesTarget);
        if (v.viewUserId) {
          setActivePerson({ key: v.viewUserId, userId: v.viewUserId, name: "Member", stage: "talks", entries: [] });
        }
      }
      return onLocation(applyView);
    }, []);

    useEffect(function () {
      writeView({
        view: view,
        intentId: selectedId,
        messagesTarget: view === "chat" ? messagesTarget : null,
        viewUserId: activePerson && activePerson.userId && view !== "chat" ? activePerson.userId : null,
      });
    }, [view, selectedId, messagesTarget, activePerson && activePerson.userId]);

    useEffect(function () {
      if (auth !== "authed") return undefined;
      function applyFocus() {
        const target = parseFocusTarget();
        if (!target) return;
        const key = target.kind + ":" + target.id;
        if (focusAppliedRef.current === key) return;
        if (target.kind === "opportunity") {
          const shelf = summaryRef.current;
          if (!shelf) return;
          focusAppliedRef.current = key;
          fetchPluginJSON(API + "/opportunities/" + encodeURIComponent(target.id) + "/counterpart")
            .then(function (payload) {
              if (!payload || payload.success === false) return;
              if (payload.userId) {
                setActivePerson({ key: payload.userId, userId: payload.userId, name: "Member", stage: "talks", opportunityId: target.id, openOppId: target.id, entries: [] });
              }
            })
            .catch(function () {});
        } else {
          focusAppliedRef.current = key;
          if (target.kind === "conversation") {
            setView("chat");
            setMessagesTarget(target.id);
          } else {
            setView("intents");
            setSelectedId(target.id);
            if (selectedIdRef.current !== target.id) setFocusQuestion(function (n) { return n + 1; });
          }
        }
      }
      applyFocus();
      return onLocation(applyFocus);
    }, [auth, shelfReady]);

    // Escape closes modals -> right pane -> leaves intent detail.
    const escRef = useRef(null);
    escRef.current = function () {
      if (activePerson && view !== "chat") { setActivePerson(null); return; }
      if (intentAgentOpen) { setIntentAgentOpen(false); return; }
      if (view === "new") { closeNewIntent(); return; }
      if (selectedId) { goBack(); }
    };
    useEffect(function () {
      function onKey(event) {
        if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
        const root = rootRef.current;
        if (!root || !root.getClientRects().length) return;
        const active = document.activeElement;
        if (active && active !== document.body && !root.contains(active)) return;
        if (root.querySelector(".index-agent-header__dialog")) return;
        if (active && (active.isContentEditable || /^(INPUT|TEXTAREA)$/.test(active.tagName))) {
          if (String(active.value || active.textContent || "").trim()) { active.blur(); return; }
        }
        const overlays = root.querySelectorAll(".index-dashboard__profile-overlay");
        if (overlays.length) { overlays[overlays.length - 1].click(); return; }
        if (escRef.current) escRef.current();
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, []);

    const selectedIntent = selectedId
      ? mergeIntentDetail(
        intents.filter(function (intent) { return intent.id === selectedId; })[0],
        intentDetails[selectedId],
      )
      : null;

    function finishNewIntent(intentId, description) {
      if (!intentId) { closeNewIntent(); load(true); return; }
      setSummary(function (prev) {
        if (!prev) return prev;
        const rest = (prev.intents || []).filter(function (intent) { return intent.id !== intentId; });
        const row = { id: intentId, title: description, lifecycleStatus: "active", status: "live", pendingCount: 0, createdAt: new Date().toISOString() };
        return Object.assign({}, prev, { intents: [row].concat(rest) });
      });
      selectIntent(intentId);
      load(true);
    }

    function startIntent() {
      if (view !== "new") newIntentFromRef.current = selectedId ? "intents" : view;
      selectView("new");
    }
    function closeNewIntent() { selectView(newIntentFromRef.current || "home"); }
    function retryRadar() { if (selectedIdRef.current) loadIntentDetail(selectedIdRef.current); }
    const intentsError = !!(summary && summary.errors && summary.errors.intents);
    const currentUser = (summary && summary.currentUser) || null;

    const showRightPerson = !!activePerson && (view === "home" || (view === "intents" && !!selectedId));
    const showRightAgent = !showRightPerson && intentAgentOpen && view === "intents" && !!selectedIntent;

    let mainView = null;
    if (view === "home") {
      mainView = React.createElement(HomeView, {
        currentUser: currentUser,
        intents: intents,
        intentsLoaded: !!summary,
        questions: openQuestions,
        questionsLoaded: questionsLoaded,
        waitingPeople: waitingPeople,
        talkingPeople: groupedPeople.talking,
        oppsLoaded: oppsLoaded,
        negotiations: negotiations,
        decisions: decisions,
        actingId: actingId,
        actionError: actionError,
        activePerson: activePerson,
        onNewIntent: startIntent,
        onAnswerQuestion: answerQuestion,
        onDecide: decidePerson,
        onSelectPerson: selectPerson,
      });
    } else if (view === "intents") {
      mainView = selectedId
        ? React.createElement(IntentDetailView, {
          intent: selectedIntent,
          questions: openQuestions,
          radarLoading: radarLoading,
          actionError: actionError,
          actingId: actingId,
          archivingId: archivingId,
          peerChats: peerChats,
          decisions: decisions,
          activePerson: activePerson,
          agentOpen: intentAgentOpen,
          onToggleAgent: function () {
            setActivePerson(null);
            setIntentAgentOpen(function (v) { return !v; });
          },
          onBack: goBack,
          onPause: togglePauseIntent,
          onArchive: archiveIntent,
          onRetryRadar: retryRadar,
          onAnswerQuestion: answerQuestion,
          onDecide: decidePerson,
          onSelectPerson: selectPerson,
        })
        : React.createElement(IntentsListView, {
          intents: intents,
          error: intentsError,
          onRetry: load,
          onSelect: selectIntent,
          onNewIntent: startIntent,
        });
    } else if (view === "new") {
      mainView = React.createElement(NewIntent, { currentUser: currentUser, onDone: finishNewIntent, onClose: closeNewIntent });
    } else if (view === "chat") {
      mainView = React.createElement(ConversationsView, {
        conversations: conversations,
        activeId: messagesTarget,
        loading: convsLoading,
        failed: convsFailed,
        currentUserId: summary && summary.currentUserId,
        peerChats: peerChats,
        decisions: decisions,
        onSelect: setMessagesTarget,
        onRetry: refreshConversations,
        onNewIntent: startIntent,
        onConversationRead: refreshConversations,
      });
    } else if (view === "networks") {
      mainView = React.createElement(NetworksMini, {
        key: networksNav,
        creating: createOpen,
        editingRequest: editingRequest,
        onSubmitRequest: submitNetworkRequest,
        onCloseCreate: closeCreate,
        networks: networks,
        loadError: networksFailed,
        onRetry: loadNetworks,
        onStartIntent: startIntent,
        requests: networkRequests,
        webUrl: summary && summary.webUrl,
        apiUrl: summary && summary.apiUrl,
        currentUserId: summary && summary.currentUserId,
        onCreate: openCreate,
        onJoin: joinNetwork,
        joiningId: joiningId,
        onEditRequest: editNetworkRequest,
        onDismissRequest: dismissNetworkRequest,
        onOpenUser: function (uid) { selectView("home"); setActivePerson({ key: uid, userId: uid, name: "Member", stage: "talks", entries: [] }); },
        onSelectIntent: selectIntent,
        onNetworkUpdated: function (merged) {
          if (!merged || !merged.id) return;
          setNetworks(function (prev) {
            if (!prev || !Array.isArray(prev.items)) return prev;
            return Object.assign({}, prev, {
              items: prev.items.map(function (n) { return n && n.id === merged.id ? Object.assign({}, n, merged) : n; }),
            });
          });
        },
        onNetworkRemoved: function (net) {
          if (!net || !net.id) return;
          setNetworks(function (prev) {
            if (!prev || !Array.isArray(prev.items)) return prev;
            const items = prev.items.filter(function (n) { return !n || n.id !== net.id; });
            return Object.assign({}, prev, { items: items, count: items.length });
          });
        },
      });
    } else if (view === "profile" || view === "settings") {
      mainView = React.createElement(ProfilePanel, {
        inline: true,
        initialTab: view === "settings" ? "notifications" : "profile",
        onSignOut: signOut,
      });
    }

    const pageReady = auth === "authed" && !needsOnboarding && !(loading && !summary) && !!summary;

    return React.createElement("div", { className: "index-dashboard" + (pageReady ? " idx-shell" : ""), ref: rootRef, "data-scheme": scheme },
      pageReady
        ? React.createElement(AgentHeader, {
          view: view,
          needsYou: needsYou,
          intentsCount: intents.length,
          unreadCount: unreadCount,
          currentUser: currentUser,
          onSelectView: selectView,
          onSignOut: signOut,
        })
        : null,
      error && summary && auth === "authed"
        ? React.createElement(EmptyState, { tone: "error", className: "index-dashboard__page-banner", message: error, action: { label: "try again", onClick: load } })
        : null,

      auth === "needsLogin"
        ? React.createElement(LoginScreen, { onAuthed: enterDashboard })
        : auth === "unreachable"
        ? React.createElement("div", { className: "index-dashboard__page-state" },
          React.createElement(EmptyState, { tone: "error", message: "can't reach index right now.", action: { label: "try again", onClick: checkAuth } }))
        : auth === "checking"
        ? React.createElement(HeroLoader)
        : needsOnboarding
        ? React.createElement(ProfilePanel, {
          gettingStarted: true,
          onConfirmed: function () { setNeedsOnboarding(false); enterDashboard(); },
        })
        : (loading && !summary)
        ? React.createElement(HeroLoader)
        : !summary
        ? React.createElement("div", { className: "index-dashboard__page-state" },
          React.createElement(EmptyState, { tone: "error", message: error || "couldn't load your dashboard.", action: { label: "try again", onClick: load } }))
        : React.createElement("div", { className: "idx-workspace" },
          React.createElement("main", { className: "idx-main" }, mainView),
          showRightPerson
            ? React.createElement(PersonPane, {
              key: activePerson.key,
              person: activePerson,
              currentUserId: summary && summary.currentUserId,
              peerChats: peerChats,
              decisions: decisions,
              actingId: actingId,
              onDecide: decidePerson,
              onConversationRead: refreshConversations,
              onClose: function () { setActivePerson(null); },
            })
            : showRightAgent
            ? React.createElement("aside", { className: "idx-pane idx-pane--agent", "aria-label": "This intent's agent" },
              React.createElement("header", { className: "idx-pane__agent-head" },
                React.createElement("span", null, "talk about this intent"),
                React.createElement("button", { type: "button", className: "idx-pane__close", "aria-label": "Close", onClick: function () { setIntentAgentOpen(false); } }, "\u00d7"),
              ),
              React.createElement("div", { className: "idx-pane__agent-body" },
                React.createElement(AgentChat, {
                  key: selectedIntent.id,
                  intentId: selectedIntent.id,
                  focusQuestion: focusQuestion,
                  onOpenUser: function (uid) { selectPerson({ key: uid, userId: uid, name: "Member", stage: "talks", entries: [] }, "summary"); },
                }),
              ),
            )
            : null,
        ),

      toast
        ? React.createElement("div", { className: "idx-toast", role: "status" },
          React.createElement("span", null, toast.label),
          React.createElement("button", { type: "button", className: "idx-toast__undo", onClick: triggerUndo }, "undo"),
        )
        : null,
    );
  }

  function IndexHeaderSlot() {
    const unreadState = React.useState(false);
    React.useEffect(function () {
      function onUnread(event) { unreadState[1](!!(event && event.detail)); }
      window.addEventListener("index-network-unread", onUnread);
      return function () { window.removeEventListener("index-network-unread", onUnread); };
    }, []);
    function button(label, svg, kind, dot) {
      return React.createElement("button", {
        type: "button",
        className: "index-dashboard__hdr-account" + (dot ? " index-dashboard__hdr-account--dot" : ""),
        "aria-label": label,
        title: label,
        onClick: function () { openIndexQuery(kind); },
        dangerouslySetInnerHTML: { __html: svg },
      });
    }
    return React.createElement("div", { className: "index-dashboard__hdr" },
      button("Messages", MESSAGES_ICON_SVG, "chat", unreadState[0]),
      button("Profile & settings", ACCOUNT_ICON_SVG, "profile", false),
    );
  }

  if (DESKTOP_ENV) {
    // The separately installed Desktop copy is gated by register(ctx), which
    // removes it in restricted mode. Preserve its synchronous component seam.
    DESKTOP_ENV.onComponent(IndexNetworkDashboard);
  } else {
    // Web dashboard discovery is independent of Python register(ctx). Confirm
    // the separately mounted, full-only backend before activating this host
    // component. Restricted/unknown modes export no routes, so /mode is
    // unavailable and the web bundle deliberately registers nothing.
    fetchPluginJSON(API + "/mode")
      .then(function (payload) {
        if (!payload || payload.success !== true || payload.mode !== "full") return;
        window.__HERMES_PLUGINS__.register("index-network", IndexNetworkDashboard);
        window.__HERMES_PLUGINS__.registerSlot("index-network", "header-right", IndexHeaderSlot);
      })
      .catch(function () { /* Restricted mode or unavailable backend: stay inert. */ });
  }
})();
