import { describe, expect, test } from "bun:test";
import type { AgentBudget } from "@indexnetwork/client";

import { CEILING, FLOOR, STRETCH_BAR, pace, verdictFor } from "./pace.ts";

/** 1 December, a 31-day month: $50 over 31 days is 161¢ a day, 3.2 accepts. */
const NOW = new Date("2026-12-01T09:00:00Z");

function budget(overrides: Partial<AgentBudget> = {}): AgentBudget {
  return {
    enabled: true,
    agentId: "a1",
    monthlyCents: 5000,
    acceptCents: 50,
    dailyAccepts: 3,
    periodStart: "2026-12-01T00:00:00.000Z",
    periodEnd: "2027-01-01T00:00:00.000Z",
    spentCents: 0,
    spentTodayCents: 0,
    acceptsToday: 0,
    activeIntents: 1,
    intents: [],
    ...overrides,
  };
}

const today = (accepts: number, extra: Partial<AgentBudget> = {}) =>
  budget({ acceptsToday: accepts, spentTodayCents: accepts * 50, spentCents: accepts * 50, ...extra });

describe("pace", () => {
  test("charges nothing when the budget is off", () => {
    expect(pace(budget({ enabled: false }), "i", NOW)).toEqual({ kind: "free" });
  });

  test("the first accept of the day clears at the floor", () => {
    const result = pace(budget(), "i", NOW);
    expect(result.kind).toBe("judge");
    if (result.kind === "judge") expect(result.bar).toBeCloseTo(FLOOR);
  });

  test("the bar climbs as the day's share fills", () => {
    const bars = [0, 1, 2].map((n) => pace(today(n), "i", NOW)).map((p) => (p.kind === "judge" ? p.bar : NaN));
    expect(bars[0]!).toBeLessThan(bars[1]!);
    expect(bars[1]!).toBeLessThan(bars[2]!);
    expect(bars[2]!).toBeLessThan(STRETCH_BAR);
  });

  test("a fourth accept takes an exceptional opportunity, a fifth waits for tomorrow", () => {
    const fourth = pace(today(3), "i", NOW);
    expect(fourth).toMatchObject({ kind: "judge", stretch: true, bar: STRETCH_BAR });
    expect(pace(today(4), "i", NOW).kind).toBe("defer");
  });

  test("unspent days roll forward", () => {
    // 20 December with nothing spent: $50 over 12 days is 8.3 accepts a day, capped by the stretch at 4.
    const late = new Date("2026-12-20T09:00:00Z");
    const fourth = pace(today(3, { spentCents: 150 }), "i", late);
    expect(fourth).toMatchObject({ kind: "judge", stretch: false });
    expect(pace(today(4, { spentCents: 200 }), "i", late).kind).toBe("judge");
  });

  test("an overspent month slows the days after it", () => {
    // 4,800¢ gone by the 10th: 200¢ over 22 days is 9¢ a day, under one accept.
    const result = pace(budget({ spentCents: 4800 }), "i", new Date("2026-12-10T09:00:00Z"));
    expect(result).toMatchObject({ kind: "judge", stretch: true });
    expect(pace(today(1, { spentCents: 4850 }), "i", new Date("2026-12-10T09:00:00Z")).kind).toBe("defer");
  });

  test("a spent month defers until it renews", () => {
    const result = pace(budget({ spentCents: 4980 }), "i", NOW);
    expect(result).toMatchObject({ kind: "defer" });
    if (result.kind === "defer") expect(result.reason).toContain("2027-01-01");
  });

  test("an intent whose accepts the humans took gets a lower bar, one they rejected a higher one", () => {
    const record = (humanAccepted: number, humanRejected: number) =>
      budget({ intents: [{ intentId: "i", acceptsToday: 0, accepts: humanAccepted + humanRejected, humanAccepted, humanRejected }] });
    const neutral = pace(today(1), "i", NOW);
    const good = pace({ ...record(8, 0), acceptsToday: 1, spentTodayCents: 50, spentCents: 50 }, "i", NOW);
    const bad = pace({ ...record(0, 8), acceptsToday: 1, spentTodayCents: 50, spentCents: 50 }, "i", NOW);
    if (neutral.kind !== "judge" || good.kind !== "judge" || bad.kind !== "judge") throw new Error("expected judge");
    expect(good.bar).toBeLessThan(neutral.bar);
    expect(bad.bar).toBeGreaterThan(neutral.bar);
  });

  test("an intent that took its share of today yields to the others", () => {
    const shared = (acceptsToday: number) => pace(today(2, {
      activeIntents: 3,
      intents: [{ intentId: "i", acceptsToday, accepts: acceptsToday, humanAccepted: 0, humanRejected: 0 }],
    }), "i", NOW);
    const fresh = shared(0);
    const full = shared(2);
    if (fresh.kind !== "judge" || full.kind !== "judge") throw new Error("expected judge");
    expect(full.bar).toBeGreaterThan(fresh.bar);
    expect(full.bar).toBeLessThanOrEqual(CEILING);
  });
});

describe("verdictFor", () => {
  test("spends at the bar, passes under the floor, defers between", () => {
    expect(verdictFor(0.7, 0.6, "r").kind).toBe("spend");
    expect(verdictFor(0.2, 0.6, "r").kind).toBe("pass");
    expect(verdictFor(0.5, 0.6, "r").kind).toBe("defer");
  });
});

describe("own inbox", () => {
  test("an owner more than three days behind is shown nothing new", () => {
    expect(pace(budget({ waiting: 6, reviewsPerDay: 2 }), "i", NOW).kind).toBe("judge");
    expect(pace(budget({ waiting: 7, reviewsPerDay: 2 }), "i", NOW).kind).toBe("defer");
    const full = pace(budget({ waiting: 10, reviewsPerDay: 3 }), "i", NOW);
    expect(full).toMatchObject({ kind: "defer", reason: expect.stringContaining("waiting on the owner") });
  });

  test("reads as one decision a day when the owner has no history", () => {
    expect(pace(budget({ waiting: 4 }), "i", NOW).kind).toBe("defer");
    expect(pace(budget({ waiting: 3 }), "i", NOW).kind).toBe("judge");
  });
});
