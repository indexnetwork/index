import NetworkAvatar from "@/components/NetworkAvatar";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNetworksState } from "@/contexts/NetworksContext";
import { useIndexEarlyAccess } from "@/hooks/useIndexEarlyAccess";

/**
 * Home, for someone in no network: an agent only meets people through a
 * network, and Index Early is invite-only, so this is where they ask to be
 * let in and see that the ask is waiting. Members of any network never see it.
 */
export default function InviteRequestNotice() {
  const { isAuthenticated } = useAuthContext();
  const { networks, loading, error } = useNetworksState();
  const inNoNetwork = isAuthenticated && !loading && !error && networks.length === 0;
  const { access, requesting, failed, request } = useIndexEarlyAccess(inNoNetwork);

  const network = access?.network;
  if (!network || access.status === "member") return null;

  const waiting = access.status === "pending";
  return (
    <section aria-label={`request to join ${network.title}`}>
      <div className="sv-lh">{waiting ? "your request to join a network" : "join a network to get started"}</div>
      <div className="sv-invite" role="status">
        <NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={44} />
        <div className="sv-invite-body">
          <div className="sv-invite-kicker">network · invite-only</div>
          <div className="sv-invite-name">{network.title}</div>
          {waiting ? (
            <>
              <p className="sv-p">you asked to join this network. its owners read each request, and we&apos;ll email you when you&apos;re in. until then your agent has nobody to look among.</p>
              <span className="sv-status waiting">request sent · waiting for its owners</span>
            </>
          ) : (
            <>
              <p className="sv-p">your agent finds people among a network&apos;s members, and you&apos;re not in one yet. this one is invite-only: send a request, its owners review it, and we email you when you&apos;re in.</p>
              <div className="sv-actions">
                <button type="button" className="sv-btn go" aria-busy={requesting} disabled={requesting} onClick={() => void request()}>
                  {requesting ? "sending…" : `request to join ${network.title}`}
                </button>
                {failed && <span>couldn&apos;t send it right now. try again in a moment.</span>}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
