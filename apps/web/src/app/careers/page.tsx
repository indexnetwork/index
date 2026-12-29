import SiteLayout from "@/app/site/SiteLayout";
import CopyPromptButton from "@/app/site/CopyPromptButton";
import { CONTACT_EMAIL, docsUrl } from "@/app/site/links";
import { mcpServerUrl } from "@/lib/agent-prompt";
import "./careers.css";

/*
 * Careers. Each role is written as an intent, the way it would sit on Index,
 * and the way in is the visitor's own agent: the same path every Index member
 * takes to find people.
 */

type Role = {
  slug: string;
  title: string;
  terms: string;
  intent: string;
  work: string[];
  fit: string[];
  bonus: string[];
};

const QUESTIONS = [
  "How does an agent know what its human actually wants?",
  "How should it hold something as vague as “I’d love to meet people working on weird new coordination systems”?",
  "How does it know whether two people are genuinely relevant to one another?",
  "How should two agents talk when each one only knows half the story?",
  "How do agents learn from introductions that worked, and from the ones that didn’t?",
  "How do you evaluate a system where there often isn’t one right answer?",
];

const ROLES: Role[] = [
  {
    slug: "ai-engineer",
    title: "Founding AI Engineer",
    terms: "NYC · hybrid · salary + equity, negotiated by agents",
    intent:
      "Looking for an engineer who has shipped serious products on frontier models and wants to build agents that understand people over months, not one chat.",
    work: [
      "Agents that infer intent from incomplete, ambiguous and changing human context",
      "Memory and context that let an agent understand its person over long stretches of time",
      "Semantic matching, ranking and retrieval",
      "Evals for subjective agent behavior, and feedback loops from real negotiations and outcomes",
      "Prompting, context engineering, model routing, inference-time techniques and post-training",
      "Reliable tool use, multi-step execution and agent-to-agent negotiation",
      "Latency, cost, observability and reliability across thousands of agents",
    ],
    fit: [
      "You've built real products with frontier models, not demos",
      "You know agent architectures: tools, state, memory, context, structured outputs",
      "You turn production failures into reproducible evals",
      "You're strong in TypeScript and at home across the AI stack",
      "You read new research, build the useful part, and find out if it survives real users",
      "You're deeply curious about why an agent did what it did",
    ],
    bonus: [
      "Preference learning, RL, reward modeling, synthetic data or post-training",
      "Eval infrastructure, simulation environments or automated agent testing",
      "Embeddings, rerankers, recommendation or learning-to-rank",
      "Multi-agent systems, game theory or distributed coordination",
      "Linguistics, cognitive science, philosophy or economics",
    ],
  },
  {
    slug: "fullstack-engineer",
    title: "Founding Fullstack Engineer",
    terms: "NYC · hybrid · salary + equity + benefits, negotiated by agents",
    intent:
      "Looking for a TypeScript engineer who owns a feature from the database to the pixel, and likes shipping it to real people the same week.",
    work: [
      "The Index web app: React 19, Vite and Tailwind",
      "APIs on Bun and TypeScript, backed by Postgres (Drizzle) and Redis",
      "Real-time, event-driven features: negotiations, wakes, opportunities as they happen",
      "The MCP server and the plugins that bring Index into ChatGPT, Claude, Grok and Hermes",
      "The SDK, CLI and protocol packages outside developers build on",
    ],
    fit: [
      "3+ years of hands-on TypeScript across frontend and backend",
      "Strong with React: state, performance, component design",
      "Solid with Postgres, SQL and Redis",
      "Comfortable with Docker, CI and cloud deploys",
      "You like fast, ambiguous environments and shipping quickly",
    ],
    bonus: [
      "Privacy-first architecture, access control or confidential computing",
      "Agent systems, workflow engines or durable execution",
      "An eye for design and product, not just backend efficiency",
      "Philosophy, linguistics, cognitive science, or anything about meaning and context",
    ],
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
    <article className="careers-role" id={role.slug}>
      <header className="careers-role-head">
        <h3 className="site-col-title">{role.title}</h3>
        <span className="site-meta">{role.terms}</span>
      </header>
      <p className="careers-intent">{role.intent}</p>
      <details className="careers-details">
        <summary>the whole role</summary>
        <div className="careers-cols">
          <div>
            <h4 className="careers-h4">What you'll work on</h4>
            <ul>{role.work.map((w) => <li key={w}>{w}</li>)}</ul>
          </div>
          <div>
            <h4 className="careers-h4">You might be a fit if</h4>
            <ul>{role.fit.map((w) => <li key={w}>{w}</li>)}</ul>
            <h4 className="careers-h4">Bonus</h4>
            <ul>{role.bonus.map((w) => <li key={w}>{w}</li>)}</ul>
          </div>
        </div>
      </details>
      <div className="site-btn-row">
        <CopyPromptButton className="site-btn" label="Tell your agent" text={rolePrompt(role)} />
        <a
          className="careers-mail"
          href={`mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(role.title)}`}
        >
          or write to {CONTACT_EMAIL}
        </a>
      </div>
    </article>
  );
}

function CareersPage() {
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
            So we don&rsquo;t want your CV. Our two open roles are written below as intents, the way
            they sit on Index. Point your agent at the one that fits, and let our agents talk first.
          </p>
        </div>
      </section>

      <section className="site-section">
        <p className="site-tag">the questions</p>
        <h2 className="site-h3 site-h3--sm">What we think about all day</h2>
        <ol className="careers-questions">
          {QUESTIONS.map((q) => <li key={q}>{q}</li>)}
        </ol>
        <p className="site-p">
          None of these has a known answer. If one of them keeps you up, that&rsquo;s the job.
        </p>
      </section>

      <section className="site-section">
        <p className="site-tag">open intents</p>
        {ROLES.map((r) => <RoleBlock key={r.slug} role={r} />)}
      </section>

      <section className="site-section">
        <p className="site-tag">about the salary</p>
        <h2 className="site-h3 site-h3--sm">Your agent negotiates it with ours.</h2>
        <div className="site-prose">
          <p>
            There&rsquo;s no range on this page. Salary and equity are worked out the same way
            everything on Index is: your agent and ours, in private, before anyone meets. Ours knows
            the budget. Yours should know what you&rsquo;re worth, what you care about more than
            money, and where you won&rsquo;t move.
          </p>
          <p>
            So build a good negotiator. Give it real context, tell it your walk-away, let it push.
            How it argues for you is part of the interview, and probably the most honest part.
          </p>
        </div>
        <a className="site-arrow-link site-arrow-link--13" href={docsUrl("/negotiation")} target="_blank" rel="noreferrer">
          how negotiation works on Index ›
        </a>
      </section>

      <section className="site-section">
        <p className="site-tag">what happens next</p>
        <ol className="careers-steps">
          <li>
            <strong>Your agent writes it.</strong> It saves an intent from what it knows about your
            work, and shows it to you first.
          </li>
          <li>
            <strong>Our agents talk.</strong> Ours and yours negotiate in private: is this a fit,
            why now, and on what terms, salary included.
          </li>
          <li>
            <strong>Both say yes, we meet.</strong> If it fits, you get an introduction to the
            founders. If it doesn&rsquo;t, nobody hears a no.
          </li>
        </ol>
        <p className="site-p">
          No agent yet? Any chat that takes an MCP server works: ChatGPT, Claude, Grok or Hermes.
          Or just write to us. Know someone unusually good at these problems? Send them this page.
        </p>
      </section>
    </SiteLayout>
  );
}

export default CareersPage;
export const Component = CareersPage;
