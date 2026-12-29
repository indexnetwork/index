import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

import AppHandoff from "@/components/AppHandoff";
import NetworkAvatar from "@/components/NetworkAvatar";
import { EmptyState } from "@/components/ui/EmptyState";
import NotFound from "@/app/not-found";
import NetworkDetailPage from "@/app/networks/[id]/page";
import { ProfileHold, UserProfile } from "@/app/u/[id]/page";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNetworks } from "@/contexts/APIContext";
import { useNetworksState } from "@/contexts/NetworksContext";
import { apiClient, isNotFoundError } from "@/lib/api";
import { log } from "@/lib/logger";
import { needsOnboarding } from "@/services/onboarding";
import { NetworkJoinPage, RequestToJoin, WaitingToJoin, joinLabel, networkLede, useLivePulse } from "@/components/NetworkInviteBoard";
import { networksService as publicNetworks } from "@/services/networks";
import { useBack } from "@/hooks/useBack";
import { useIndexEarlyAccess } from "@/hooks/useIndexEarlyAccess";
import { Placeholder } from "@/components/ui/Placeholder";
import NetworkDashboard from "@/components/NetworkDashboard";
import SiteLayout from "@/app/site/SiteLayout";

const logger = log.page.from("handle");

type Holder =
  | { kind: "user"; id: string }
  | { kind: "network"; id: string; title: string; imageUrl: string | null; joinPolicy: "anyone" | "invite_only"; takesRequests?: boolean; publicDashboard?: boolean };

/**
 * `index.network/<handle>`: a username or a network's link name. The two
 * share one namespace, so the handle alone says which page this is.
 */
export default function HandlePage() {
  const { handle = "" } = useParams();
  const [holder, setHolder] = useState<Holder | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "failed">("loading");
  const [reloadKey, setReloadKey] = useState(0);
  const back = useBack("/");

  useEffect(() => {
    let active = true;
    setState("loading");
    apiClient
      .getPublic<{ handle: Holder }>(`/handles/${encodeURIComponent(handle)}`)
      .then((res) => { if (active) { setHolder(res.handle); setState("ready"); } })
      .catch((err) => {
        if (!active) return;
        if (isNotFoundError(err)) return setState("missing");
        logger.error("Failed to resolve handle", { error: err });
        setState("failed");
      });
    return () => { active = false; };
  }, [handle, reloadKey]);

  if (state === "missing") return <NotFound />;
  if (state !== "ready" || !holder) {
    return (
      <ProfileHold title={handle} onClose={back}>
        {state === "failed"
          ? <EmptyState tone="error" message="couldn't load this page." action={{ label: "try again", onClick: () => setReloadKey((k) => k + 1) }} />
          : <Placeholder.Window rows={3} label="loading this page" />}
      </ProfileHold>
    );
  }

  if (holder.kind === "user") {
    return <AppHandoff kind="u" id={holder.id} webPage={<UserProfile idOrUsername={holder.id} atRoot />} />;
  }
  return <NetworkHandle handle={handle} network={holder} />;
}

/**
 * A network at its link name. Members get the network itself; everyone else
 * gets the same one-column page as an invite link: a join button for open
 * networks, and for invite-only ones, how to get in: by a member's link, or,
 * where the network takes them, by asking for an invite. A signed-out click
 * signs in and comes back with `?join=1` or `?request=1`, which joins or asks
 * without asking twice.
 */
function NetworkHandle({ handle, network }: { handle: string; network: Extract<Holder, { kind: "network" }> }) {
  const { isAuthenticated, isLoading: authLoading, user } = useAuthContext();
  const { networks, loading: networksLoading, addNetwork, refreshNetworks } = useNetworksState();
  const networksService = useNetworks();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [preview, setPreview] = useState<{ prompt?: string | null } | null>(null);
  const [joining, setJoining] = useState(false);
  const [failed, setFailed] = useState(false);
  const autoJoined = useRef(false);

  const open = network.joinPolicy === "anyone";
  const isMember = !!networks?.some((n) => n.id === network.id);
  const tab = useParams()["*"];
  // Its owners chose to share the live dashboard with anyone.
  // /dashboard is the old address of /stats.
  const publicDashboard = !!network.publicDashboard && (tab === "stats" || tab === "dashboard");
  useEffect(() => {
    if (tab === "dashboard") navigate(`/${handle}/stats${window.location.search}`, { replace: true });
  }, [tab, handle, navigate]);
  // The invite page's numbers and summary. Open networks show them, and so does one
  // that can be asked for an invite; other invite-only ones keep them behind the invite.
  const shown = open || !!network.takesRequests;
  const pulse = useLivePulse(
    shown && !isMember && !publicDashboard ? network.id : null,
    () => publicNetworks.getPublicNetworkPulse(network.id),
    () => publicNetworks.getPublicNetworkSummary(network.id),
  );
  const returning = params.get("join") === "1";
  // Invite-only, and its owners take requests: ask here, then wait for them.
  const canRequest = !open && !!network.takesRequests;
  // Read for anyone signed in and outside it: they may have asked already, by
  // a request here or by an invitation link, and be waiting to be let in.
  const invite = useIndexEarlyAccess(isAuthenticated && !networksLoading && !isMember);
  const sendRequest = invite.request;
  const returningToRequest = params.get("request") === "1";
  const autoRequested = useRef(false);
  // Asking is answered here; a read still in flight has nothing to say yet.
  const standing = invite.access?.network?.id === network.id ? invite.access.status : null;
  // A public network with a steward: joining asks, then waits for it.
  const [asked, setAsked] = useState(false);
  const waiting = asked || standing === "pending" || standing === "waitlisted";

  useEffect(() => {
    if (!shown || isMember) return;
    let active = true;
    apiClient
      .getPublic<{ network: { prompt?: string | null } }>(`/networks/public/${network.id}`)
      .then((res) => { if (active) setPreview(res.network); })
      .catch((err) => logger.error("Failed to load network preview", { error: err }));
    return () => { active = false; };
  }, [shown, isMember, network.id]);

  const join = useCallback(async () => {
    // Signed-out visitors sign in and come back here with ?join=1, which joins.
    if (!isAuthenticated) {
      navigate(`/login?next=${encodeURIComponent(`/${handle}?join=1`)}`);
      return;
    }
    setJoining(true);
    setFailed(false);
    try {
      const result = await networksService.joinNetwork(network.id);
      setParams({}, { replace: true });
      if (!result.network) {
        setAsked(true);
        return;
      }
      // Keep membership current before leaving for onboarding, including when
      // the server already knows the member but this tab's list is stale.
      addNetwork(result.network);
      // New here: first run, which ends on Home.
      if (needsOnboarding(user)) {
        navigate("/onboarding", { replace: true });
        return;
      }
    } catch (err) {
      logger.error("Failed to join network", { error: err });
      setFailed(true);
    } finally {
      setJoining(false);
    }
  }, [isAuthenticated, navigate, handle, networksService, network.id, setParams, user, addNetwork]);

  const requestInvite = useCallback(async () => {
    // Signed-out visitors sign in and come back here with ?request=1, which asks.
    if (!isAuthenticated) {
      navigate(`/login?next=${encodeURIComponent(`/${handle}?request=1`)}`);
      return;
    }
    const result = await sendRequest();
    if (!result) return;
    setParams({}, { replace: true });
    // Let in on the spot (already a member): show the network.
    if (result.status === "member") {
      await refreshNetworks();
    }
    // Still waiting: first run comes once they are in a network.
  }, [isAuthenticated, navigate, handle, sendRequest, setParams, refreshNetworks]);

  // Back from signing in to ask: ask now, unless a request is already on file.
  useEffect(() => {
    if (!returningToRequest || !canRequest || !isAuthenticated || networksLoading || isMember || autoRequested.current) return;
    autoRequested.current = true;
    void requestInvite();
  }, [returningToRequest, canRequest, isAuthenticated, networksLoading, isMember, requestInvite]);

  // Back from signing in to join: join now.
  useEffect(() => {
    if (!returning || !open || !isAuthenticated || networksLoading || isMember || autoJoined.current) return;
    autoJoined.current = true;
    void join();
  }, [returning, open, isAuthenticated, networksLoading, isMember, join]);

  if (authLoading || (isAuthenticated && networksLoading)) {
    return (
      <ProfileHold title={network.title} onClose={() => navigate("/")}>
        <Placeholder.Window rows={4} label="loading this network" />
      </ProfileHold>
    );
  }

  if (isMember) return <NetworkDetailPage key={network.id} networkIdOverride={network.id} basePath={`/${handle}`} publicDashboard={!!network.publicDashboard} />;

  // A dashboard its owners share publicly: anyone can watch it, signed in or not.
  if (publicDashboard) return <PublicNetworkDashboard handle={handle} network={network} />;

  return (
    <NetworkJoinPage
      scroll
      kicker="a network on index"
      title={network.title}
      avatar={<NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={56} />}
      lede={networkLede(shown ? preview?.prompt : null)}
      pulse={pulse}
    >
      <div className="invite-actions">
        {waiting ? (
          <WaitingToJoin networkId={network.id} title={network.title} />
        ) : open ? (
          <div className="invite-way">
            <button aria-busy={joining} type="button" className="site-btn site-btn--block" disabled={joining} onClick={() => void join()}>
              {joining ? "joining…" : joinLabel(network.title)}
            </button>
            <p className="invite-hint" role="status">
              {failed ? "couldn't join right now. try again in a moment." : "your agent starts looking among its members right away."}
            </p>
            {network.publicDashboard && <p className="invite-hint"><Link to={`/${handle}/stats`}>open live stats ›</Link></p>}
          </div>
        ) : canRequest ? (
          <RequestToJoin networkId={network.id} title={network.title} sent={false} requesting={invite.requesting} failed={invite.failed} onRequest={() => void requestInvite()} />
        ) : (
          <>
            {/* Signed out, they may already be in it: members added by their
                owners, before they ever signed in, only find out by signing in. */}
            {!isAuthenticated && (
              <div className="invite-way">
                <Link className="site-btn site-btn--block" to={`/login?next=${encodeURIComponent(`/${handle}`)}`}>sign in →</Link>
                <p className="invite-hint">already a member? sign in, and it opens.</p>
              </div>
            )}
            <p className="site-p">this network is invite-only. ask a member for its invite link, and it lets you straight in.</p>
            <div className="site-btn-row">
              <Link className="site-btn site-btn--secondary" to="/">{isAuthenticated ? "go home →" : "see what index is →"}</Link>
            </div>
          </>
        )}
      </div>
    </NetworkJoinPage>
  );
}

/** A network's live dashboard for anyone, when its owners share it publicly. */
function PublicNetworkDashboard({ handle, network }: { handle: string; network: Extract<Holder, { kind: "network" }> }) {
  const load = useCallback((query: string) => publicNetworks.getPublicNetworkDashboard(network.id, query), [network.id]);
  useEffect(() => {
    const before = document.title;
    document.title = `${network.title} · live stats | Index Network`;
    return () => { document.title = before; };
  }, [network.title]);
  return (
    <SiteLayout className="nd-site">
      <header className="nd-site-head">
        <NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={44} />
        <div className="nd-site-hero">
          <p className="nd-k">live stats · a network on index</p>
          <h1 className="nd-site-title">{network.title}</h1>
        </div>
        <Link className="nd-site-join" to={`/${handle}`}>join {network.title} ›</Link>
      </header>
      <NetworkDashboard networkId={network.id} load={load} />
    </SiteLayout>
  );
}

export const Component = HandlePage;
