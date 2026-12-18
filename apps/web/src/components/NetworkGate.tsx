import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router";

import NetworkAvatar from "@/components/NetworkAvatar";
import { NetworkJoinPage, networkLede, useLivePulse } from "@/components/NetworkInviteBoard";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNetworksState } from "@/contexts/NetworksContext";
import { useIndexEarlyAccess } from "@/hooks/useIndexEarlyAccess";
import { isHandlePath } from "@/lib/handle-route";
import { apiClient } from "@/lib/api";
import { networksService as publicNetworks } from "@/services/networks";
import { needsOnboarding } from "@/services/onboarding";

/**
 * Index is used from inside a network: an agent only meets a network's
 * members. So someone signed in who is in no network sets up their profile
 * (the first half of first run, which is also what an owner reads when
 * deciding), then gets this page in place of the app: they ask to join Index
 * Early and wait for its owners. How-it-works and the first intent come once
 * they are in. An invitation link (`/l/:code`) and a network's own
 * page are how anyone else gets in, and both stay reachable.
 *
 * Only holds while Index Early takes requests. Otherwise the app opens as before.
 */
export default function NetworkGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { isAuthenticated, user, signOut } = useAuthContext();
  const { networks, loading, error } = useNetworksState();
  // A network's or person's own page is public, and is where an open network is
  // joined. An introduction or a profile opened from an email is someone
  // answering a person who asked to meet them, in a network or not.
  // No profile yet: first run takes them to it, and this page follows it.
  const exempt = isHandlePath(pathname) || pathname.startsWith("/o/") || pathname.startsWith("/u/") || needsOnboarding(user);
  const inNoNetwork = isAuthenticated && !exempt && !loading && !error && networks.length === 0;
  const { access, loaded, requesting, failed, request } = useIndexEarlyAccess(inNoNetwork);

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

  if (!isAuthenticated || exempt) return children;
  // Until we know they are in a network, show neither the app nor the gate.
  if (loading || (inNoNetwork && !loaded)) return null;
  const network = access?.network;
  if (!inNoNetwork || !network || access.status === "member") return children;

  const waiting = access.status === "pending";
  return (
    <>
    {/* The same way out as first run, in the same corner. */}
    <button type="button" className="wb-onboarding-out" onClick={() => void signOut()}>sign out</button>
    <NetworkJoinPage
      framed
      before={waiting ? (
        <div className="invite-before">
          <p className="invite-step"><b>request sent</b> · waiting for approval</p>
          <h1 className="invite-ask">your request is with the owners</h1>
          <p className="invite-why">you asked to join {network.title}. we&apos;ll email you as soon as you&apos;re in. there&apos;s nothing else to do until then.</p>
        </div>
      ) : (
        <div className="invite-before">
          <p className="invite-step"><b>✓ profile ready</b> · last step</p>
          <h1 className="invite-ask">request to join a network</h1>
          <p className="invite-why">index works inside networks: your agent meets the members of the networks you&apos;re in. you&apos;re not in one yet, so ask to join this one.</p>
        </div>
      )}
      kicker="invite-only network"
      title={network.title}
      avatar={<NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={48} />}
      lede={networkLede(prompt)}
      pulse={pulse}
    >
      <div className="invite-actions">
        {!waiting && (
          <div className="invite-way">
            <button aria-busy={requesting} type="button" className="site-btn site-btn--block" disabled={requesting} onClick={() => void request()}>
              {requesting ? "sending…" : `request to join ${network.title} →`}
            </button>
            {failed && <p className="invite-hint" role="status">couldn&apos;t send your request right now. try again in a moment.</p>}
          </div>
        )}
        <div>
          <p className="invite-next-label">{waiting ? "what happens now" : "what happens next"}</p>
          <ol className="invite-next">
            <li>{waiting ? "the owners are reviewing your request." : "its owners review your request."}</li>
            <li>we email you when you&apos;re in.</li>
            <li>you tell your agent who you want to meet, and it starts looking.</li>
          </ol>
        </div>
        <p className="invite-hint">have an invitation link to a network? open that link instead and you&apos;re in right away.</p>
      </div>
    </NetworkJoinPage>
    </>
  );
}
