import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";

import NetworkAvatar from "@/components/NetworkAvatar";
import { NetworkJoinPage, RequestToJoin, networkLede, useLivePulse } from "@/components/NetworkInviteBoard";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNetworksState } from "@/contexts/NetworksContext";
import { useIndexEarlyAccess } from "@/hooks/useIndexEarlyAccess";
import { clearAfterFirstRun, readAfterFirstRun } from "@/lib/after-first-run";
import { isHandlePath } from "@/lib/handle-route";
import { apiClient } from "@/lib/api";
import { networksService as publicNetworks } from "@/services/networks";
import { awaitsFirstIntent, needsOnboarding } from "@/services/onboarding";

/** Whether the viewer is held at the request page: signed in, in no network, and Index Early takes requests. */
const HeldContext = createContext(false);

/**
 * True for someone the request page holds, also on the pages it leaves
 * reachable (a network's or person's page, an introduction). Those pages drop
 * the app's rail for them: nothing in it opens until they are in a network.
 * Also true while that is still being found out, so the rail does not flash.
 */
export function useHeldAtRequest(): boolean {
  return useContext(HeldContext);
}

/**
 * Index is used from inside a network: an agent only meets a network's
 * members. So someone signed in who is in no network goes through first run
 * as anyone does (their profile, which is also what an owner reads when
 * deciding, how it works, and their first intent), then gets this page in
 * place of the app: Index Early's own page, where they ask to join and wait
 * to be let in. Their intents join the network with them. An invitation link
 * (`/l/:code`) and a network's own page are how anyone else gets in, and both
 * stay reachable.
 *
 * Someone who already asked to join a network (by its invitation link, where an
 * admin lets people in) gets that network's page instead, waiting on it.
 *
 * Only holds while there is a network to wait on or ask. Otherwise the app opens as before.
 */
export default function NetworkGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { isAuthenticated, user, signOut } = useAuthContext();
  const { networks, loading, error } = useNetworksState();
  // A network's or person's own page is public, and is where an open network is
  // joined. An introduction or a profile opened from an email is someone
  // answering a person who asked to meet them, in a network or not.
  // First run comes before this page: the profile, then how it works and the
  // first intent, which they may skip. Past those two addresses it is this page.
  const inFirstRun = needsOnboarding(user) || (awaitsFirstIntent(user) && (pathname === "/onboarding" || pathname === "/i/new"));
  const exempt = isHandlePath(pathname) || pathname.startsWith("/o/") || pathname.startsWith("/u/") || inFirstRun;
  const noNetwork = isAuthenticated && !loading && !error && networks.length === 0;
  // Read on the reachable pages too: they need to know whether to show the app's rail.
  const { access, loaded, requesting, failed, request } = useIndexEarlyAccess(noNetwork && !needsOnboarding(user));
  const held = noNetwork && !needsOnboarding(user) && (!loaded || (!!access?.network && access.status !== "member"));
  const inNoNetwork = noNetwork && !exempt;

  // The network as its own page shows it: its description, live numbers, and what people there want.
  const gatedId = inNoNetwork && access?.network && access.status !== "member" ? access.network.id : null;
  const pulse = useLivePulse(
    gatedId,
    () => publicNetworks.getPublicNetworkPulse(gatedId!),
    () => publicNetworks.getPublicNetworkSummary(gatedId!),
  );
  const [prompt, setPrompt] = useState<string | null>(null);
  useEffect(() => {
    if (!gatedId) return;
    let active = true;
    apiClient
      .getPublic<{ network: { prompt?: string | null } }>(`/networks/public/${gatedId}`)
      .then((res) => { if (active) setPrompt(res.network.prompt ?? null); })
      .catch(() => { /* the page stands without the description */ });
    return () => { active = false; };
  }, [gatedId]);

  // They asked on the network's own page, signed in, and first run took over
  // before the ask went out. Send it now, so they never ask twice.
  const carried = useRef(false);
  const key = access?.network?.key;
  const standing = access?.status;
  useEffect(() => {
    if (carried.current || !gatedId || !key || standing !== "none") return;
    const saved = readAfterFirstRun();
    if (!saved) return;
    const target = new URL(saved, window.location.origin);
    if (target.pathname !== `/${key}` || target.searchParams.get("request") !== "1") return;
    carried.current = true;
    clearAfterFirstRun();
    void request();
  }, [gatedId, key, standing, request]);

  const app = <HeldContext.Provider value={held}>{children}</HeldContext.Provider>;
  if (!isAuthenticated || exempt) return app;
  // Until we know they are in a network, show neither the app nor the gate.
  if (loading || (inNoNetwork && !loaded)) return null;
  const network = access?.network;
  if (!inNoNetwork || !network || access.status === "member") return app;

  return (
    <>
      {/* The same way out as first run, in the same corner. */}
      <button type="button" className="wb-onboarding-out" onClick={() => void signOut()}>sign out</button>
      <NetworkJoinPage
        kicker="a network on index"
        title={network.title}
        avatar={<NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={56} />}
        lede={networkLede(prompt)}
        pulse={pulse}
      >
        <div className="invite-actions">
          <RequestToJoin networkId={network.id} title={network.title} sent={access.status === "pending" || access.status === "waitlisted"} requesting={requesting} failed={failed} onRequest={() => void request()} />
        </div>
      </NetworkJoinPage>
    </>
  );
}
