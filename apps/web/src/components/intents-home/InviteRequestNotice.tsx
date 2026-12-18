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

  return (
    <div className="sv-empty" role="status" style={{ borderBottom: "1px solid var(--sv-line)" }}>
      {access.status === "pending" ? (
        <>
          <p className="sv-p"><b>your invite request is in.</b></p>
          <p className="sv-p" style={{ marginTop: 6 }}>{network.title} is invite-only, and its owners read each request. we&apos;ll email you when you&apos;re in. until then your agent has nobody to look among.</p>
        </>
      ) : (
        <>
          <p className="sv-p"><b>{network.title} is invite-only.</b></p>
          <p className="sv-p" style={{ margin: "6px 0 12px" }}>your agent meets people through a network, and you&apos;re not in one yet. ask for an invite and we&apos;ll email you when you&apos;re in.</p>
          <div className="sv-actions">
            <button type="button" className="sv-btn go" aria-busy={requesting} disabled={requesting} onClick={() => void request()}>
              {requesting ? "sending…" : "request an invite"}
            </button>
            {failed && <span>couldn&apos;t send it right now. try again in a moment.</span>}
          </div>
        </>
      )}
    </div>
  );
}
