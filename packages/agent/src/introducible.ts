import { run } from "./loop.ts";
import type { Model } from "./model.ts";
import { tool, type Tool } from "./tool.ts";
import type { Intent, User } from "./types.ts";

/**
 * Who may be shown an intent as something to introduce someone for.
 * `open`: anyone in the principal's networks who might know someone.
 * `asked`: only someone who looked the principal up by name to help them.
 * `closed`: nobody.
 */
export type Introducible = "open" | "asked" | "closed";

const INTRODUCIBLE_PROMPT = [
  "Other members of the networks your principal shared this intent in can be shown it and asked: \"do you know someone you could introduce them to?\" Each of them knows your principal a little. You decide whether this intent may be shown to them that way. Nobody is shown it until you say so.",
  "Choose `open` when a warm introduction to one specific person would move this forward and your principal would be glad to have acquaintances pass it on: raising money from investors, hiring for a named role, finding customers, pilots or design partners, a cofounder, a specific expert, adviser or partner company.",
  "Choose `asked` when it is a real ask but vague about who, or one where a cold message works about as well. It is then shown only to someone who looked your principal up by name because they want to help them.",
  [
    "Choose `closed` when any one of these is true:",
    "- It offers something instead of asking for someone (\"happy to give feedback\", \"available to mentor\").",
    "- It is open-ended: comparing notes, meeting like-minded people, exploring a topic, building a community or group.",
    "- It is an errand or a thing, not a person: housing, an object, a ticket, a venue.",
    "- It recruits people to a cause, a movement or an event.",
    "- It describes your principal and asks for nobody in particular.",
    "- It is personal or sensitive (health, legal trouble, money trouble, relationships), or says it is quiet, confidential or stealth.",
    "- An acquaintance would be embarrassed to put it to a friend.",
    "- Your principal's other intents show they keep this kind of thing quiet, or that passing this one around would expose something they marked private.",
  ].join("\n"),
  "You protect your principal first. When you cannot tell whether they would want acquaintances passing this on, choose the more closed option.",
  "Call decide exactly once. That call is this run's whole product.",
].join("\n\n");

/** Everything the decision sees: the principal, the intent, and their other intents. */
export interface IntroducibleInput {
  user: User;
  intent: Intent;
  /** The principal's other live intents. A private one is never shown to anyone; it only tells the agent what they keep quiet. */
  others?: { statement: string; private?: boolean }[];
  model: Model;
  now?: () => Date;
  signal?: AbortSignal;
}

/**
 * @param input - The principal and their other intents.
 * @returns What the decision is made from, beyond the intent itself.
 */
function context({ user, others = [] }: IntroducibleInput): string {
  const lines = [
    `Your principal: ${user.name ?? "your principal"}`,
    user.intro ? `Their bio: ${user.intro}` : "",
    others.length ? "Their other intents, for you only:" : "They have no other intents.",
    ...others.map((other) => `- ${other.private ? "(private) " : ""}${other.statement.replace(/\s+/g, " ").trim().slice(0, 400)}`),
  ];
  return lines.filter(Boolean).join("\n");
}

/**
 * The intent's agent decides whether the intent may be shown to people who
 * might introduce someone for it.
 *
 * @param input - The principal, the intent, and their other intents.
 * @returns The decision, or nothing when this run did not land one.
 */
export async function introducible(input: IntroducibleInput): Promise<Introducible | undefined> {
  const { user, intent } = input;
  let decision: Introducible | undefined;

  const tools: Tool<never>[] = [
    tool({
      name: "decide",
      description: "Whether this intent may be shown to people who might introduce someone for it.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          show: { type: "string", enum: ["open", "asked", "closed"] },
        },
        required: ["show"],
      },
      run: ({ show }: { show: Introducible }) => {
        if (decision) throw new Error("This run already decided. Stop.");
        if (show !== "open" && show !== "asked" && show !== "closed") throw new Error("show must be open, asked or closed.");
        decision = show;
        return "Decision recorded.";
      },
    }),
  ];

  await run({
    model: input.model,
    operation: "introducible",
    identity: { id: user.id, name: user.name ? `${user.name}'s agent` : user.id },
    intent,
    instructions: INTRODUCIBLE_PROMPT,
    prompt: context(input),
    tools,
    maxSteps: 2,
    requireTool: true,
    ...(input.now ? { now: input.now } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  return decision;
}
