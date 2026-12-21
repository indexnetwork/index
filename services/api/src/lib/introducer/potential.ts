import { createModel, introducible, type Introducible, type Model } from '@indexnetwork/agent';
import { generateText, jsonSchema, Output } from 'ai';

import { log } from '../log';

const logger = log.lib.from('introducer/potential');

let model: Model | null = null;
function potentialModel(): Model {
  model ??= createModel({
    apiKey: process.env.OPENROUTER_API_KEY,
    headers: { 'HTTP-Referer': 'https://index.network/introduce', 'X-Title': 'Index Intro Desk' },
    zeroRetention: true,
  });
  return model;
}

const potentialSchema = jsonSchema<{ potential: number }>({
  type: 'object',
  properties: {
    potential: { type: 'number', description: '0 to 100: how much a warm introduction to one specific person would move this forward.' },
  },
  required: ['potential'],
  additionalProperties: false,
});

function promptFor(text: string): string {
  return [
    'Someone wrote down what they are looking for. Other people who know them a little may be asked: "do you know someone you could introduce them to?"',
    'Score from 0 to 100 how much a warm introduction to one specific person would move this forward, and how reasonable it is to ask an acquaintance to make it.',
    '',
    `What they wrote: ${text.replace(/\s+/g, ' ').trim().slice(0, 1200)}`,
    '',
    'High (70 to 100): a concrete ask for a kind of person where trust opens the door. Raising money from investors, hiring for a named role, finding customers, pilots or design partners, a cofounder, a specific expert, adviser or partner company.',
    'Middle (40 to 69): a real ask, but vague about who, or one where a cold message works about as well.',
    'Low (0 to 39), any one of these is enough:',
    '- It offers something instead of asking for someone ("happy to give feedback", "available to mentor").',
    '- It is open-ended: comparing notes, meeting like-minded people, exploring a topic, building a community or group.',
    '- It is an errand or a thing, not a person: housing, an object, a ticket, a venue.',
    '- It recruits people to a cause, a movement or an event.',
    '- It describes the writer and asks for nobody in particular.',
    '- It is personal or sensitive (health, legal trouble, money trouble, relationships), or says it is quiet, confidential or stealth: the writer would not want acquaintances passing it on.',
    '- An acquaintance would be embarrassed to put it to a friend, such as asking founders whether they want to sell their company.',
  ].join('\n');
}

/** How much a warm introduction would help an intent, 0 to 100; null when the model fails or answers with something unusable. */
export async function introPotential(text: string): Promise<number | null> {
  if (!text.trim()) return 0;
  try {
    const { output } = await generateText({
      model: potentialModel(),
      output: Output.object({ schema: potentialSchema }),
      prompt: promptFor(text),
    });
    if (!output || !Number.isFinite(output.potential)) return null;
    return Math.round(Math.min(100, Math.max(0, output.potential)));
  } catch (error) {
    logger.warn('Scoring introduction potential failed', { error: String(error) });
    return null;
  }
}

/**
 * What an agent's decision is stored as, on the same 0 to 100 scale the
 * introducer thresholds read: `open` clears the bar for everyone, `asked`
 * only the lower bar for someone who looked the owner up by name.
 */
const DECIDED: Record<Introducible, number> = { open: 90, asked: 65, closed: 0 };

/**
 * The intent's own agent decides whether the intent may be shown to people
 * who might introduce someone for it.
 *
 * @param input - The owner, the intent, and the owner's other live intents (private ones included).
 * @returns The decision on the 0 to 100 scale; null when the agent's run failed or decided nothing.
 */
export async function agentIntroPotential(input: {
  owner: { id: string; name: string | null; intro: string | null };
  intent: { id: string; text: string };
  others: { statement: string; private: boolean }[];
}): Promise<number | null> {
  if (!input.intent.text.trim()) return 0;
  try {
    const decision = await introducible({
      user: input.owner,
      intent: { id: input.intent.id, statement: input.intent.text },
      others: input.others,
      model: potentialModel(),
    });
    return decision ? DECIDED[decision] : null;
  } catch (error) {
    logger.warn('Agent decision on introductions failed', { intentId: input.intent.id, error: String(error) });
    return null;
  }
}
