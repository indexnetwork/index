import { useEffect, useRef, useState } from "react";

import { SOCIAL_ICONS } from "@/components/SocialIcons";
import { useProfile } from "@/components/intents-home/useProfile";
import { INVITE_URL, buildInviteMessage, emailFromSocials, inviteEmailHref, inviteSubject, inviteXHref } from "@/lib/invite";
import { resolveSocials, type ResolvedSocial } from "@/lib/socials";

/** Places a person can be messaged; GitHub and websites can't take one. */
const REACHABLE: ResolvedSocial["platform"][] = ["x", "linkedin", "telegram", "bluesky"];
const PLATFORM_NAME: Record<string, string> = { x: "X", linkedin: "linkedin", telegram: "telegram", bluesky: "bluesky" };

/**
 * The chat tab for someone not on Index yet: there is nobody to chat with, so
 * it's the invite instead. Index emails them the invitation once you say yes;
 * this is for reaching them yourself as well. A pre-written message you can edit, then one button
 * per place they can be reached: X opens a DM with the text in it, email opens
 * your mail app, and the rest copy the message and open their profile there.
 * With none of those, the message (invite link included) is there to copy.
 * Sending any way counts as saying yes, so there's no accept before it.
 */
export function InviteStep({ name, userId, intent, senderName, onSend }: {
  name: string;
  userId?: string;
  /** The intent they matched, so the invite says why. */
  intent?: string;
  senderName?: string | null;
  /** Called on every send, e.g. to accept if it's still waiting on you. */
  onSend?: () => void;
}) {
  const profile = useProfile(userId);
  // Drafted once; the pane is keyed by opportunity, so another person starts fresh.
  const [message, setMessage] = useState(() => buildInviteMessage({ name, intent, senderName }));
  const [done, setDone] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = (text: string) => {
    setDone(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(null), 4000);
  };

  const first = name.split(/\s+/)[0] || "them";
  const socials = resolveSocials(profile?.socials ?? []);
  const reachable = REACHABLE.map((p) => socials.find((s) => s.platform === p)).filter((s): s is ResolvedSocial => !!s);
  const email = emailFromSocials(profile?.socials);

  const copy = (then?: string) => navigator.clipboard?.writeText(message).then(() => say(then ?? "copied")).catch(() => {});
  const via = (s: ResolvedSocial) => {
    onSend?.();
    if (s.platform === "x") {
      window.open(inviteXHref(message), "_blank", "noopener,noreferrer");
      say(`pick @${s.handle} on X and send`);
      return;
    }
    // Their profile there opens; the message is on the clipboard to paste.
    void copy(`copied. paste it to ${first} on ${PLATFORM_NAME[s.platform]}`);
    window.open(s.href, "_blank", "noopener,noreferrer");
  };
  const mail = () => {
    onSend?.();
    window.location.href = inviteEmailHref({ to: email, subject: inviteSubject(senderName), body: message });
  };
  const ways = reachable.length + (email ? 1 : 0);

  return (
    <div className="sv-invite">
      <div className="sv-well">
        <p className="sv-inv-note">
          {first} isn&apos;t on index yet, so index emails them an invite from you once you say yes. the chat opens here when they join. {ways
            ? "want to reach them yourself too? send this."
            : "want to reach them yourself too? copy this."}
        </p>
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={8}
          aria-label={`invite to ${first}`}
        />
      </div>
      <div className="sv-wellbar">
        {reachable.map((s, i) => (
          <button key={s.href} type="button" className={`sv-btn${i === 0 ? " go" : ""}`} title={s.platform === "x" ? `opens an X message. pick @${s.handle} as the recipient.` : `copies your message and opens ${s.handle} on ${PLATFORM_NAME[s.platform]}`} onClick={() => via(s)}>
            {SOCIAL_ICONS[s.platform]} {s.platform === "x" ? "send on X" : PLATFORM_NAME[s.platform]}
          </button>
        ))}
        {email && <button type="button" className={`sv-btn${reachable.length ? "" : " go"}`} title={`opens your mail app with this message to ${email}`} onClick={mail}>email</button>}
        <button type="button" className={`sv-btn${ways ? "" : " go"}`} title={`the message, with ${INVITE_URL} in it`} onClick={() => { onSend?.(); void copy(); }}>copy invite</button>
        {done && <span className="hint" role="status">{done}</span>}
      </div>
    </div>
  );
}
