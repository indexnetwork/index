import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate } from "react-router";

import { AgentFace } from "@/components/workbench/agent-face";
import { useAuthContext } from "@/contexts/AuthContext";
import { useAuthenticatedAPI } from "@/lib/api";
import { createWrappedService, type Wrapped } from "@/services/wrapped";

import { postText, renderCard } from "./card-image";

import "./wrapped.css";

const BULBS = ["#ff8a00", "#E8C84A", "#C9518B", "#2E8B7A"];

function Lights() {
  return (
    <div className="wr-lights" aria-hidden="true">
      {Array.from({ length: 14 }, (_, i) => <i key={i} style={{ background: BULBS[i % BULBS.length] }} />)}
    </div>
  );
}

function Mistletoe() {
  return (
    <svg className="wr-mistle" viewBox="0 0 60 66" aria-hidden="true">
      <line x1="30" y1="0" x2="30" y2="24" stroke="#000" strokeWidth="2" />
      <ellipse cx="17" cy="42" rx="8" ry="18" transform="rotate(26 17 42)" fill="#2E8B7A" stroke="#000" strokeWidth="2" />
      <ellipse cx="43" cy="42" rx="8" ry="18" transform="rotate(-26 43 42)" fill="#2E8B7A" stroke="#000" strokeWidth="2" />
      <ellipse cx="30" cy="46" rx="7" ry="18" fill="#2E8B7A" stroke="#000" strokeWidth="2" />
      <circle cx="23" cy="27" r="5" fill="#fff" stroke="#000" strokeWidth="2" />
      <circle cx="37" cy="27" r="5" fill="#fff" stroke="#000" strokeWidth="2" />
      <circle cx="30" cy="21" r="5" fill="#fff" stroke="#000" strokeWidth="2" />
    </svg>
  );
}

/** The person's own agent face, framed like a window. */
function Face({ seed, size }: { seed: string; size: number }) {
  return <span className="wr-face" style={{ width: size, height: size }}><AgentFace seed={seed} size={size} title="your agent" /></span>;
}

/** The name with its last word marked, the way the card's one highlight falls. */
function Name({ name }: { name: string }) {
  const words = name.trim().split(/\s+/);
  const last = words.pop();
  return <>{words.join(" ")}{words.length ? " " : ""}<span className="wr-hl">{last}</span></>;
}

/** Where a shared link points. A link to someone's own machine is no use to anyone else, so local runs point at the live site. */
function shareUrl(): string {
  const { hostname, origin } = window.location;
  const local = hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".local");
  return `${local ? "https://index.network" : origin}/wrapped`;
}

/** A signed-in person's own Wrapped: one card with the character their intents add up to. */
export default function WrappedPage() {
  const { isAuthenticated, user } = useAuthContext();
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createWrappedService(api), [api]);

  const [wrapped, setWrapped] = useState<Wrapped | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [shared, setShared] = useState<string | null>(null);
  const sharedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The whole card as a picture, drawn as soon as the character arrives so a click never waits. */
  const [card, setCard] = useState<File | null>(null);

  useEffect(() => {
    if (!isAuthenticated) return;
    const controller = new AbortController();
    service.mine({ signal: controller.signal })
      .then(setWrapped)
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [isAuthenticated, service, attempt]);

  useEffect(() => () => { if (sharedTimer.current) clearTimeout(sharedTimer.current); }, []);

  useEffect(() => {
    const character = wrapped?.character;
    if (!wrapped || !character) return;
    let current = true;
    renderCard(character, wrapped.year)
      .then((blob) => { if (current) setCard(new File([blob], "index-wrapped.png", { type: "image/png" })); })
      .catch(() => { if (current) setCard(null); });
    return () => { current = false; };
  }, [wrapped]);

  if (!isAuthenticated) return <Navigate to={`/login?next=${encodeURIComponent("/wrapped")}`} replace />;

  const seed = user?.id || user?.name || "index";
  const character = wrapped?.character ?? null;

  const say = (message: string) => {
    setShared(message);
    if (sharedTimer.current) clearTimeout(sharedTimer.current);
    sharedTimer.current = setTimeout(() => setShared(null), 2200);
  };

  const share = async () => {
    if (!character || !wrapped) return;
    const text = postText(character);
    const url = shareUrl();
    try {
      const file = card ?? new File([await renderCard(character, wrapped.year)], "index-wrapped.png", { type: "image/png" });
      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
        await navigator.share({ title: "Index Wrapped", text: `${text} ${url}`, files: [file] });
        return;
      }
      // No share sheet here: hand over the card itself.
      const href = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = href;
      link.download = file.name;
      link.click();
      URL.revokeObjectURL(href);
      say("saved");
    } catch (error) {
      // Closing the share sheet is not a failure.
      if (error instanceof DOMException && error.name === "AbortError") return;
      say("not available");
    }
  };

  /**
   * X cannot take a picture through a link, so the card goes on the clipboard
   * for the person to paste into the post that opens. The link itself is a
   * plain anchor, so no popup blocker stands in the way.
   */
  const copyCardForPost = () => {
    if (!card || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return;
    navigator.clipboard.write([new ClipboardItem({ "image/png": card })])
      .then(() => say("card copied: paste it"))
      .catch(() => undefined);
  };

  const postHref = character
    ? `https://twitter.com/intent/tweet?text=${encodeURIComponent(postText(character))}&url=${encodeURIComponent(shareUrl())}`
    : "";

  return (
    <div className="wr">
      <div className="wr-win">
        <div className="wr-titlebar">
          <Link className="wr-box" to="/" aria-label="Close and go home" />
          <div className="wr-stripes"><span>index wrapped {wrapped?.year ?? ""}</span></div>
        </div>
        <Lights />

        <div className="wr-slide">
          {character ? (
            <>
              <Mistletoe />
              <p className="wr-k">Your character this year</p>
              <div className="wr-portrait">
                {character.image
                  ? <img src={character.image} alt={`${character.name}, drawn as a character`} />
                  : <Face seed={seed} size={132} />}
              </div>
              <h1 className="wr-name"><Name name={character.name} /></h1>
              <p className="wr-desc">{character.description}</p>
            </>
          ) : wrapped ? (
            <>
              <p className="wr-k">Nothing to unwrap yet</p>
              <h1 className="wr-h">Your character is made from what you ask for.</h1>
              <div className="wr-mid">
                <div className="wr-who"><Face seed={seed} size={96} /><span>Your agent is waiting.</span></div>
                <Link className="wr-btn wr-go" to="/i/new">Tell it who to find →</Link>
              </div>
              <p className="wr-take">Tell Index who you want to meet, then come back for your character.</p>
            </>
          ) : failed ? (
            <>
              <p className="wr-k">Something went wrong</p>
              <h1 className="wr-h">Your Wrapped did not load.</h1>
              <div className="wr-mid">
                <button type="button" className="wr-btn wr-go" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>Try again</button>
              </div>
            </>
          ) : (
            <>
              <p className="wr-k">One moment</p>
              <h1 className="wr-h">Drawing your character…</h1>
              <div className="wr-mid">
                <div className="wr-who"><Face seed={seed} size={96} /><span>Your agent is reading your intents.</span></div>
              </div>
              <p className="wr-take">The first visit takes up to a minute while your character is drawn. After that it is instant.</p>
            </>
          )}
        </div>

        {character ? (
          <div className="wr-ctrl">
            <span>{shared ?? "made from your intents"}</span>
            <div className="wr-actions">
              <a className="wr-btn" href={postHref} target="_blank" rel="noopener noreferrer" onClick={copyCardForPost}>post on X</a>
              <button type="button" className="wr-btn wr-go" onClick={share}>share</button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const Component = WrappedPage;
