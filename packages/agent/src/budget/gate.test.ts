import { describe, expect, test } from "bun:test";
import type { AgentBudget } from "@indexnetwork/client";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";

import type { Model } from "../model.ts";

import type { NegotiateInput, NegotiateResult } from "../types.ts";

import { createBudgetGate, createBudgetPlanner } from "./gate.ts";

const NOW = () => new Date("2026-12-01T09:00:00Z");

const BUDGET: AgentBudget = {
  enabled: true, agentId: "a1", monthlyCents: 5000, acceptCents: 50, dailyAccepts: 3,
  periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2027-01-01T00:00:00.000Z",
  spentCents: 0, spentTodayCents: 0, acceptsToday: 0, activeIntents: 1, intents: [],
};

/** A model on pi-ai's faux provider that answers every request with `respond`. */
function faux(respond: FauxResponseFactory): Model {
  const core = createFauxCore({ provider: "faux" });
  core.setResponses(Array.from({ length: 50 }, () => respond));
  return { models: ["faux"], apiKey: "test", stream: core.streamSimple };
}

/** The judge's answer: one `record_value` call. */
const scoredAs = (value: number, reason: string) => fauxAssistantMessage([fauxToolCall("record_value", { value, reason })], { stopReason: "toolUse" });

/** A judge that always scores `value`, counting its calls. */
function judge(value: number | Error) {
  const calls = { n: 0 };
  const model = faux(() => {
    calls.n++;
    if (value instanceof Error) return fauxAssistantMessage([], { stopReason: "error", errorMessage: value.message });
    return scoredAs(value, "Fits the goal.");
  });
  return { model, calls };
}

function input(decision: "continue" | "accept" = "continue"): NegotiateInput {
  return {
    user: { id: "u1", name: "Ada" },
    intent: { id: "i1", statement: "Raise a seed round for a climate data startup" },
    brief: "Looking for climate-focused seed investors.",
    opportunity: { id: "o1", counterpart: "Grace", status: "negotiating", decision, actions: ["accept", "counter", "decline"], turns: [] },
    model: judge(0).model,
  };
}

const accept: NegotiateResult = { turn: { action: "accept", message: "Accepting on Ada's behalf." } };

async function gate(value: number | Error, budget: AgentBudget | null, result: NegotiateResult = accept, decision?: "accept") {
  const { model, calls } = judge(value);
  const hook = createBudgetGate({ model, readBudget: async () => budget, now: NOW });
  const out = await hook(input(decision), async () => result);
  return { out, calls };
}

describe("budget gate", () => {
  test("lets a turn that is not an accept through without reading anything", async () => {
    const counter: NegotiateResult = { turn: { action: "counter", message: "What stage?" } };
    const { out, calls } = await gate(0.9, BUDGET, counter);
    expect(out).toBe(counter);
    expect(calls.n).toBe(0);
  });

  test("spends on an accept that clears the bar", async () => {
    const { out, calls } = await gate(0.7, BUDGET);
    expect(out).toBe(accept);
    expect(calls.n).toBe(1);
  });

  test("declines an accept not worth paying for, without naming the budget", async () => {
    const { out } = await gate(0.2, BUDGET);
    expect(out).toMatchObject({ turn: { action: "decline" } });
    if ("turn" in out) expect(out.turn.message.toLowerCase()).not.toContain("budget");
  });

  test("defers an accept worth it only on a lighter day", async () => {
    const busy = { ...BUDGET, acceptsToday: 2, spentTodayCents: 100, spentCents: 100 };
    const { out } = await gate(0.5, busy);
    expect(out).toMatchObject({ held: expect.stringContaining("lighter day") });
  });

  test("defers without asking the model when there is no money", async () => {
    const { out, calls } = await gate(0.99, { ...BUDGET, spentCents: 5000 });
    expect(out).toMatchObject({ held: expect.stringContaining("renews") });
    expect(calls.n).toBe(0);
  });

  test("accepts freely when Index has no budget or charges nothing", async () => {
    expect((await gate(0.1, null)).out).toBe(accept);
    expect((await gate(0.1, { ...BUDGET, enabled: false })).out).toBe(accept);
  });

  test("an accept the wake already decided is spent without the judge", async () => {
    const { out, calls } = await gate(0.1, BUDGET, accept, "accept");
    expect(out).toBe(accept);
    expect(calls.n).toBe(0);
  });

  test("a failing judge defers: an error is never a reason to spend", async () => {
    const { out } = await gate(new Error("model down"), BUDGET);
    expect(out).toMatchObject({ held: expect.stringContaining("spend check failed") });
  });
});

describe("daily ranking", () => {
  const scored = (values: Record<string, number>) => faux((context) => {
    const text = JSON.stringify(context);
    const value = Object.entries(values).find(([name]) => text.includes(name))?.[1] ?? 0;
    return scoredAs(value, "r");
  });
  const forCounterpart = (id: string, counterpart: string): NegotiateInput => ({ ...input(), opportunity: { ...input().opportunity, id, counterpart } });

  test("queues paid turns and spends the best first, until the day's bar stops it", async () => {
    // Today's share is already taken, so each accept waits for the morning.
    let state = { ...BUDGET, acceptsToday: 4, spentTodayCents: 200, spentCents: 200 };
    const planner = createBudgetPlanner({ model: scored({ Ann: 0.5, Bob: 0.9, Cid: 0.7, Dee: 0.2 }), readBudget: async () => state, now: NOW });
    for (const [id, name] of [["a", "Ann"], ["b", "Bob"], ["c", "Cid"]] as const) {
      expect(await planner.hook(forCounterpart(id, name), async () => accept)).toMatchObject({ held: expect.stringContaining("morning") });
    }
    // Under the floor: declined now, never queued.
    expect(await planner.hook(forCounterpart("d", "Dee"), async () => accept)).toMatchObject({ turn: { action: "decline" } });
    expect(await planner.queued("u1")).toBe(3);
    expect(await planner.owners()).toEqual(["u1"]);

    state = { ...BUDGET }; // the next morning
    const order: string[] = [];
    const result = await planner.spend("u1", async (id) => {
      order.push(id);
      state = { ...state, acceptsToday: state.acceptsToday + 1, spentTodayCents: state.spentTodayCents + 50, spentCents: state.spentCents + 50 };
      return true;
    });
    // Bob (0.9) clears 0.45, Cid (0.7) clears 0.53, Ann (0.5) misses 0.61 and waits.
    expect(order).toEqual(["b", "c"]);
    expect(result).toEqual({ spent: 2, declined: 0, waiting: 1 });
    expect(await planner.owners()).toEqual(["u1"]);
  });

  test("declines a paid turn that waited three mornings without clearing a bar", async () => {
    const full = { ...BUDGET, waiting: 99 };
    const planner = createBudgetPlanner({ model: scored({ Ann: 0.6 }), readBudget: async () => full, now: NOW });
    await planner.hook(forCounterpart("a", "Ann"), async () => accept);
    const sent: string[] = [];
    const submit = async (_: string, turn: { action: string }) => { sent.push(turn.action); return true; };
    expect((await planner.spend("u1", submit)).waiting).toBe(1);
    expect((await planner.spend("u1", submit)).waiting).toBe(1);
    expect(await planner.spend("u1", submit)).toEqual({ spent: 0, declined: 1, waiting: 0 });
    expect(sent).toEqual(["decline"]);
  });

  test("a flooded owner's proposals wait; a readable, caught-up inbox lets them out", async () => {
    const propose: NegotiateResult = { turn: { action: "propose", message: "p" } };
    const flooded = createBudgetPlanner({ model: scored({ Ann: 0.9 }), readBudget: async () => ({ ...BUDGET, waiting: 12, reviewsPerDay: 1 }), now: NOW });
    expect(await flooded.hook(forCounterpart("a", "Ann"), async () => propose)).toMatchObject({ held: expect.stringContaining("12 introductions") });
    expect(await flooded.queued("u1")).toBe(0);
    const caughtUp = createBudgetPlanner({ model: scored({ Ann: 0.9 }), readBudget: async () => ({ ...BUDGET, waiting: 3, reviewsPerDay: 1 }), now: NOW });
    expect(await caughtUp.hook(forCounterpart("a", "Ann"), async () => propose)).toBe(propose);
    const unreadable = createBudgetPlanner({ model: scored({ Ann: 0.9 }), readBudget: async () => { throw new Error("down"); }, now: NOW });
    expect(await unreadable.hook(forCounterpart("a", "Ann"), async () => propose)).toBe(propose);
  });

  test("only an accept is queued; counters and proposals go straight out", async () => {
    const planner = createBudgetPlanner({ model: scored({ Ann: 0.9 }), readBudget: async () => BUDGET, now: NOW });
    const counter: NegotiateResult = { turn: { action: "counter", message: "q" } };
    expect(await planner.hook(forCounterpart("a", "Ann"), async () => counter)).toBe(counter);
    const propose: NegotiateResult = { turn: { action: "propose", message: "p" } };
    expect(await planner.hook(forCounterpart("a", "Ann"), async () => propose)).toBe(propose);
    expect(await planner.queued("u1") + await planner.queued("a")).toBe(0);
  });
});
