import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const EARLY = { id: "n1", title: "Index Early Birds", key: "index-early-birds", imageUrl: null };
const state: { networks: Array<{ id: string }>; loading: boolean } = { networks: [], loading: false };
const api = {
  getIndexEarlyAccess: vi.fn(),
  requestIndexEarlyInvite: vi.fn(),
};

vi.mock("@/contexts/AuthContext", () => ({ useAuthContext: () => ({ isAuthenticated: true }) }));
vi.mock("@/contexts/NetworksContext", () => ({
  useNetworksState: () => ({ networks: state.networks, loading: state.loading, error: null }),
}));
vi.mock("@/contexts/APIContext", () => ({ useNetworks: () => api }));
vi.mock("@/components/NetworkAvatar", () => ({ default: () => null }));

import InviteRequestNotice from "./InviteRequestNotice";

describe("the invite request on Home", () => {
  beforeEach(() => {
    state.networks = [];
    state.loading = false;
    api.getIndexEarlyAccess.mockReset().mockResolvedValue({ network: EARLY, status: "none" });
    api.requestIndexEarlyInvite.mockReset().mockResolvedValue({ network: EARLY, status: "pending" });
  });

  it("offers an invite request to someone in no network, and shows it waiting once sent", async () => {
    render(<InviteRequestNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "request to join Index Early Birds" }));
    expect(await screen.findByText("request sent · waiting for its owners")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "request to join Index Early Birds" })).toBeNull();
    expect(api.requestIndexEarlyInvite).toHaveBeenCalledTimes(1);
  });

  it("shows a request already waiting, without asking again", async () => {
    api.getIndexEarlyAccess.mockResolvedValue({ network: EARLY, status: "pending" });
    render(<InviteRequestNotice />);
    expect(await screen.findByText("request sent · waiting for its owners")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the button and says so when the request fails", async () => {
    api.requestIndexEarlyInvite.mockRejectedValue(new Error("offline"));
    render(<InviteRequestNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "request to join Index Early Birds" }));
    expect(await screen.findByText(/couldn't send it right now/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "request to join Index Early Birds" })).toBeTruthy();
  });

  it("says nothing to someone already in a network", async () => {
    state.networks = [{ id: "other" }];
    const { container } = render(<InviteRequestNotice />);
    await waitFor(() => expect(container.innerHTML).toBe(""));
    expect(api.getIndexEarlyAccess).not.toHaveBeenCalled();
  });

  it("says nothing when there is no invite to ask for", async () => {
    api.getIndexEarlyAccess.mockResolvedValue({ network: null, status: "none" });
    const { container } = render(<InviteRequestNotice />);
    await waitFor(() => expect(api.getIndexEarlyAccess).toHaveBeenCalledTimes(1));
    expect(container.innerHTML).toBe("");
  });
});
