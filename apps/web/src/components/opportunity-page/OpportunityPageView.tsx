import { useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";

import NegotiationConversation from "@/components/NegotiationConversation";
import UserAvatar from "@/components/UserAvatar";
import { IntroducedBy } from "@/components/intents-home/PersonPane";
import { statusOf } from "@/components/intents-home/opportunityStatus";
import { Placeholder } from "@/components/ui/Placeholder";
import { sharedOpportunityFileUrl, type OpportunityPageItem, type OpportunityPageView as PageView, type RadarCardItem, type SharedOpportunityPage } from "@/services/opportunities";
import "@/styles/split.css";
import "@/styles/opportunity-page.css";

/** A section heading, with "only you" on the right for the private parts. */
function Section({ heading, vis, children }: { heading: string; vis?: ReactNode; children: ReactNode }) {
  return (
    <section className="op-sec">
      <h4 className="sv-h4"><span>{heading}</span>{vis}</h4>
      {children}
    </section>
  );
}

type Person = { id?: string; name: string; avatar: string | null; bio: string; location: string };

/** Both faces and both names: the page is about two people, not a deal. */
function Head({ people, title }: { people: Person[]; title: string }) {
  return (
    <>
      <div className="op-pair">
        {people.map((p, i) => (
          <span key={p.name + i} style={{ display: "contents" }}>
            {i > 0 && <span className="and">×</span>}
            <UserAvatar id={p.id} name={p.name} avatar={p.avatar} size={32} />
          </span>
        ))}
      </div>
      <h1 className="op-title">{title}</h1>
    </>
  );
}

const first = (name: string) => name.split(" ")[0] || name;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function size(bytes: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What the page needs to change its notes and files. */
export interface ItemActions {
  busy: boolean;
  onAddNote: (text: string, isPublic: boolean) => Promise<boolean>;
  onAddFile: (file: File, caption: string, isPublic: boolean) => Promise<boolean>;
  onSetPublic: (itemId: string, isPublic: boolean) => void;
  onRemove: (itemId: string) => void;
  onOpenFile: (item: OpportunityPageItem) => void;
}

const VIS_PRIVATE = "just you two";
const VIS_PUBLIC = "anyone with the link";

/** One note or file on the page. */
function ItemRow({ item, them, actions }: { item: OpportunityPageItem; them: string; actions: ItemActions }) {
  const who = item.byYou ? "you" : first(item.byName) || first(them);
  return (
    <li className="op-item">
      {item.kind === "file" && (
        <button type="button" className="op-file" onClick={() => actions.onOpenFile(item)}>
          {item.fileName}<small>{size(item.sizeBytes)}</small>
        </button>
      )}
      {item.text && <p className="op-note">{item.text}</p>}
      <div className="op-meta">
        <span>{who} · {day(item.createdAt)} · {item.public ? VIS_PUBLIC : VIS_PRIVATE}</span>
        {item.byYou && (
          <>
            <button type="button" className="op-fold" disabled={actions.busy} onClick={() => actions.onSetPublic(item.id, !item.public)}>
              {item.public ? "keep between you two" : "show to anyone with the link"}
            </button>
            <button type="button" className="op-fold" disabled={actions.busy} onClick={() => actions.onRemove(item.id)}>remove</button>
          </>
        )}
      </div>
    </li>
  );
}

/** Add a note or a file, and choose who sees it. */
function Composer({ them, actions }: { them: string; actions: ItemActions }) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [isPublic, setIsPublic] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const ready = !actions.busy && (!!file || !!text.trim());

  const submit = async () => {
    if (!ready) return;
    const ok = file ? await actions.onAddFile(file, text, isPublic) : await actions.onAddNote(text, isPublic);
    if (!ok) return;
    setText("");
    setFile(null);
    if (input.current) input.current.value = "";
  };

  return (
    <div className="op-compose">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={file ? "a line about this file (optional)" : `add context for ${first(them)}: a number, a doc, what you need next`}
        rows={2}
        maxLength={4000}
      />
      <div className="op-crow">
        <input ref={input} type="file" hidden accept=".pdf,.ppt,.pptx,.doc,.docx,.xls,.xlsx,.csv,.txt,.md,.rtf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        {file ? (
          <span className="op-picked">{file.name}
            <button type="button" aria-label="remove file" onClick={() => { setFile(null); if (input.current) input.current.value = ""; }}>×</button>
          </span>
        ) : (
          <button type="button" className="sv-btn" onClick={() => input.current?.click()}>attach file</button>
        )}
        <div className="sv-seg" role="group" aria-label="who sees it">
          <button type="button" aria-pressed={!isPublic} onClick={() => setIsPublic(false)}>{VIS_PRIVATE}</button>
          <button type="button" aria-pressed={isPublic} onClick={() => setIsPublic(true)}>{VIS_PUBLIC}</button>
        </div>
        <button type="button" className="sv-btn" disabled={!ready} onClick={() => void submit()}>{actions.busy ? "adding…" : "add"}</button>
      </div>
      <p className="op-chint">
        {isPublic
          ? "anyone with the link sees it once either of you shares the page."
          : `only you and ${first(them)} see it, even when the page is shared.`}
      </p>
    </div>
  );
}

/**
 * The opportunity row from the person pane, opened up to a page: the same
 * status, headline, reason and introduction, the agents' whole conversation,
 * and the notes and files the two of you shared. `card` is that row; null
 * while it loads.
 */
export function OpportunityPageBody({ page, card, hasChat, actions }: { page: PageView; card: RadarCardItem | null; hasChat: boolean; actions: ItemActions }) {
  const [me, them] = page.parties;
  const status = card ? statusOf(card, hasChat) : null;
  const headline = card ? card.headline || card.mainText : "";
  const reason = card ? card.personalizedSummary || (card.mainText !== headline ? card.mainText : "") : "";

  return (
    <div className="op-art">
      <div className="op-crumb">
        <Link to={`/u/${them.userId}`}>‹ {them.name}</Link>
      </div>
      <div className="op-pair">
        <UserAvatar id={me.userId} name={me.name} avatar={me.avatar} size={28} />
        <span className="and">×</span>
        <UserAvatar id={them.userId} name={them.name} avatar={them.avatar} size={28} />
        <span className="op-names">you and {them.name}</span>
      </div>
      <div className="sv-ost op-ost">
        {status && <span className={`sv-status ${status.cls}`}>{status.label}</span>}
        <time dateTime={page.foundAt}>{day(page.foundAt).toLowerCase()}</time>
      </div>
      {card ? (
        <>
          <h1 className="op-title">{headline || "an opportunity"}</h1>
          {reason && <p className="op-dek">{reason}</p>}
        </>
      ) : (
        <Placeholder.Text lines={3} label="loading this opportunity" />
      )}
      {card?.introducer && <div className="op-introducer"><IntroducedBy introducer={card.introducer} /></div>}

      <Section heading="shared here" vis={<span className="op-vis">you and {first(them.name)} can add</span>}>
        {page.items.length > 0 ? (
          <ul className="op-items">{page.items.map((item) => <ItemRow key={item.id} item={item} them={them.name} actions={actions} />)}</ul>
        ) : (
          <p className="op-empty">nothing yet. add a doc, a deck, or a line for {first(them.name)}.</p>
        )}
        <Composer them={them.name} actions={actions} />
      </Section>

      <Section heading="how your agents got here" vis={<span className="op-vis priv">only you two</span>}>
        <div className="sv-olog op-log">
          <NegotiationConversation opportunityId={page.opportunityId} expanded onToggle={() => {}} look="turns" />
        </div>
      </Section>
    </div>
  );
}

/** The shared copy: the two people, and the items marked for anyone with the link. */
export function SharedOpportunityPageBody({ page, code }: { page: SharedOpportunityPage; code: string }) {
  const people: Person[] = page.parties;
  return (
    <div className="op-art">
      <Head people={people} title={people.map((p) => p.name).join(" and ")} />
      {page.items.length > 0 && (
        <Section heading="shared here">
          <ul className="op-items">
            {page.items.map((item) => (
              <li key={item.id} className="op-item">
                {item.kind === "file" && (
                  <a className="op-file" href={sharedOpportunityFileUrl(code, item.id)} rel="noopener">
                    {item.fileName}<small>{size(item.sizeBytes)}</small>
                  </a>
                )}
                {item.text && <p className="op-note">{item.text}</p>}
                <div className="op-meta"><span>{item.byName} · {day(item.createdAt)}</span></div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
