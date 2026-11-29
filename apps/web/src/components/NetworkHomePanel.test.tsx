import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import NetworkHomePanel from "./NetworkHomePanel";

const mocks = vi.hoisted(() => ({ getRadarView: vi.fn(), act: vi.fn(), negotiations: [] as unknown[] }));
const service = { getRadarView: mocks.getRadarView };
const networks = { getNetworkOverview: async () => ({ intents: [] }) };
vi.mock("@/contexts/APIContext", () => ({ useOpportunities: () => service, useNetworks: () => networks }));
vi.mock("@/hooks/useOpportunityActions", () => ({ useOpportunityActions: () => ({ opportunityStatusMap: {}, opportunityActionLoading: {}, handleOpportunityAction: mocks.act }) }));
vi.mock("@/contexts/AuthContext", () => ({ useAuthContext: () => ({ user: { name: "Test" } }) }));
vi.mock("@/components/intents-home/usePersonalQuestions", () => ({ usePersonalQuestions: () => ({ questions: [], all: [], loaded: true, answer: vi.fn() }) }));
vi.mock("@/components/UserAvatar", () => ({ default: () => null }));
vi.mock("@/contexts/ConversationContext", () => ({ useOptionalConversation: () => ({ negotiations: mocks.negotiations }) }));

const card = (id: string, status = "pending", extra = {}) => ({ opportunityId: id, status, peer: { userId: id, name: id }, mainText: `about ${id}`, ...extra });
const mount = () => render(<MemoryRouter><NetworkHomePanel network={{ id: "foresight", title: "Foresight" }} /></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); mocks.act.mockResolvedValue(true); mocks.negotiations = []; });

describe("network member home", () => {
  it("requests only the current network and groups opportunities by the viewer's state", async () => {
    mocks.getRadarView.mockResolvedValue({ items: [card("Alice"), card("Bob", "negotiating"), card("Carol", "pending", { viewerCommitted: true })] });
    mount();
    await screen.findByText("Alice");
    expect(mocks.getRadarView).toHaveBeenCalledWith(expect.objectContaining({ networkId: "foresight", statuses: ["pending", "negotiating", "accepted"] }));
    expect(screen.getByText("agents agreed. your call · 1")).toHaveClass("sv-lh");
    expect(screen.getByText("Alice").closest(".sv-card")).toBeInTheDocument();
    expect(screen.queryByText("Carol")).not.toBeInTheDocument();
    expect(screen.getByText("live · your agent is in 1 conversation")).toBeInTheDocument();
    expect(screen.getByText("your agent is talking with 1 person")).toBeInTheDocument();
    expect(screen.queryByText("1 talking")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "see all ›" }));
    expect(screen.getByText("found outside your intents")).toBeInTheDocument();
    expect(screen.getByText("1 talking")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bob" })).toHaveClass("sv-stack-b");
    fireEvent.click(screen.getByRole("button", { name: "see everyone ›" }));
    expect(screen.getByText("Bob").closest(".sv-face")).toBeInTheDocument();
  });

  it("puts the agents' newest move on the live wire, one whole sentence", async () => {
    mocks.negotiations = [{
      id: "n1", opportunityId: "Bob", intentId: null, counterparty: { userId: "Bob", name: "Bob Smith" },
      lastTurn: { seatUserId: "Bob", action: "propose", message: "Thanks for the note. Bob is in SF on Dec 9. Coffee?", createdAt: new Date().toISOString() },
    }];
    mocks.getRadarView.mockResolvedValue({ items: [card("Bob", "negotiating")] });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "see all ›" }));
    expect(await screen.findByText(/Bob is in SF on Dec 9\.$/)).toHaveTextContent("Bob's agent wrote: Bob is in SF on Dec 9.");
    expect(screen.getByText("now")).toHaveClass("sv-ev-t");
  });

  it("uses the shared decision flow and preserves the unverified-person flag", async () => {
    mocks.getRadarView.mockResolvedValue({ items: [card("Alice", "pending", { peer: { userId: "Alice", name: "Alice", emailVerified: false } })] });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "accept" }));
    expect(mocks.act).toHaveBeenCalledWith("Alice", "accepted", "Alice", { notOnIndex: true, scope: undefined });
    fireEvent.click(screen.getByRole("button", { name: "pass" }));
    expect(mocks.act).toHaveBeenCalledWith("Alice", "rejected", "Alice", { notOnIndex: true, scope: undefined });
  });

  it("recovers from a failed request", async () => {
    mocks.getRadarView.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ items: [] });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "try again" }));
    await screen.findByText("nobody yet. your agents are still looking.");
    expect(mocks.getRadarView).toHaveBeenCalledTimes(2);
  });

  it("discards late results after moving to another network", async () => {
    let finish!: (value: unknown) => void;
    mocks.getRadarView.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce({ items: [card("Bob")] });
    const view = mount();
    view.rerender(<MemoryRouter><NetworkHomePanel key="other" network={{ id: "other", title: "Other" }} /></MemoryRouter>);
    await screen.findByText("Bob");
    finish({ items: [card("Alice")] });
    await waitFor(() => expect(screen.queryByText("Alice")).not.toBeInTheDocument());
    expect(mocks.getRadarView).toHaveBeenLastCalledWith(expect.objectContaining({ networkId: "other" }));
  });
});
