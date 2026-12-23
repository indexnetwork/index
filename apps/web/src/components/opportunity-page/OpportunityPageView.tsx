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

/** A section heading, with "only you" on the right for the private parts. */
function Section({ heading, vis, children }: { heading: string; vis?: ReactNode; children: ReactNode }) {
  return (
    <section className="op-sec">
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
 * The page as one of its two people sees it: what the agents wrote, then the
 * parts only you see (your agent's read, the introduction, the agents' turns).
 * Sharing lives in the page's bar.
 */
export function OpportunityPageBody({ page }: { page: PageView }) {
  const [me, them] = page.parties;
  const [allTurns, setAllTurns] = useState(false);
  const priv = <span className="op-vis priv">only you</span>;
  const turns = allTurns ? page.turns : page.turns.slice(-2);

  return (
    <div className="op-art">
      <div className="op-crumb">
        <Link to={`/u/${them.userId}`}>‹ {them.name}</Link>
        <span>·</span>
        <span>opportunity · written {new Date(page.generatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
      </div>
      <Head faces={[{ id: me.userId, name: me.name, avatar: me.avatar }, { id: them.userId, name: them.name, avatar: them.avatar }]} title={page.title} dek={page.dek} />

      {page.sections.map((s) => (
        <Section key={s.key} heading={s.heading}>
          <FactGrid facts={s.facts} />
          {s.text && <p className="op-p">{s.text}</p>}
        </Section>
      ))}

      {page.sides.length > 0 && (
        <Section heading="what each side brings">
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
        <Section heading="still open">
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
