import { answer, createModel, type Model } from '../ai/model';

import { log } from '../log';

const logger = log.lib.from('introducer/judge');

export interface JudgeInput {
  introducer: { name: string; intro: string | null; intents: string[] };
  member: { name: string; intro: string | null; intent: string; network: string };
  contact: { name: string; headline: string; socials: string[] };
}

export interface Judgment {
  mutual: boolean;
  memberGets: string;
  contactGets: string;
  memberLine: string;
  contactLine: string;
  draft: string;
  /** 0 to 100: how much the member gains. */
  memberGains: number;
  /** 0 to 100: how much the contact gains. */
  contactGains: number;
  /** The pair's value: the lower of the two gains, since an intro is only as good as it is for the side that gains less. */
  value: number;
}

let model: Model | null = null;
function judgeModel(): Model {
  model ??= createModel({
    apiKey: process.env.OPENROUTER_API_KEY,
    headers: { 'HTTP-Referer': 'https://index.network/introduce', 'X-Title': 'Index Intro Desk' },
    // Prompts carry Google contact data: no provider may keep or train on them.
    zeroRetention: true,
  });
  return model;
}

type Verdict = Omit<Judgment, 'value'>;

const judgmentSchema = {
  type: 'object',
  properties: {
    mutual: { type: 'boolean', description: 'True only when memberGets and contactGets are both concrete.' },
    memberGets: { type: 'string', description: 'One sentence: what the member gets from meeting the contact. Empty when nothing concrete.' },
    contactGets: { type: 'string', description: 'One sentence: what the contact gets from meeting the member. Empty when nothing concrete.' },
    memberLine: { type: 'string', description: 'At most 80 characters completing "<member first name> …" with what they need, e.g. "needs a payments design partner". Lowercase, no period.' },
    contactLine: { type: 'string', description: 'At most 80 characters completing "<contact first name> …" with who they are for this pair, from their headline and links only, e.g. "runs checkout at Stripe". Lowercase, no period.' },
    draft: { type: 'string', description: "At most 280 characters, two or three short sentences, the introducer writing in the first person to both people, first names: a playful nudge naming what each gets, ending with one personal joke about the introducer's relationship with them. Claim nothing about the contact beyond their headline and links. No flattery, no emoji." },
    memberGains: { type: 'number', description: '0 to 100: how much the member gains from meeting the contact. Under 50 when it is little.' },
    contactGains: { type: 'number', description: '0 to 100: how much the contact gains from meeting the member. Under 50 when it is little.' },
  },
  required: ['mutual', 'memberGets', 'contactGets', 'memberLine', 'contactLine', 'draft', 'memberGains', 'contactGains'],
  additionalProperties: false,
};

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function promptFor(input: JudgeInput): string {
  const { introducer, member, contact } = input;
  const who = firstName(introducer.name);
  return [
    `You are ${who}'s personal agent. You know ${who}. Decide whether introducing these two people gives each of them something real.`,
    '',
    `${who} (the introducer)${introducer.intro ? `: ${clip(introducer.intro, 300)}` : ''}`,
    introducer.intents.length ? `What ${who} is public about wanting:\n${introducer.intents.map((t) => `- ${clip(t, 300)}`).join('\n')}` : '',
    '',
    `${firstName(member.name)} (in the ${member.network || 'same'} network as ${who})${member.intro ? `: ${clip(member.intro, 300)}` : ''}`,
    `${firstName(member.name)} wants: ${clip(member.intent, 300)}`,
    '',
    `${firstName(contact.name)} (in ${who}'s address book, not on Index). All we know about them:`,
    contact.headline ? `Headline: ${clip(contact.headline, 300)}` : 'Headline: none',
    contact.socials.length ? `Links: ${contact.socials.slice(0, 6).join(', ')}` : 'Links: none',
    '',
    'Rules:',
    `- Set mutual to true only when both memberGets and contactGets are concrete: something ${firstName(member.name)} can use now, and something ${firstName(contact.name)} would plausibly want.`,
    `- Do not guess what ${firstName(contact.name)} wants from a shared topic alone. A shared topic is not a reason for either of them.`,
    `- Claim nothing about ${firstName(contact.name)} beyond the headline and links above.`,
    `- Score memberGains and contactGains on their own, each from 0 to 100: how much ${firstName(member.name)} gains, and how much ${firstName(contact.name)} gains. Be strict with the side that gains less.`,
    '- When mutual is false, still fill every field with your best short text.',
    `- The draft is short and playful, written by ${who} in the first person ("I", never "${who}") to both of them, like a text from a friend: two or three short sentences, first names, naming what each of them gets.`,
    `- The draft always ends with one personal joke about ${who}'s relationship with them: ${who} as their friend, fan or self-appointed matchmaker. Tease ${who}, never either of them. Warm and a little cheeky, never cringe.`,
    `  e.g. "Karim, meet Miko: you're raising for stablecoin FX, Miko backs exactly that at gumi. I'm told this is my one useful skill." Write a fresh joke for every pair; never reuse this one.`,
    '- Make up no shared history, events or facts, and never mention address books, contacts, networks, Index or software: the joke is about the friendship, not how this tool found them.',
    `- ${firstName(contact.name)} may read the draft: it can be quoted to them in the introduction email. No flattery, no hype, no emoji.`,
    '- memberLine and contactLine are at most 80 characters each; the draft is at most 280.',
  ].filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n');
}

/** Whether introducing these two gives each something real; null when the model fails or returns something unusable. */
export async function judgePair(input: JudgeInput): Promise<Judgment | null> {
  let output: Verdict | undefined;
  try {
    output = await answer<Verdict>(judgeModel(), {
      schema: judgmentSchema,
      prompt: promptFor(input),
    });
  } catch (error) {
    logger.warn('Judging a pair failed', { error: String(error) });
    return null;
  }
  if (!output || typeof output.mutual !== 'boolean' || !Number.isFinite(output.memberGains) || !Number.isFinite(output.contactGains)) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const memberGets = text(output.memberGets);
  const contactGets = text(output.contactGets);
  const memberLine = clip(text(output.memberLine), 80);
  const contactLine = clip(text(output.contactLine), 80);
  const draft = clip(text(output.draft), 400);
  if (output.mutual && (!memberGets || !contactGets || !memberLine || !contactLine || !draft)) return null;
  const gains = (n: number) => Math.round(Math.min(100, Math.max(0, n)));
  const memberGains = gains(output.memberGains);
  const contactGains = gains(output.contactGains);
  return {
    mutual: output.mutual,
    memberGets, contactGets, memberLine, contactLine, draft,
    memberGains, contactGains, value: Math.min(memberGains, contactGains),
  };
}

const draftSchema = {
  type: 'object',
  properties: {
    draft: { type: 'string', description: 'The introduction, at most 400 characters, two or three sentences, in the introducer\'s first person.' },
  },
  required: ['draft'],
  additionalProperties: false,
};

/**
 * The intro an introducer sends for a pair they chose themselves: why these
 * two should talk, from what the member asked for and what is known about
 * the contact. No verdict: the introducer already decided.
 * @returns The draft, or null when the model fails or returns nothing usable.
 */
export async function draftIntro(input: JudgeInput): Promise<string | null> {
  const { introducer, member, contact } = input;
  const who = firstName(introducer.name);
  const m = firstName(member.name);
  const c = firstName(contact.name);
  const prompt = [
    `You are ${who}'s personal agent. ${who} has decided to introduce ${m} and ${c}. Write the short message ${who} sends to both of them.`,
    '',
    `${who} (the introducer)${introducer.intro ? `: ${clip(introducer.intro, 300)}` : ''}`,
    '',
    `${m}${member.intro ? `: ${clip(member.intro, 300)}` : ''}`,
    `${m} is looking for: ${clip(member.intent, 400)}`,
    '',
    `${c}. All we know about them:`,
    contact.headline ? `Headline: ${clip(contact.headline, 300)}` : 'Headline: none',
    contact.socials.length ? `Links: ${contact.socials.slice(0, 6).join(', ')}` : 'Links: none',
    '',
    'Rules:',
    `- Two or three short sentences, at most 400 characters, written by ${who} in the first person ("I", never "${who}"), addressing both by first name.`,
    `- Say the specific reason they should talk: what ${m} is looking for, in a few of ${m}'s own words, and what about ${c} makes ${c} the right person for it.`,
    `- Say what ${c} would get out of it only when the headline makes it plain. Never guess.`,
    `- Claim nothing about ${c} beyond the headline and links. With no headline, say what ${m} is looking for and that I think the two of you should talk.`,
    '- Plain and warm, like a note from a friend who knows both. No jokes, no flattery, no hype, no emoji, no sign-off.',
    '- Make up no shared history, events or facts, and never mention address books, contacts, networks, Index or software.',
  ].filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n');
  try {
    const output = await answer<{ draft?: unknown }>(judgeModel(), { schema: draftSchema, prompt });
    const draft = typeof output?.draft === 'string' ? clip(output.draft, 400) : '';
    return draft || null;
  } catch (error) {
    logger.warn('Drafting an intro failed', { error: String(error) });
    return null;
  }
}
