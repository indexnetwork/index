import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const EARLY = { id: "n1", title: "Index Early Birds", key: "index-early-birds", imageUrl: null };
const state: { networks: Array<{ id: string }>; loading: boolean; signedIn: boolean; profile: boolean; finished: boolean } = { networks: [], loading: false, signedIn: true, profile: true, finished: true };
const api = { getIndexEarlyAccess: vi.fn(), requestIndexEarlyInvite: vi.fn() };
const signOut = vi.fn();

vi.mock("@/contexts/AuthContext", () => ({
  useAuthContext: () => ({ isAuthenticated: state.signedIn, signOut, user: { onboarding: { profileConfirmedAt: state.profile ? "2026-12-18" : null, completedAt: state.finished ? "2026-12-18" : null } } }),
}));
vi.mock("@/contexts/NetworksContext", () => ({
  useNetworksState: () => ({ networks: state.networks, loading: state.loading, error: null }),
}));
vi.mock("@/contexts/APIContext", () => ({ useNetworks: () => api }));
vi.mock("@/components/NetworkAvatar", () => ({ default: () => null }));
vi.mock("@/lib/api", () => ({ apiClient: { getPublic: vi.fn().mockResolvedValue({ network: { prompt: "people building the agentic web" } }) } }));
vi.mock("@/services/networks", () => ({
  networksService: {
    getPublicNetworkPulse: vi.fn().mockResolvedValue({ members: 12, intents: 30, negotiations: 400, agents: 15, lastActivityAt: null }),
    getPublicNetworkSummary: vi.fn().mockResolvedValue("founders and researchers"),
  },
}));

import NetworkGate, { useHeldAtRequest } from "./NetworkGate";

const at = (path = "/") => render(<MemoryRouter initialEntries={[path]}><NetworkGate><p>the app</p></NetworkGate></MemoryRouter>);
const ASK = "join Index Early Birds →";

describe("the gate for someone in no network", () => {
  beforeEach(() => {
    state.networks = [];
    state.loading = false;
    state.signedIn = true;
    state.profile = true;
    state.finished = true;
    localStorage.clear();
    api.getIndexEarlyAccess.mockReset().mockResolvedValue({ network: EARLY, status: "none" });
    api.requestIndexEarlyInvite.mockReset().mockResolvedValue({ network: EARLY, status: "pending" });
  });

  it("shows the request in place of the app, and the wait once it is sent", async () => {
    at();
    fireEvent.click(await screen.findByRole("button", { name: ASK }));
    expect(await screen.findByText(/evaluating whether their users/, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: ASK })).toBeNull();
    expect(screen.queryByText("the app")).toBeNull();
  }, 10_000);

  it("sends the request by itself for someone who asked on the network's page before signing up", async () => {
    localStorage.setItem("index.afterFirstRun", JSON.stringify({ path: "/index-early-birds?request=1", at: Date.now() }));
    at("/onboarding");
    expect(await screen.findByText(/evaluating whether their users/, {}, { timeout: 5000 })).toBeTruthy();
    expect(api.requestIndexEarlyInvite).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("index.afterFirstRun")).toBeNull();
  }, 10_000);

  it("shows the network itself: its description, numbers and what people there want", async () => {
    at();
    expect(await screen.findByText("people building the agentic web")).toBeTruthy();
    expect(await screen.findByText("founders and researchers")).toBeTruthy();
    expect(screen.getByText("negotiations")).toBeTruthy();
  });

  it("keeps showing the wait on a later visit", async () => {
    api.getIndexEarlyAccess.mockResolvedValue({ network: EARLY, status: "pending" });
    at("/i/new");
    expect(await screen.findByText(/evaluating whether their users/, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText("the app")).toBeNull();
  }, 10_000);

  it("shows nothing of the app while it is still finding out", () => {
    api.getIndexEarlyAccess.mockReturnValue(new Promise(() => {}));
    at();
    expect(screen.queryByText("the app")).toBeNull();
  });

  it("lets a member of any network into the app without asking", async () => {
    state.networks = [{ id: "other" }];
    at();
    expect(screen.getByText("the app")).toBeTruthy();
    expect(api.getIndexEarlyAccess).not.toHaveBeenCalled();
  });

  it("opens the app when there is no network to ask, or the status can't be read", async () => {
    api.getIndexEarlyAccess.mockResolvedValue({ network: null, status: "none" });
    const closed = at();
    expect(await screen.findByText("the app")).toBeTruthy();
    closed.unmount();
    api.getIndexEarlyAccess.mockRejectedValue(new Error("offline"));
    at();
    expect(await screen.findByText("the app")).toBeTruthy();
  });

  it("leaves a network's page and an introduction reachable", async () => {
    for (const path of ["/index-early-birds", "/o/abc", "/u/abc"]) {
      const view = at(path);
      expect(screen.getByText("the app")).toBeTruthy();
      view.unmount();
    }
  });

  it("tells those pages the viewer is held, so they drop the app's rail", async () => {
    const Rail = () => <p>{useHeldAtRequest() ? "no rail" : "rail"}</p>;
    const view = render(<MemoryRouter initialEntries={["/index-early-birds"]}><NetworkGate><Rail /></NetworkGate></MemoryRouter>);
    expect(await screen.findByText("no rail")).toBeTruthy();
    view.unmount();
    state.networks = [{ id: "other" }];
    render(<MemoryRouter initialEntries={["/index-early-birds"]}><NetworkGate><Rail /></NetworkGate></MemoryRouter>);
    expect(screen.getByText("rail")).toBeTruthy();
  });

  it("lets someone with no profile yet through to set it up first", () => {
    state.profile = false;
    at("/onboarding");
    expect(screen.getByText("the app")).toBeTruthy();
    expect(api.getIndexEarlyAccess).not.toHaveBeenCalled();
  });

  it("lets first run go on to how-it-works and the first intent, then asks", async () => {
    state.finished = false;
    for (const path of ["/onboarding", "/i/new"]) {
      const view = at(path);
      expect(screen.getByText("the app")).toBeTruthy();
      view.unmount();
    }
    // Skipped the intent and landed on home: the request page, not the app.
    at("/");
    expect(await screen.findByRole("button", { name: ASK })).toBeTruthy();
    expect(screen.queryByText("the app")).toBeNull();
  });

  it("can sign out from the gate", async () => {
    at();
    fireEvent.click(await screen.findByRole("button", { name: "sign out" }));
    expect(signOut).toHaveBeenCalled();
  });
});
