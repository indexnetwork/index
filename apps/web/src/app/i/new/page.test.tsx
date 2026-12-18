import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.fn();
const refetchUser = vi.fn().mockResolvedValue(undefined);
const refetchIntents = vi.fn();
const prepare = vi.fn();
const create = vi.fn();
const suggestions = vi.fn();
const complete = vi.fn().mockResolvedValue({ completedAt: "2026-12-02T00:00:00.000Z" });

vi.mock("react-router", async (original) => ({ ...(await original<typeof import("react-router")>()), useNavigate: () => navigate }));
vi.mock("@/contexts/AuthContext", () => ({
  useAuthContext: () => ({
    isAuthenticated: true,
    user: { onboarding: { profileConfirmedAt: "2026-12-01T00:00:00.000Z", completedAt: null } },
    refetchUser,
    signOut: vi.fn(),
  }),
}));
vi.mock("@/contexts/IntentsDataContext", () => ({ useRefetchIntents: () => refetchIntents }));
vi.mock("@/hooks/useCompact", () => ({ useCompact: () => false }));
vi.mock("@/hooks/useVisualViewport", () => ({ useVisualViewport: () => {} }));
vi.mock("@/components/intents-home/useIndexingToast", () => ({ useIndexingToast: () => vi.fn() }));
vi.mock("@/services/intent-prepare", () => ({
  createFailureReason: () => "try again.",
  intentService: {
    prepare: (...args: unknown[]) => prepare(...args),
    create: (...args: unknown[]) => create(...args),
    suggestions: () => suggestions(),
  },
}));
vi.mock("@/services/onboarding", async (original) => ({
  ...(await original<typeof import("@/services/onboarding")>()),
  onboardingService: { complete: (...args: unknown[]) => complete(...args) },
}));

import NewIntentPage from "./page";
import { readAfterFirstRun, rememberAfterFirstRun } from "@/lib/after-first-run";

const PICKS = [
  { kind: "looking_for", text: "looking for founders building agent infrastructure" },
  { kind: "looking_for", text: "want to meet investors who back developer tools" },
  { kind: "offering", text: "happy to give early founders product feedback" },
];

const renderPage = () => render(<MemoryRouter><NewIntentPage /></MemoryRouter>);

describe("first-run new intent: the picks", () => {
  beforeEach(() => {
    [navigate, refetchIntents, prepare, create, suggestions, complete].forEach((fn) => fn.mockClear());
    suggestions.mockResolvedValue({ suggestions: PICKS, examples: [] });
    prepare.mockImplementation(async (payload: string) => ({ status: "ready", payload, preparationReceipt: `receipt:${payload}` }));
    create.mockImplementation(async (description: string) => ({ intentId: `id:${description}` }));
  });

  it("starts with every pick ticked and saves the ones left ticked, then goes home", async () => {
    rememberAfterFirstRun("/usv");
    renderPage();
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, true]);
    fireEvent.click(screen.getByRole("checkbox", { name: PICKS[1].text }));
    fireEvent.click(screen.getByRole("button", { name: "create these 2" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/", { state: { looking: [
      { id: `id:${PICKS[0].text}`, text: PICKS[0].text },
      { id: `id:${PICKS[2].text}`, text: PICKS[2].text },
    ] } }));
    // Broad drafts go in as an admitted second pass.
    expect(prepare.mock.calls).toEqual([[PICKS[0].text, [], 2], [PICKS[2].text, [], 2]]);
    expect(create.mock.calls).toEqual([
      [PICKS[0].text, `receipt:${PICKS[0].text}`],
      [PICKS[2].text, `receipt:${PICKS[2].text}`],
    ]);
    expect(complete).toHaveBeenCalledWith(`id:${PICKS[0].text}`);
    expect(readAfterFirstRun()).toBeNull();
  });

  it("goes home with nothing to announce when put off", async () => {
    rememberAfterFirstRun("/usv");
    renderPage();
    await screen.findByRole("checkbox", { name: PICKS[0].text });
    fireEvent.click(screen.getByRole("button", { name: "i'll do it later" }));
    expect(navigate).toHaveBeenCalledWith("/", undefined);
    expect(create).not.toHaveBeenCalled();
    expect(readAfterFirstRun()).toBeNull();
  });

  it("creates the picks and the one written in alongside them", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("checkbox", { name: PICKS[1].text }));
    fireEvent.click(screen.getByRole("checkbox", { name: PICKS[2].text }));
    fireEvent.change(screen.getByRole("textbox", { name: "Your own intent" }), { target: { value: "a designer for my app" } });
    fireEvent.click(screen.getByRole("button", { name: "create these 2" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/", { state: { looking: [
      { id: `id:${PICKS[0].text}`, text: PICKS[0].text },
      { id: "id:a designer for my app", text: "a designer for my app" },
    ] } }));
    // The written one is checked as a first pass, like any typed intent.
    expect(prepare).toHaveBeenCalledWith("a designer for my app", [], 1);
  });

  it("takes only a written one when every pick is unticked", async () => {
    renderPage();
    for (const pick of PICKS) fireEvent.click(await screen.findByRole("checkbox", { name: pick.text }));
    expect(screen.getByRole("button", { name: "create this" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Your own intent" }), { target: { value: "a designer for my app" } });
    fireEvent.click(screen.getByRole("button", { name: "create this" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/", { state: { looking: [{ id: "id:a designer for my app", text: "a designer for my app" }] } }));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps the picks when the written one needs sharpening, and that step can be put off", async () => {
    prepare.mockImplementation(async (payload: string, _answers: unknown, turn: number) => turn === 2
      ? { status: "ready", payload, preparationReceipt: `receipt:${payload}` }
      : { status: "needs_revision", payload, feedback: "say a bit more.", recovery: [] });
    renderPage();
    await screen.findByRole("checkbox", { name: PICKS[0].text });
    fireEvent.change(screen.getByRole("textbox", { name: "Your own intent" }), { target: { value: "people" } });
    fireEvent.click(screen.getByRole("button", { name: "create these 4" }));

    await screen.findByText("say a bit more.");
    expect(create).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "i'll do it later" }));
    expect(navigate).toHaveBeenCalledWith("/", { state: { looking: PICKS.map((pick) => ({ id: `id:${pick.text}`, text: pick.text })) } });
  });

  it("retries the picks along with the written one when the agent could not be reached", async () => {
    prepare.mockRejectedValue(new Error("down"));
    renderPage();
    await screen.findByRole("checkbox", { name: PICKS[0].text });
    fireEvent.change(screen.getByRole("textbox", { name: "Your own intent" }), { target: { value: "a designer for my app" } });
    fireEvent.click(screen.getByRole("button", { name: "create these 4" }));
    await screen.findByText(/couldn't reach your agent\. 3 of the picks didn't save either\./);
    expect(create).not.toHaveBeenCalled();

    prepare.mockImplementation(async (payload: string) => ({ status: "ready", payload, preparationReceipt: `receipt:${payload}` }));
    fireEvent.click(screen.getByRole("button", { name: "try again" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/", { state: { looking: [
      ...PICKS.map((pick) => ({ id: `id:${pick.text}`, text: pick.text })),
      { id: "id:a designer for my app", text: "a designer for my app" },
    ] } }));
  });

  it("keeps the picks that saved and says so when one does not", async () => {
    create.mockImplementation(async (description: string) => {
      if (description === PICKS[1].text) throw new Error("nope");
      return { intentId: `id:${description}` };
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "create these 3" }));

    await screen.findByText(/couldn't save one of those/);
    expect(screen.getByRole("button", { name: "that's all for now" })).toBeTruthy();
    expect(complete).toHaveBeenCalledWith(`id:${PICKS[0].text}`);
  });
});
