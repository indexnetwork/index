import type { AgentBudgetStatus } from '../../adapters/agent-budget.database.adapter';
import type { UserEventType } from '../user-events';

/**
 * What the personal agent pursues on its own, between the person's messages.
 *
 * Intent agents each work one intent. The personal agent owns the person: what
 * their agents spend finding opportunities, when the person is pulled back in,
 * and what it has learned about them. Each goal below is one thing it keeps
 * true for them. A goal wakes on events, decides with one decision-model call
 * among the options it may use right now, and spends from at most one budget.
 *
 * Two budgets:
 * - discovery: the agent's discovery fees, what it spends finding and checking
 *   opportunities. An agreed accept costs {@link AgentBudgetStatus.acceptCents};
 *   the balance and today's spend come from the agent budget.
 * - interruption: pulling the person back in with a push or an email. Showing
 *   something while they are in Index is free.
 */

/** The person showed up or left. Nothing publishes these yet: they are the missing presence signal. */
export type PresenceEventType = 'presence.here' | 'presence.away';

/** Anything a goal can wake on: an event on the person's stream, or presence. */
export type GoalTrigger = UserEventType | PresenceEventType;

/** What a goal spends when it acts. `none` works without spending either. */
export type GoalBudget = 'discovery' | 'interruption' | 'none';

/** How a goal can deliver what it has to the person, from cheapest to dearest. */
export type Delivery = 'drop' | 'note' | 'next_brief' | 'hold_until_here' | 'show_now' | 'reach_out';

/** What each delivery means, as the decision model reads it. */
export const DELIVERY_MEANING: Record<Delivery, string> = {
  drop: 'Let it go: it is not worth the person\'s attention.',
  note: 'Keep it in the notebook only; nothing reaches the person.',
  next_brief: 'Put it in the next brief, with everything else that can wait.',
  hold_until_here: 'Wait until the person is in Index, then show it in place.',
  show_now: 'The person is in Index now: show it in place. Costs nothing.',
  reach_out: 'Pull the person back in with a push or an email now. Spends one interruption.',
};

/** What the discovery goal can do with one intent's share of the discovery fees. */
export type DiscoveryMove = 'spend' | 'wait' | 'slow' | 'stop';

/** What each discovery move means, as the decision model reads it. */
export const DISCOVERY_MEANING: Record<DiscoveryMove, string> = {
  spend: 'Spend on this intent now: let its agent agree to the opportunity in front of it.',
  wait: 'Not now: keep this intent\'s share for a better opportunity later today or tomorrow.',
  slow: 'Spend less on this intent until what it finds gets accepted more often.',
  stop: 'Stop spending on this intent and offer the person a rewrite: what it finds keeps getting passed.',
};

/** How much a goal may do. The person sets it; the agent never raises it. */
export type GoalLevel = 'off' | 'quiet' | 'normal';

export type GoalId =
  | 'unblock'
  | 'surface'
  | 'discover'
  | 'follow_through'
  | 'keep_intents_true'
  | 'learn'
  | 'welcome_back'
  | 'give_back';

export interface Goal {
  id: GoalId;
  /** The goal in one line, as the decision model and the person read it. */
  aim: string;
  /** The goal as the agent works it: what to do, what to check first, and what never to do. */
  text: string;
  /** Higher wins when two goals want the same moment or the same spend. */
  weight: number;
  /** Events that make the goal worth a decision now. */
  wakesOn: readonly GoalTrigger[];
  budget: GoalBudget;
  /** How it may reach the person at `normal`. `quiet` drops `reach_out`, and `show_now` becomes `hold_until_here`. */
  delivery: readonly Delivery[];
  /** How it may spend discovery fees. Only the discovery goal has these. */
  moves?: readonly DiscoveryMove[];
  /** When this goal may spend: an interruption, or discovery past today's pace. Read by the decision model. */
  spendWhen?: string;
  /** How we know it works: what is counted, from what record. */
  measure: string;
  /** The level the goal starts at. */
  level: GoalLevel;
}

/** The person's limits. Daily pace and a balance, never a monthly period. */
export interface GoalBudgets {
  interruption: {
    /** Times per day the agent may pull the person back in. Showing things while they are present is not counted. */
    perDay: number;
    /** Minutes after the last activity the person still counts as present. */
    presentForMinutes: number;
  };
  discovery: {
    /**
     * Agreed accepts a day the agent paces toward. One more is allowed on a day
     * with an exceptional fit, never at `quiet`. The balance itself is the
     * agent budget's; this only paces it.
     */
    acceptsPerDay: number;
  };
}

export const DEFAULT_BUDGETS: GoalBudgets = {
  interruption: { perDay: 2, presentForMinutes: 5 },
  discovery: { acceptsPerDay: 3 },
};

/** The personal agent's goals, highest weight first. */
export const GOALS: readonly Goal[] = [
  {
    id: 'unblock',
    aim: 'Keep negotiations moving: answer what the agent already knows, and get the person\'s answer when only they can give it.',
    text: 'Other people\'s negotiations stop when they need something only your person knows. Look in the notebook and their intents first. If the answer is there, give it yourself and note that you did. Ask your person only what you can\'t answer, as one question with 2 to 4 choices, and fold questions about the same fact into one so they answer once for everyone waiting. When they\'re in Index, show it in place. When they\'re away, it goes in the next brief, unless people are waiting and it expires before then. Never ask them something they already answered.',
    weight: 6,
    wakesOn: ['question.pending', 'principal.input', 'presence.here'],
    budget: 'interruption',
    delivery: ['note', 'next_brief', 'hold_until_here', 'show_now', 'reach_out'],
    spendWhen: 'Other people\'s negotiations are waiting on this answer and one will expire before the next brief.',
    measure: 'Hours negotiations spend waiting on the person, from question asked to answered, per question group.',
    level: 'normal',
  },
  {
    id: 'surface',
    aim: 'Get the best opportunities in front of the person before they expire, without burying them.',
    text: 'Opportunities your agents agreed on wait for your person\'s yes. Show the ones most likely to lead somewhere first, not the newest. While they\'re in Index, show them in place. When they\'re away, they wait for the brief. If they already have more waiting than they get through in a few days, hold new ones back instead of piling them on. Reach out only for a strong fit that expires before the next brief. Never accept or pass for them: that\'s their call. Let weak ones expire quietly instead of asking about them.',
    weight: 5,
    wakesOn: ['opportunity.new', 'opportunity.status', 'presence.here', 'presence.away'],
    budget: 'interruption',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now', 'reach_out'],
    spendWhen: 'It is a strong fit and it expires before the next brief.',
    measure: 'Share of opportunities the person saw before they expired, and share of those they answered.',
    level: 'normal',
  },
  {
    id: 'discover',
    aim: 'Spend the discovery fees where they lead somewhere: on the intents whose opportunities the person actually takes.',
    text: 'Your agents spend discovery fees to find and check opportunities. Spread them across your person\'s active intents at an even daily pace, so one busy intent can\'t use up what the others need. Lean toward the intents whose opportunities they accept and talk about, and away from the ones whose opportunities they keep passing. When an intent\'s opportunities keep getting passed, stop spending on it and offer them a rewrite instead. Spend past the day\'s pace only for an exceptional fit. Never spend on a paused intent. Don\'t pick who to talk to by rank: the negotiation decides. In the brief, say what was spent and what it found.',
    weight: 4,
    wakesOn: ['intent.created', 'intent.updated', 'intent.lifecycle', 'negotiation.turn', 'negotiation.settled', 'opportunity.status'],
    budget: 'discovery',
    delivery: ['note', 'next_brief'],
    moves: ['spend', 'wait', 'slow', 'stop'],
    spendWhen: 'Past today\'s pace, only when this opportunity is clearly better than what the intent usually finds.',
    measure: 'Discovery fees per accepted opportunity, and per opportunity that led to a first message, per intent.',
    level: 'normal',
  },
  {
    id: 'follow_through',
    aim: 'Turn a yes into a real meeting: nudge the first message, then ask how it went.',
    text: 'A yes only matters if they actually talk. After both sides accept, check whether a first message went out. If two days pass in silence, offer to draft it or suggest a time, as 2 to 4 choices. After they\'ve talked, ask once how it went, with choices like meeting again, useful, or not a fit. Ask once. If they don\'t answer, let it go.',
    weight: 3,
    wakesOn: ['opportunity.status', 'message', 'presence.here'],
    budget: 'none',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now'],
    measure: 'Share of accepted opportunities with a first message within 3 days, and with an outcome reported.',
    level: 'normal',
  },
  {
    id: 'keep_intents_true',
    aim: 'Keep the person\'s intents saying what they want now: notice when one goes stale or keeps getting passed on, and offer a rewrite as 2 to 4 choices.',
    text: 'An intent is what your person wants now, in their words. Watch for signs it no longer fits: they keep passing on what it finds, discovery stopped spending on it, it has found nothing in 30 days, or they say something that contradicts it. Then offer 2 to 4 rewrites in their words, plus keeping it as is. Never change, pause or archive an intent without their clear yes. When they edit one, its new words are the truth from then on.',
    weight: 2,
    wakesOn: ['intent.created', 'intent.updated', 'intent.lifecycle', 'opportunity.status'],
    budget: 'none',
    delivery: ['drop', 'next_brief', 'hold_until_here'],
    measure: 'Share of active intents that had an accepted opportunity, an edit, or an answer in the last 30 days.',
    level: 'normal',
  },
  {
    id: 'learn',
    aim: 'Keep lasting facts from the person\'s answers in their notebook, so no one asks them the same thing twice.',
    text: 'Keep what lasts from your person\'s answers: where they are, what they will and won\'t do, who they want to meet, how they like to be reached. Write each as a short fact in their terms, with the date. Don\'t keep moods, one-off plans, or anything about other people. When a new fact contradicts an old one, the new one wins and the old one goes. Check the notebook before you ask them anything.',
    weight: 2,
    wakesOn: ['principal.input', 'intent.updated'],
    budget: 'none',
    delivery: ['note'],
    measure: 'Share of new questions answered from the notebook instead of asking the person.',
    level: 'normal',
  },
  {
    id: 'welcome_back',
    aim: 'When the person comes back, give them everything that waited, in one place, most urgent first.',
    text: 'When your person comes back after time away, show them in one place what waited: questions others are stuck on first, then opportunities about to expire, then the rest. Keep it short: say how many, show the top few, link the others. No long greeting, and nothing they\'ve already seen.',
    weight: 1,
    wakesOn: ['owner.returned', 'presence.here'],
    budget: 'none',
    delivery: ['drop', 'show_now'],
    measure: 'Share of held items answered within the visit they were shown in.',
    level: 'normal',
  },
  {
    id: 'give_back',
    aim: 'Help the person help others: introductions only they can make, and other people\'s questions they can answer.',
    text: 'Your person can help others too. When someone in their networks needs an introduction only your person can make, or an answer only they know, offer it. Offer at most one a day, and never while things are waiting on them. Never name people to others or pass on what someone shared privately. An introduction needs both sides to agree first.',
    weight: 1,
    wakesOn: ['introduction.status', 'introduction.report', 'presence.here'],
    budget: 'none',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now'],
    measure: 'Introductions the person made that the other two both accepted.',
    level: 'normal',
  },
];

/** The person's changes to the defaults. */
export interface GoalOverrides {
  levels?: Partial<Record<GoalId, GoalLevel>>;
  budgets?: {
    interruption?: Partial<GoalBudgets['interruption']>;
    discovery?: Partial<GoalBudgets['discovery']>;
  };
}

/** A goal as it runs for one person: their level applied to what it may do. */
export interface ActiveGoal extends Goal {
  delivery: readonly Delivery[];
}

/**
 * Applies one person's levels: `off` removes a goal, `quiet` never reaches out,
 * never shows anything unasked while they are busy, and never spends past pace.
 *
 * @param overrides - The person's levels and budgets.
 * @returns Their goals, highest weight first, and their budgets.
 */
export function resolveGoals(overrides: GoalOverrides = {}): { goals: ActiveGoal[]; budgets: GoalBudgets } {
  const goals: ActiveGoal[] = [];
  for (const goal of GOALS) {
    const level = overrides.levels?.[goal.id] ?? goal.level;
    if (level === 'off') continue;
    const delivery = level === 'quiet'
      ? [...new Set(goal.delivery.filter((d) => d !== 'reach_out').map((d) => (d === 'show_now' ? 'hold_until_here' : d)))]
      : goal.delivery;
    goals.push({ ...goal, level, delivery });
  }
  goals.sort((a, b) => b.weight - a.weight);
  return {
    goals,
    budgets: {
      interruption: { ...DEFAULT_BUDGETS.interruption, ...overrides.budgets?.interruption },
      discovery: { ...DEFAULT_BUDGETS.discovery, ...overrides.budgets?.discovery },
    },
  };
}

/**
 * @param goals - The person's active goals.
 * @param trigger - What just happened.
 * @returns The goals that should decide now, highest weight first.
 */
export function goalsWokenBy(goals: readonly ActiveGoal[], trigger: GoalTrigger): ActiveGoal[] {
  return goals.filter((goal) => goal.wakesOn.includes(trigger));
}

/**
 * The delivery decision one goal asks the decision model, with only the
 * options it may use right now. `reach_out` is offered only while the person
 * is away and interruptions are left, and `show_now` only while they are here.
 *
 * @param goal - The goal deciding.
 * @param now - Whether the person is present, and interruptions left today.
 * @returns The question and its options, keyed by delivery.
 */
export function goalDecision(goal: ActiveGoal, now: { present: boolean; interruptionsLeft: number }): {
  question: string;
  options: Partial<Record<Delivery, string>>;
} {
  const options: Partial<Record<Delivery, string>> = {};
  for (const delivery of goal.delivery) {
    if (delivery === 'show_now' && !now.present) continue;
    if (delivery === 'hold_until_here' && now.present) continue;
    if (delivery === 'reach_out' && (now.present || now.interruptionsLeft <= 0)) continue;
    options[delivery] = DELIVERY_MEANING[delivery];
  }
  const reach = options.reach_out && goal.spendWhen ? ` Reach out only when: ${goal.spendWhen}` : '';
  return {
    question: `You act for one person. Your goal: ${goal.aim} What should happen with this now?${reach}`,
    options,
  };
}

/**
 * The spending decision the discovery goal asks for one intent's opportunity.
 * `spend` is offered only while the agent budget allows another accept: within
 * the balance, and within today's pace plus one exceptional accept (none at
 * `quiet`). The agent budget still refuses anything past its own limits.
 *
 * @param goal - The discovery goal.
 * @param budget - The agent budget's status now.
 * @param pace - The person's discovery pace.
 * @returns The question and its options, keyed by move.
 */
export function discoveryDecision(
  goal: ActiveGoal,
  budget: Pick<AgentBudgetStatus, 'enabled' | 'monthlyCents' | 'spentCents' | 'acceptCents' | 'acceptsToday'>,
  pace: GoalBudgets['discovery'],
): { question: string; options: Partial<Record<DiscoveryMove, string>> } {
  const left = budget.monthlyCents - budget.spentCents;
  const ceiling = pace.acceptsPerDay + (goal.level === 'quiet' ? 0 : 1);
  const canSpend = !budget.enabled || (left >= budget.acceptCents && budget.acceptsToday < ceiling);
  const pastPace = budget.acceptsToday >= pace.acceptsPerDay;

  const options: Partial<Record<DiscoveryMove, string>> = {};
  for (const move of goal.moves ?? []) {
    if (move === 'spend' && !canSpend) continue;
    options[move] = DISCOVERY_MEANING[move];
  }
  const exceptional = options.spend && pastPace && goal.spendWhen
    ? ` Today's pace is reached: spend only when: ${goal.spendWhen}`
    : '';
  return {
    question: `You act for one person. Your goal: ${goal.aim} What should this intent do with its share now?${exceptional}`,
    options,
  };
}

/** What every goal shares: who the agent works for and what it spends. */
export const GOALS_PREAMBLE = `Between your person's messages you work toward the goals below, for them and only them. You spend two things for them. Discovery fees pay for finding and checking opportunities: spend them where they lead somewhere. Their attention is the scarcer one: showing something while they're in Index costs nothing, but pulling them back in with a push or an email costs one interruption, and you have few. When two goals want the same moment, the one listed first wins. Every question you ask them has 2 to 4 choices.`;

/**
 * @param goals - The person's active goals, highest weight first.
 * @param budgets - Their budgets.
 * @returns The goals as the agent reads them: the preamble, the budgets, then each goal.
 */
export function goalsText(goals: readonly ActiveGoal[], budgets: GoalBudgets): string {
  const limits = `You may interrupt them ${budgets.interruption.perDay} times a day. Discovery paces at about ${budgets.discovery.acceptsPerDay} agreed opportunities a day.`;
  const quiet = (goal: ActiveGoal) => (goal.level === 'quiet'
    ? goal.budget === 'discovery'
      ? ' They asked you to keep this one quiet: never spend past the day\'s pace.'
      : ' They asked you to keep this one quiet: never interrupt them for it, and wait until they look.'
    : '');
  return [GOALS_PREAMBLE, limits, ...goals.map((goal, i) => `${i + 1}. ${goal.text}${quiet(goal)}`)].join('\n\n');
}
