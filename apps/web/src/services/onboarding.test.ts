import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiClient: {} }));

import { firstRunFirst, needsOnboarding, reviewAfterYes, waitingIntroduction } from "./onboarding";

const introduction = { opportunityId: "o1", memberId: "m1", memberName: "Ashish Rao", introducerName: "Seren" };
// A contact who signed in from the introduction email: no confirmed profile, one introduction waiting.
const introduced = { onboarding: {}, introduction };
const fresh = { onboarding: {} };
const member = { onboarding: { profileConfirmedAt: "2026-12-01T00:00:00Z" }, introduction: null };

describe("an introduced contact signing in", () => {
  it("goes to the introduction, not to first run", () => {
    expect(needsOnboarding(introduced)).toBe(true);
    expect(waitingIntroduction(introduced)).toEqual(introduction);
    expect(firstRunFirst(introduced)).toBe(false);
  });

  it("sends anyone else who is new to first run", () => {
    expect(firstRunFirst(fresh)).toBe(true);
    expect(firstRunFirst(member)).toBe(false);
  });

  it("reviews what the member will see about them after a yes, before the chat", () => {
    expect(reviewAfterYes(introduced, { id: "m1", name: "Ashish Rao" })).toEqual({ memberId: "m1", memberName: "Ashish Rao", introducerName: "Seren" });
  });

  it("skips that review for someone already set up", () => {
    expect(reviewAfterYes(member, { id: "m1", name: "Ashish Rao" })).toBeNull();
  });
});
