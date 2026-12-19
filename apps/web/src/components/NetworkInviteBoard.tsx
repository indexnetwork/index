import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";

import { SiteSignInPage } from "@/components/SiteSignIn";
import "./NetworkInviteBoard.css";

/** Network activity the share-code preview carries. Nothing in it names a member. */
export interface NetworkPulse {
  /** People in the network right now. */
  members?: number;
  intents: number;
  /** Negotiations tied to this network. */
  negotiations?: number;
  /** Each member's hosted Index agent plus the agents they registered. */
  agents?: number;
  /** Newest intent, turn or settlement in the network, to the minute. */
  lastActivityAt?: string | null;
  /** An aggregate overview written on the server; no single intent reaches the page. */
  summary?: string | null;
}

/** Same-origin login that returns to this invite, so signing in joins the network. */
function joinHref(inviteUrl: string): string {
  try {
    const path = new URL(inviteUrl).pathname;
    if (path.startsWith("/") && !path.startsWith("//")) return `/login?next=${encodeURIComponent(path)}`;
  } catch { /* fall through */ }
  return "/login";
}

/**
 * A network's description, held to five lines with "more" when it runs
 * longer, so the page stays one screen and the buttons stay in reach.
 */
function Lede({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [children, open]);
  return (
    <div className="invite-lede-wrap">
      <div ref={ref} className={open ? "invite-lede" : "invite-lede invite-lede--clamped"}>{children}</div>
      {(long || open) && (
        <button type="button" className="invite-more" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? "less" : "more"}
        </button>
      )}
    </div>
  );
}

/** A number that briefly highlights when a refresh changes it. */
function LiveNumber({ value }: { value: number }) {
  const [shown, setShown] = useState(value);
  const [changed, setChanged] = useState(false);
  if (value !== shown) {
    setShown(value);
    setChanged(true);
  }
  useEffect(() => {
    if (!changed) return;
    const t = setTimeout(() => setChanged(false), 1600);
    return () => clearTimeout(t);
  }, [changed]);
  return <span className={changed ? "invite-num invite-num--changed" : "invite-num"}>{value.toLocaleString()}</span>;
}

/** Join through sign-in, returning to this invite to accept it. */
export function InviteActions({ inviteUrl }: { inviteUrl: string }) {
  return (
    <div className="invite-actions">
      <div className="invite-way">
        <Link className="site-btn site-btn--block" to={joinHref(inviteUrl)}>join network →</Link>
        <p className="invite-hint">your agent starts looking among its members right away.</p>
      </div>
    </div>
  );
}

/**
 * One column for every "join this network" page (an invite link and a
 * network's own link), with the same information on both: the network, what's
 * going on inside, then what to do. No panels or caps bars; it stands on the
 * page like sign-in, which is where its main button goes.
 */
export function NetworkJoinPage({ kicker, title, avatar, lede, pulse, scroll = false, children }: {
  kicker?: ReactNode;
  /** Inside the app shell, which clips: the page scrolls itself. */
  scroll?: boolean;
  title: string;
  avatar?: ReactNode;
  lede?: ReactNode;
  pulse?: NetworkPulse;
  /** The actions, or the join's status in their place. */
  children: ReactNode;
}) {
  // Only the counts the preview carries; a missing one is left out, not shown as 0.
  const stats: Array<[string, number]> = [];
  const count = (n: number | undefined, one: string, many: string) => { if (n != null) stats.push([n === 1 ? one : many, n]); };
  if (pulse) {
    count(pulse.members, "member", "members");
    count(pulse.agents, "agent", "agents");
    count(pulse.intents, "open intent", "open intents");
    count(pulse.negotiations, "negotiation", "negotiations");
  }

  const page = (
    <SiteSignInPage>
      <div className="invite">
        <div className="invite-intro">
          <div className="invite-head">
            {avatar}
            <div className="invite-hero">
              {kicker && <p className="invite-kicker">{kicker}</p>}
              <h1 className="invite-title">{title}</h1>
            </div>
          </div>
          {lede && <Lede>{lede}</Lede>}
        </div>

        {stats.length > 0 && (
          <dl className="invite-stats">
            {stats.map(([label, value]) => (
              <div key={label} className="invite-stat">
                <dt>{label}</dt>
                <dd><LiveNumber value={value} /></dd>
              </div>
            ))}
          </dl>
        )}

        {pulse && (
          <div className="invite-looking">
            <h2 className="invite-kicker">what people here are looking for</h2>
            <p className="invite-summary">
              {pulse.summary
                ?? `${pulse.intents > 0 ? `${pulse.intents.toLocaleString()} intents are open right now. ` : ""}what they say stays private until you join.`}
            </p>
          </div>
        )}

        {children}
      </div>
    </SiteSignInPage>
  );
  return scroll ? <div className="invite-scroll">{page}</div> : page;
}

/**
 * Asking to join an invite-only network that takes requests, the same on the
 * network's own page and on the page someone in no network gets in place of
 * the app. Once sent, the button stays where it was and says so.
 */
export function RequestToJoin({ title, sent, waitlisted = false, requesting, failed, onRequest }: {
  title: string;
  /** A request is on file and waiting for approval. */
  sent: boolean;
  /** The request is on the waitlist. */
  waitlisted?: boolean;
  requesting: boolean;
  failed: boolean;
  onRequest: () => void;
}) {
  if (waitlisted) {
    return (
      <div className="invite-way">
        <button type="button" className="site-btn site-btn--secondary site-btn--block" disabled>on the waitlist</button>
        <p className="invite-hint" role="status">You&apos;re on the waitlist. You&apos;ll get in once someone here is a match for what you&apos;re looking for.</p>
      </div>
    );
  }
  return (
    <div className="invite-way">
      {sent ? (
        <button type="button" className="site-btn site-btn--secondary site-btn--block" disabled>request sent ✓</button>
      ) : (
        <button aria-busy={requesting} type="button" className="site-btn site-btn--block" disabled={requesting} onClick={onRequest}>
          {requesting ? "sending…" : `request to join ${title} →`}
        </button>
      )}
      <p className="invite-hint" role="status">
        {sent
          ? "your request is in. we'll let you know by email as soon as you're in."
          : failed
            ? "couldn't send your request right now. try again in a moment."
            : "invite-only. we'll let you know by email. have an invitation link? open that link instead and you're in right away."}
      </p>
    </div>
  );
}

/** What a network is, in its own words when it has some. */
export function networkLede(prompt?: string | null): string {
  return prompt?.trim() || "a network where your agent finds the people you're looking for, and introduces you only when it's mutual.";
}

/** How often a join page refreshes the network's numbers, so they read as live. */
export const PULSE_REFRESH_MS = 3_000;

/**
 * A network's counts, kept live while the tab is visible, plus its written
 * summary once. A failed refresh keeps what is on screen.
 */
export function useLivePulse(key: string | null, loadPulse: () => Promise<Omit<NetworkPulse, "summary">>, loadSummary: () => Promise<string | null>): NetworkPulse | undefined {
  const [pulse, setPulse] = useState<Omit<NetworkPulse, "summary">>();
  const [summary, setSummary] = useState<string | null>();
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (document.visibilityState !== "visible" || inFlight) return;
      inFlight = true;
      try {
        const next = await loadPulse();
        if (!cancelled) setPulse(next);
      } catch { /* keep what's shown */ } finally {
        inFlight = false;
      }
    };
    void refresh();
    loadSummary().then((s) => { if (!cancelled) setSummary(s); }).catch(() => {});
    const timer = setInterval(() => void refresh(), PULSE_REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reloads per network, not per loader identity
  }, [key]);
  return pulse ? { ...pulse, summary } : undefined;
}

/** The invite link's page (`/l/:code`): the network, then the join action, or the join's status in their place. */
export function NetworkInviteBoard({ title, prompt, avatar, pulse, inviteUrl, status }: {
  title: string;
  /** The network's own description, when it has one. */
  prompt?: string | null;
  avatar?: ReactNode;
  pulse?: NetworkPulse;
  inviteUrl: string;
  /** Set while a join is under way or has an outcome; replaces the actions. */
  status?: ReactNode;
}) {
  return (
    <NetworkJoinPage
      kicker="you're invited to"
      title={title}
      avatar={avatar}
      lede={networkLede(prompt)}
      pulse={pulse}
    >
      {status ? <div className="invite-actions signin-status">{status}</div> : <InviteActions inviteUrl={inviteUrl} />}
    </NetworkJoinPage>
  );
}
