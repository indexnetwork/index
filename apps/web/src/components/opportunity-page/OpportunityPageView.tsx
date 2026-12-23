import { useState, type ReactNode } from "react";
import { Link } from "react-router";

import UserAvatar from "@/components/UserAvatar";
import type { OpportunityPageView as PageView, SharedOpportunityPage } from "@/services/opportunities";
import "@/styles/split.css";
import "@/styles/opportunity-page.css";

type Facts = Array<{ label: string; value: string }>;

function FactGrid({ facts }: { facts: Facts }) {
  if (!facts.length) return null;
  return (
    <div className="op-facts">
      {facts.map((f) => <div key={f.label}><small>{f.label}</small><b>{f.value}</b></div>)}
    </div>
  );
}

/** A section heading with what it says about sharing on the right. */
function Section({ heading, vis, off, children }: { heading: string; vis?: ReactNode; off?: boolean; children: ReactNode }) {
  return (
    <section className={`op-sec${off ? " off" : ""}`}>
      <h4 className="sv-h4"><span>{heading}</span>{vis}</h4>
      {children}
    </section>
  );
}

/** The title block both versions share: both faces, the title, the paragraph. */
function Head({ faces, title, dek }: { faces: Array<{ id?: string; name: string; avatar: string | null }>; title: string; dek: string }) {
  return (
    <>
      <div className="op-pair">
        {faces.map((f, i) => (
          <span key={f.name + i} style={{ display: "contents" }}>
            {i > 0 && <span className="and">×</span>}
            <UserAvatar id={f.id} name={f.name} avatar={f.avatar} size={32} />
          </span>
        ))}
      </div>
      <h1 className="op-title">{title}</h1>
      <p className="op-dek">{dek}</p>
    </>
  );
}

const first = (name: string) => name.split(" ")[0] || name;

/**
 * The page as one of its two people sees it: shareable sections, each saying
 * whether it goes on the shared copy, your agent's private read, and the
 * agents' turns. The box on top is where both agree to share.
 */
export function OpportunityPageBody({ page, busy, onConsent, onHide }: {
  page: PageView;
  busy: boolean;
  onConsent: (agree: boolean) => void;
  onHide: (section: string, hidden: boolean) => void;
}) {
  const [me, them] = page.parties;
  const [copied, setCopied] = useState(false);
  const [allTurns, setAllTurns] = useState(false);
  const shareUrl = page.shareCode ? `${window.location.origin}/op/${page.shareCode}` : null;

  /** "shared" with a way to keep it off, or who kept it off. */
  const vis = (key: string, hidden: { byYou: boolean } | null) => (
    <span className="op-vis">
      {hidden ? (hidden.byYou ? "you kept this off the shared page" : `${first(them.name)} kept this off the shared page`) : "shared"}
      {hidden
        ? hidden.byYou && <button type="button" disabled={busy} onClick={() => onHide(key, false)}>share it</button>
        : <button type="button" disabled={busy} onClick={() => onHide(key, true)}>keep off</button>}
    </span>
  );
  const priv = <span className="op-vis priv">only you</span>;
  const copy = () => {
    if (!shareUrl) return;
    void navigator.clipboard?.writeText(shareUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };
  const turns = allTurns ? page.turns : page.turns.slice(-2);

  return (
    <div className="op-art">
      <div className="op-crumb">
        <Link to={`/u/${them.userId}`}>‹ {them.name}</Link>
        <span>·</span>
        <span>opportunity · written {new Date(page.generatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
      </div>
      <Head faces={[{ id: me.userId, name: me.name, avatar: me.avatar }, { id: them.userId, name: them.name, avatar: them.avatar }]} title={page.title} dek={page.dek} />

      <div className="op-share" aria-label="share this page">
        <div className="top"><span>share this page</span></div>
        <div className="who">
          <span className={me.agreed ? "ok" : "wait"}>{me.agreed ? "you agreed" : "you haven't agreed"}</span>
          <span className={them.agreed ? "ok" : "wait"}>{them.agreed ? `${first(them.name)} agreed` : `${first(them.name)} hasn't agreed`}</span>
        </div>
        <div className="row">
          {me.agreed ? (
            <button type="button" className="sv-btn sm" disabled={busy} onClick={() => onConsent(false)}>{shareUrl ? "take it down" : "withdraw"}</button>
          ) : (
            <button type="button" className="sv-btn sm go" disabled={busy} onClick={() => onConsent(true)}>agree to share</button>
          )}
          {shareUrl
            ? <button type="button" className="link" onClick={copy}>{copied ? "link copied" : shareUrl.replace(/^https?:\/\//, "")}</button>
            : <span className="hint">nobody else can see it until you both agree. sections marked shared go on it.</span>}
        </div>
      </div>

      {page.sections.map((s) => (
        <Section key={s.key} heading={s.heading} vis={vis(s.key, s.hidden)} off={!!s.hidden}>
          <FactGrid facts={s.facts} />
          {s.text && <p className="op-p">{s.text}</p>}
        </Section>
      ))}

      {page.sides.length > 0 && (
        <Section heading="what each side brings" vis={vis("sides", page.sidesHidden)} off={!!page.sidesHidden}>
          <div className="op-two">
            {page.sides.map((side) => {
              const party = page.parties.find((p) => p.userId === side.userId);
              return (
                <div key={side.userId}>
                  <div className="who"><UserAvatar id={side.userId} name={party?.name ?? ""} avatar={party?.avatar ?? null} size={18} />{party?.userId === me.userId ? "you" : party?.name}</div>
                  <p>{side.text}</p>
                </div>
              );
            })}
          </div>
        </Section>
      )}

      {page.stillOpen.length > 0 && (
        <Section heading="still open" vis={vis("open", page.stillOpenHidden)} off={!!page.stillOpenHidden}>
          <ul className="op-open">{page.stillOpen.map((q) => <li key={q.label + q.text}><span>{q.label}</span>{q.text}</li>)}</ul>
        </Section>
      )}

      {page.read && (
        <Section heading="your agent's read" vis={priv}>
          <p className="op-p">{page.read}</p>
        </Section>
      )}

      {page.introducer && (
        <Section heading="introduced by" vis={priv}>
          <p className="op-p">{page.introducer.name}</p>
          {page.introducer.note && <p className="op-note">{page.introducer.note}</p>}
        </Section>
      )}

      {page.turns.length > 0 && (
        <Section heading="how the agents got here" vis={priv}>
          <div className="sv-alog">
            <div className="rail">
              {turns.map((t, i) => (
                <div key={i} className={`le${t.own ? " own" : ""}`}>
                  <div className="lh">{t.own ? "your agent" : `${first(them.name)}'s agent`} · {t.action}</div>
                  <div className="lm">{t.message}</div>
                </div>
              ))}
            </div>
          </div>
          {page.turns.length > 2 && (
            <button type="button" className="op-fold" onClick={() => setAllTurns(!allTurns)}>
              {allTurns ? "show the last two ▾" : `show all ${page.turns.length} turns ›`}
            </button>
          )}
        </Section>
      )}
    </div>
  );
}

/** The shared copy: only what both agreed to, nothing to act on. */
export function SharedOpportunityPageBody({ page }: { page: SharedOpportunityPage }) {
  return (
    <div className="op-art">
      <Head faces={page.parties.map((p) => ({ name: p.name, avatar: p.avatar }))} title={page.title} dek={page.dek} />
      {page.sections.map((s) => (
        <Section key={s.heading} heading={s.heading}>
          <FactGrid facts={s.facts} />
          {s.text && <p className="op-p">{s.text}</p>}
        </Section>
      ))}
      {page.sides.length > 0 && (
        <Section heading="what each side brings">
          <div className="op-two">
            {page.sides.map((side) => (
              <div key={side.name}><div className="who">{side.name}</div><p>{side.text}</p></div>
            ))}
          </div>
        </Section>
      )}
      {page.stillOpen.length > 0 && (
        <Section heading="still open">
          <ul className="op-open">{page.stillOpen.map((q) => <li key={q.label + q.text}><span>{q.label}</span>{q.text}</li>)}</ul>
        </Section>
      )}
    </div>
  );
}
