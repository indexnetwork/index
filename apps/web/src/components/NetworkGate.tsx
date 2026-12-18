import type { ReactNode } from "react";
import { useLocation } from "react-router";

import NetworkAvatar from "@/components/NetworkAvatar";
import { NetworkJoinPage } from "@/components/NetworkInviteBoard";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNetworksState } from "@/contexts/NetworksContext";
import { useIndexEarlyAccess } from "@/hooks/useIndexEarlyAccess";
import { isHandlePath } from "@/lib/handle-route";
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
      kicker="index is invite-only"
      title={network.title}
      avatar={<NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={56} />}
      lede={waiting
        ? "you asked to join this network. its owners read each request, and we'll email you when you're in."
        : "your profile is ready. one step left: join a network, which is where your agent finds people for you. this one is invite-only, so its owners review each request and we email you when you're in."}
    >
      <div className="invite-actions">
        <div className="invite-way">
          {waiting ? (
            <p className="site-p" role="status"><b>request sent.</b> waiting for its owners. nothing else to do until then.</p>
          ) : (
            <>
              <button aria-busy={requesting} type="button" className="site-btn site-btn--block" disabled={requesting} onClick={() => void request()}>
                {requesting ? "sending…" : `request to join ${network.title} →`}
              </button>
              <p className="invite-hint" role="status">
                {failed ? "couldn't send your request right now. try again in a moment." : "already have an invitation link to a network? open that link instead and you're in right away."}
              </p>
            </>
          )}
        </div>
      </div>
    </NetworkJoinPage>
    </>
  );
}
