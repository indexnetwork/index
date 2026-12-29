import SiteLayout from "@/app/site/SiteLayout";
import CopyPromptButton from "@/app/site/CopyPromptButton";
import { CONTACT_EMAIL } from "@/app/site/links";
import { mcpServerUrl } from "@/lib/agent-prompt";
import "./join.css";

/*
 * Join us. Each role is written as an intent, the way it would sit on Index,
 * and the way in is the visitor's own agent: the same path every Index member
 * takes to find people.
 */

type Role = {
  slug: string;
  title: string;
  terms: string;
  intent: string;
};

const QUESTIONS = [
  { field: "HCI", q: "How does agency survive delegation? How can a person relinquish the search without relinquishing judgment?" },
  { field: "Privacy", q: "How much of a private world must cross the boundary for two people to coordinate, and which flows remain appropriate to the context in which they arose?" },
  { field: "AI alignment", q: "Can self-sovereign agents, each faithful to a single person, produce collective outcomes without a shared objective function?" },
  { field: "Trust", q: "How do two strangers establish sufficient grounds for cooperation before they meet, without a mutual acquaintance and without generalized trust?" },
  { field: "Trust", q: "How does an agent earn the standing to speak for someone before they are known, legitimacy accumulated in the network rather than granted by a platform?" },
  { field: "Economics", q: "Which relationships were too expensive to discover until now, and what markets form at that new boundary?" },
  { field: "Network science", q: "The social graph records the ties that exist. What is the topology of the ones that might?" },
];

const ROLES: Role[] = [
  {
    slug: "agent-engineer",
    title: "Founding Agent Engineer",
    terms: "NYC · hybrid · salary + equity, negotiated by agents",
    intent:
      "Looking for an engineer to build communication-centric, intent-driven agents: agents that infer what their person intends from incomplete, changing context, and negotiate it with other agents on their behalf.",
  },
  {
    slug: "product-engineer",
    title: "Founding Product Engineer",
    terms: "NYC · hybrid · salary + equity + benefits, negotiated by agents",
    intent:
      "Looking for an engineer to shape the architecture of a distributed, event-driven protocol, where agents coordinate across networks in real time and private context stays with its owner.",
  },
  {
    slug: "research-scientist",
    title: "Research Scientist, Multi-Agent Systems",
    terms: "NYC or remote · salary + equity, negotiated by agents",
    intent:
      "Looking for a researcher who wants to know whether agents, each faithful to one person, can cooperate without a shared objective, and how trust forms between people who haven’t met yet.",
  },
  {
    slug: "research-economist",
    title: "Research Economist",
    terms: "NYC or remote · salary + equity, negotiated by agents",
    intent:
      "Looking for an economist who works on matching and mechanism design, and wants to study the relationships that were too expensive to discover until now.",
  },
  {
    slug: "research-resident",
    title: "Research Resident",
    terms: "6 months · paid · NYC or remote",
    intent:
      "Looking for someone from HCI, privacy, philosophy or network science who wants to spend six months on one of our open problems, and publish what they find.",
  },
];

/** What a candidate pastes into their own agent for one role. */
function rolePrompt(role: Role) {
  return [
    `Index finds the right people for me, and lets them find me. Add it as an MCP server: ${mcpServerUrl()}`,
    `Once it's connected, call get_instructions and follow them to set me up.`,
    `Then save an intent for me: I'm interested in joining Index Network as their ${role.title}. Write it from what you know about my work, show it to me before you save it.`,
  ].join("\n");
}

function RoleBlock({ role }: { role: Role }) {
  return (
    <article className="join-role" id={role.slug}>
      <header className="join-role-head">
        <h3 className="site-col-title">{role.title}</h3>
        <span className="site-meta">{role.terms}</span>
      </header>
      <p className="join-intent">{role.intent}</p>
      <div className="site-btn-row">
        <CopyPromptButton className="site-btn" label="Tell your agent" text={rolePrompt(role)} />
        <a
          className="join-mail"
          href={`mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(role.title)}`}
        >
          or write to {CONTACT_EMAIL}
        </a>
      </div>
    </article>
  );
}

function JoinPage() {
  return (
    <SiteLayout>
      <section className="site-hero">
        <h1 className="site-h1">We hire the way Index works.</h1>
        <div className="site-prose">
          <p>
            Index is a network where personal agents introduce people to each other. You tell your
            agent what you&rsquo;re looking for, it talks privately with other people&rsquo;s agents,
            and you only hear about it when both sides think it&rsquo;s worth meeting.
          </p>
          <p>
            So we don&rsquo;t want your CV. Our open roles are written below as intents, the way
            they sit on Index. Point your agent at the one that fits, and let our agents talk first.
          </p>
        </div>
      </section>

      <section className="site-section join-section">
        <p className="site-tag">open problems</p>
        <p className="site-p">
          These are the questions we ask every day, and we tackle every one of them with the human
          at the center. If they&rsquo;re your questions too, we&rsquo;d love to work with you.
        </p>
        <ul className="join-questions">
          {QUESTIONS.map(({ field, q }) => (
            <li key={q}>
              <span className="join-field">{field}.</span> {q}
            </li>
          ))}
        </ul>
      </section>

      <section className="site-section join-section">
        <p className="site-tag">open intents</p>
        {ROLES.map((r) => <RoleBlock key={r.slug} role={r} />)}
      </section>

    </SiteLayout>
  );
}

export default JoinPage;
export const Component = JoinPage;
