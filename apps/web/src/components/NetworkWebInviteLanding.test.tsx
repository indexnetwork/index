import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth: { isAuthenticated: boolean; isReady: boolean; user: unknown; refetchUser: ReturnType<typeof vi.fn> } = {
  isAuthenticated: false,
  isReady: true,
  user: null,
  refetchUser: vi.fn().mockResolvedValue(undefined),
};
const acceptInvitation = vi.fn();
const refreshNetworks = vi.fn();
const addNetwork = vi.fn();

vi.mock("@/contexts/AuthContext", () => ({ useAuthContext: () => auth }));
vi.mock("@/contexts/NetworksContext", () => ({ useNetworksState: () => ({ refreshNetworks, addNetwork }) }));
vi.mock("@/services/networks", () => ({
  networksService: {
    getNetworkByShareCode: () => Promise.resolve({
      id: "n1",
      title: "Index Early Birds",
      _count: { members: 122 },
    }),
    getNetworkSharePulse: () => Promise.resolve({
      intents: 40,
      agents: 102,
      lastActivityAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    }),
    getNetworkShareSummary: () => Promise.resolve("A few people want cofounders, others want coffee."),
  },
  useNetworkService: () => ({ acceptInvitation }),
}));

import NetworkWebInviteLanding from "./NetworkWebInviteLanding";

function renderLanding() {
  const tree = (
    <MemoryRouter initialEntries={["/l/abc"]}>
      <Routes>
        <Route path="/l/:code" element={<NetworkWebInviteLanding />} />
        <Route path="/onboarding" element={<p>onboarding page</p>} />
        <Route path="/networks/:id" element={<p>network page</p>} />
        <Route path="/login" element={<p>login page</p>} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(tree);
  return { ...view, rerenderLanding: () => view.rerender(tree) };
}

describe("NetworkWebInviteLanding", () => {
  beforeEach(() => {
    auth.isAuthenticated = false;
    auth.user = null;
    auth.refetchUser.mockClear();
    acceptInvitation.mockReset();
    refreshNetworks.mockReset().mockResolvedValue(undefined);
    addNetwork.mockClear();
    acceptInvitation.mockResolvedValue({ status: "joined", network: { id: "n1" } });
  });

  it("sends a signed-out visitor to sign in, which comes back to the invite", async () => {
    renderLanding();
    const join = await screen.findByRole("link", { name: /join network/i });
    expect(join.getAttribute("href")).toBe(`/login?next=${encodeURIComponent("/l/abc")}`);
    expect(acceptInvitation).not.toHaveBeenCalled();
  });

  it("shows the network's numbers and the summary of what members are after", async () => {
    renderLanding();
    expect(await screen.findByText("A few people want cofounders, others want coffee.")).toBeTruthy();
    expect(screen.queryByText("✓ intro agreed")).toBeNull();
    expect(screen.queryByText("Polite Teapot")).toBeNull();
    expect(screen.queryByText(/last change/)).toBeNull();
    expect(screen.getByText("agents").nextSibling?.textContent).toBe("102");
    expect(screen.queryByText("members")).toBeNull();
    expect(screen.getByText("open intents").nextSibling?.textContent).toBe("40");
    expect(screen.queryByText("matches")).toBeNull();
    expect(screen.queryByText("intros agreed")).toBeNull();
  });

  it("matches the network join action while retaining the invitation heading", async () => {
    renderLanding();
    expect(await screen.findByText("you're invited to")).toBeTruthy();
    expect(screen.getByText("your agent starts looking among its members right away.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /copy a prompt/i })).toBeNull();
    expect(screen.queryByText(/no setup\. index runs an agent/)).toBeNull();
  });

  it("joins a new account and sends it to onboarding", async () => {
    auth.isAuthenticated = true;
    auth.user = { id: "u1", onboarding: {} };
    renderLanding();
    expect(await screen.findByText("onboarding page")).toBeTruthy();
    expect(acceptInvitation).toHaveBeenCalledWith("abc");
    expect(auth.refetchUser).toHaveBeenCalled();
    expect(refreshNetworks).toHaveBeenCalled();
  });

  it("joins an existing account and opens the network", async () => {
    auth.isAuthenticated = true;
    auth.user = { id: "u1", onboarding: { profileConfirmedAt: "2026-10-01T00:00:00Z" } };
    renderLanding();
    expect(await screen.findByText("network page")).toBeTruthy();
    expect(acceptInvitation).toHaveBeenCalledWith("abc");
    expect(auth.refetchUser).toHaveBeenCalled();
  });

  it.each(["joined", "already_member"])("waits for membership refresh before leaving a %s invitation", async (status) => {
    auth.isAuthenticated = true;
    auth.user = { id: "u1", onboarding: { profileConfirmedAt: "2026-10-01T00:00:00Z" } };
    acceptInvitation.mockResolvedValue({ status, network: { id: "n1" } });
    let finishRefresh!: () => void;
    refreshNetworks.mockReturnValue(new Promise<void>((resolve) => { finishRefresh = resolve; }));
    renderLanding();
    await waitFor(() => expect(refreshNetworks).toHaveBeenCalled());
    expect(screen.queryByText("network page")).toBeNull();
    await act(async () => finishRefresh());
    expect(await screen.findByText("network page")).toBeTruthy();
    expect(addNetwork).toHaveBeenCalledWith({ id: "n1" });
  });

  it("does not treat a pending invitation as membership", async () => {
    auth.isAuthenticated = true;
    auth.user = { id: "u1", onboarding: {} };
    acceptInvitation.mockResolvedValue({ status: "pending", network: { id: "n1" } });
    renderLanding();
    expect(await screen.findByText(/you asked to join/)).toBeTruthy();
    expect(refreshNetworks).not.toHaveBeenCalled();
    expect(addNetwork).not.toHaveBeenCalled();
    expect(screen.queryByText("onboarding page")).toBeNull();
  });
});
