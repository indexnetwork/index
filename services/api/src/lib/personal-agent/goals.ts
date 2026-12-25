import type { UserEventType } from '../user-events';

/**
 * What the personal agent pursues on its own, between the person's messages.
 *
 * Intent agents each work one intent. The personal agent owns the person: their
 * attention, their open slots, and what it has learned about them. Each goal
 * below is one thing it keeps true for them. A goal wakes on events, decides
 * with one decision-model call among its `delivery` options, and spends from at
 * most one budget.
 */

/** The person showed up or left. Nothing publishes these yet: they are the missing presence signal. */
export type PresenceEventType = 'presence.here' | 'presence.away';

/** Anything a goal can wake on: an event on the person's stream, or presence. */
export type GoalTrigger = UserEventType | PresenceEventType;

/**
 * What a goal spends when it acts.
 * - `interruption`: pulling the person back in (push, email). Reaching them while present is free.
 * - `opportunity`: one of the person's open slots for live opportunities.
 * - `none`: works without the person.
 */
export type GoalBudget = 'interruption' | 'opportunity' | 'none';

/** How a goal can deliver what it has, from cheapest to dearest. */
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

/** How much a goal may do. The person sets it; the agent never raises it. */
export type GoalLevel = 'off' | 'quiet' | 'normal';

export type GoalId =
  | 'unblock'
  | 'surface'
  | 'follow_through'
  | 'keep_intents_true'
  | 'learn'
  | 'welcome_back'
  | 'give_back';

export interface Goal {
  id: GoalId;
  /** The goal in one line, as the decision model and the person read it. */
  aim: string;
  /** Higher wins when two goals want the same interruption or slot. */
  weight: number;
  /** Events that make the goal worth a decision now. */
  wakesOn: readonly GoalTrigger[];
  budget: GoalBudget;
  /** What the goal may do at `normal`. `quiet` drops `reach_out` and `show_now` becomes `hold_until_here`. */
  delivery: readonly Delivery[];
  /** When this goal is allowed to spend an interruption. Read by the decision model. */
  reachOutWhen?: string;
  /** How we know it works: what is counted, from what record. */
  measure: string;
  /** The level the goal starts at. */
  level: GoalLevel;
}

/** The person's limits. Daily pace, never a monthly cap. */
export interface GoalBudgets {
  /** Times per day the agent may pull the person back in. Showing things while they are present is not counted. */
  interruptionsPerDay: number;
  /** Opportunities the person can hold open at once, across all intents. */
  opportunitySlots: number;
  /** Minutes after the last activity the person still counts as present. */
  presentForMinutes: number;
}

export const DEFAULT_BUDGETS: GoalBudgets = {
  interruptionsPerDay: 2,
  opportunitySlots: 5,
  presentForMinutes: 5,
};

/** The personal agent's goals, highest weight first. */
export const GOALS: readonly Goal[] = [
  {
    id: 'unblock',
    aim: 'Keep negotiations moving: answer what the agent already knows, and get the person\'s answer when only they can give it.',
    weight: 5,
    wakesOn: ['question.pending', 'principal.input', 'presence.here'],
    budget: 'interruption',
    delivery: ['note', 'next_brief', 'hold_until_here', 'show_now', 'reach_out'],
    reachOutWhen: 'Other people\'s negotiations are waiting on this answer and one will expire before the next brief.',
    measure: 'Hours negotiations spend waiting on the person, from question asked to answered, per question group.',
    level: 'normal',
  },
  {
    id: 'surface',
    aim: 'Get the best opportunities in front of the person before they expire, within their open slots.',
    weight: 4,
    wakesOn: ['opportunity.new', 'opportunity.status', 'negotiation.settled', 'presence.here', 'presence.away'],
    budget: 'opportunity',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now', 'reach_out'],
    reachOutWhen: 'It is a strong fit, it expires before the next brief, and a slot is free.',
    measure: 'Share of opportunities seen by the person before they expire, and share of those answered.',
    level: 'normal',
  },
  {
    id: 'follow_through',
    aim: 'Turn a yes into a real meeting: nudge the first message, then ask how it went.',
    weight: 3,
    wakesOn: ['opportunity.status', 'message', 'presence.here'],
    budget: 'interruption',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now'],
    measure: 'Share of accepted opportunities with a first message within 3 days, and with an outcome reported.',
    level: 'normal',
  },
  {
    id: 'keep_intents_true',
    aim: 'Keep the person\'s intents saying what they want now: notice when one goes stale or keeps getting passed on, and offer a rewrite as 2 to 4 choices.',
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
    weight: 1,
    wakesOn: ['introduction.status', 'introduction.report', 'presence.here'],
    budget: 'interruption',
    delivery: ['drop', 'next_brief', 'hold_until_here', 'show_now'],
    measure: 'Introductions the person made that the other two both accepted.',
    level: 'normal',
  },
];

/** The person's changes to the defaults. */
export interface GoalOverrides {
  levels?: Partial<Record<GoalId, GoalLevel>>;
  budgets?: Partial<GoalBudgets>;
}

/** A goal as it runs for one person: their level applied to what it may do. */
export interface ActiveGoal extends Goal {
  delivery: readonly Delivery[];
}

/**
 * Applies one person's levels: `off` removes a goal, `quiet` never reaches out
 * and never shows anything unasked while they are busy.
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
  return { goals, budgets: { ...DEFAULT_BUDGETS, ...overrides.budgets } };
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
 * The decision one goal asks the decision model, with only the options it may
 * use right now. `reach_out` is offered only while interruptions are left, and
 * `show_now` only while the person is present.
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
  const reach = options.reach_out && goal.reachOutWhen ? ` Reach out only when: ${goal.reachOutWhen}` : '';
  return {
    question: `You act for one person. Your goal: ${goal.aim} What should happen with this now?${reach}`,
    options,
  };
}
