const KEY = "index.protocol";

/** A bare http(s) origin, never a path. */
export function isProtocolOrigin(value: string) {
  return /^https?:\/\/[^/\s]+$/.test(value.trim().replace(/\/+$/, ""));
}

export function storedProtocolOrigin() {
  try {
    const value = (localStorage.getItem(KEY) || "").trim().replace(/\/+$/, "");
    return isProtocolOrigin(value) ? value : "";
  } catch {
    return "";
  }
}

/**
 * The API's own public address, for things handed to other programs (the MCP
 * server URL, CLI setup). A saved choice wins over the build.
 */
export function publicProtocolOrigin() {
  return storedProtocolOrigin() || String(import.meta.env.VITE_PROTOCOL_URL || "").replace(/\/+$/, "");
}

/**
 * The origin this page's own requests use. A saved choice wins over the build.
 * With VITE_API_SAME_ORIGIN=true the web server proxies /api, so requests stay
 * on this page's origin: no cross-site reads, which proxies like Zscaler break.
 */
export function protocolOrigin() {
  const stored = storedProtocolOrigin();
  if (stored) return stored;
  if (import.meta.env.VITE_API_SAME_ORIGIN === "true") return "";
  return publicProtocolOrigin();
}

export function rememberProtocolOrigin(origin: string) {
  localStorage.setItem(KEY, origin.trim().replace(/\/+$/, ""));
}

export function forgetProtocolOrigin() {
  localStorage.removeItem(KEY);
}

/** What the settings pane shows, including the local dev server the proxy hides. */
export function visibleProtocolOrigin() {
  const chosen = publicProtocolOrigin();
  if (chosen) return chosen;
  const host = window.location.hostname;
  if (host === "localhost" || host === "127.0.0.1") return "http://localhost:3001";
  if (host === "dev.index.network") return "https://protocol.dev.index.network";
  if (host === "index.network" || host === "www.index.network") return "https://protocol.index.network";
  return window.location.origin;
}
