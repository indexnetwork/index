import NetworkAccessTag from '@/components/NetworkAccessTag';
import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router';
import * as Tabs from '@radix-ui/react-tabs';

import { resolveNetworkImageSrc } from '@/lib/network-image';
import { Stage, Window, ConfirmWindow } from '@/components/workbench/Workbench';
import NetworkSettingsPanel from '@/components/NetworkSettingsPanel';
import { PageView } from '@/components/intents-home/SplitView';
import NetworkAvatar from '@/components/NetworkAvatar';
import NetworkHomePanel from '@/components/NetworkHomePanel';
import NetworkOverviewPanel from '@/components/NetworkOverviewPanel';
import NetworkDashboard from '@/components/NetworkDashboard';
import { useAuthContext } from '@/contexts/AuthContext';
import { useNetworksState } from '@/contexts/NetworksContext';
import { useNotifications } from '@/contexts/NotificationContext';
import { useNetworks } from '@/contexts/APIContext';
import { Network } from '@/lib/types';
import { log } from '@/lib/logger';
import { EmptyState } from "@/components/ui/EmptyState";
import { APIError, useAuthenticatedAPI } from "@/lib/api";
import { useCompact } from "@/hooks/useCompact";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import "@/styles/plain.css";
import { Placeholder } from "@/components/ui/Placeholder";

const logger = log.page.from('networks/[id]');

function NetworkTile({ id, name, photo, size = 40 }: { id?: string; name?: string; photo?: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (photo && !broken) {
    return (
      <img src={resolveNetworkImageSrc(photo)} alt="" onError={() => setBroken(true)} style={{ flex: "0 0 auto", width: size, height: size, objectFit: "cover", display: "block", borderRadius: 3 }} />
    );
  }
  const initial = String(name || id || "").trim().charAt(0).toUpperCase();
  return (
    <span style={{ flex: "0 0 auto", width: size, height: size, borderRadius: 3, background: "#ededea", color: "#555", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 500 }}>
      {initial}
    </span>
  );
}

export type TabValue = 'home' | 'overview' | 'dashboard' | 'settings' | 'access' | 'steward';

const URL_TO_TAB: Record<string, TabValue> = {
  home: 'home',
  intents: 'overview',
  overview: 'overview',
  stats: 'dashboard',
  // Old links, from before the tab moved to /stats.
  dashboard: 'dashboard',
  settings: 'settings',
  members: 'access',
  // Old links, from when access was /contacts.
  contacts: 'access',
  steward: 'steward',
};

const TAB_TO_URL: Record<TabValue, string | undefined> = {
  home: undefined,
  overview: 'intents',
  dashboard: 'stats',
  settings: 'settings',
  access: 'members',
  steward: 'steward',
};

const TAB_LABEL: Partial<Record<TabValue, string>> = { overview: 'intents', dashboard: 'stats', access: 'members' };
const tabLabel = (tab: TabValue) => TAB_LABEL[tab] ?? tab;

export interface NetworkDetailProps {
  networkIdOverride?: string;
  basePath?: string;
  /** Its owners share the stats publicly, so every member sees the tab too. */
  publicDashboard?: boolean;
}

export default function NetworkDetailPage({ networkIdOverride, basePath, publicDashboard = false }: NetworkDetailProps = {}) {
  const params = useParams();
  const navigate = useNavigate();
  const compact = useCompact();
  const plain = useInAppFrame();
  const { user } = useAuthContext();
  const { networks, removeNetwork } = useNetworksState();
  const api = useAuthenticatedAPI();
  const notifications = useNotifications();
  const networksService = useNetworks();

  const networkId = networkIdOverride || (params.id as string);
  // Splat route (*) captures the tab segment; avoids remounts between tab navigations
  const tabParam = (params['*'] || undefined) as string | undefined;
  const resolvedBasePath = useMemo(() => basePath || `/networks/${networkId}`, [basePath, networkId]);
  const activeTab = useMemo<TabValue>(() => {
    if (tabParam && URL_TO_TAB[tabParam]) return URL_TO_TAB[tabParam];
    return 'home';
  }, [tabParam]);

  const handleTabChange = useCallback((value: string) => {
    const segment = TAB_TO_URL[value as TabValue];
    // Replace when leaving the default home (no tabParam in URL yet);
    // push when switching between explicit tabs so back traverses them.
    navigate(`${resolvedBasePath}${segment ? `/${segment}` : ''}`, { replace: !tabParam });
  }, [navigate, resolvedBasePath, tabParam]);

  const [network, setNetwork] = useState<Network | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [isOwner, setIsOwner] = useState(false);

  // index.network/<key> is the network's address; old /networks/:id links move there, keeping the tab.
  const networkKey = (network as { key?: string | null } | null)?.key;
  useEffect(() => {
    if (networkIdOverride || !networkKey) return;
    navigate(`/${networkKey}${tabParam ? `/${tabParam}` : ''}${window.location.search}`, { replace: true });
  }, [networkIdOverride, networkKey, tabParam, navigate]);
  const [leaveRequested, setLeaveRequested] = useState(false);
  const isCheckingOwnership = useRef(false);

  const checkOwnership = useCallback(async (networkId: string, networkData?: Network) => {
    try {
      const memberSettings = await networksService.getCurrentUserMemberSettings(networkId);
      return memberSettings.isOwner;
    } catch (err) {
      logger.error('Error loading member settings', { error: err });
      return networkData?.user ? user?.id === networkData.user.id : false;
    }
  }, [networksService, user?.id]);

  useEffect(() => {
    const loadNetwork = async () => {
      const existingNetwork = networks?.find(n => n.id === networkId);
      if (existingNetwork) {
        const ownerStatus = await checkOwnership(networkId, existingNetwork);
        setNetwork(existingNetwork);
        setIsOwner(ownerStatus);
        setLoading(false);
        return;
      }

      setNotFound(false);
      setLoadFailed(false);
      try {
        const fetchedNetwork = await networksService.getNetwork(networkId);
        const ownerStatus = await checkOwnership(networkId, fetchedNetwork);
        setNetwork(fetchedNetwork);
        setIsOwner(ownerStatus);
      } catch (err) {
        logger.error('Error loading network', { error: err });
        // 404 and 403 (not a member) both mean "not yours to see"; a 200 without a network
        // throws a plain Error. Anything else (5xx, offline) is retryable.
        const missing = !(err instanceof APIError) || err.status === 404 || err.status === 403;
        setNotFound(missing);
        setLoadFailed(!missing);
      } finally {
        setLoading(false);
      }
    };

    if (networkId) {
      loadNetwork();
    }
  }, [networkId, networks, networksService, checkOwnership, reloadKey]);

  useEffect(() => {
    const updateNetworkFromContext = async () => {
      if (network && networks && !isCheckingOwnership.current) {
        const updated = networks.find(n => n.id === network.id);
        if (updated && JSON.stringify(updated) !== JSON.stringify(network)) {
          isCheckingOwnership.current = true;
          try {
            let ownerStatus = isOwner;
            if (updated.user && user?.id) {
              ownerStatus = user.id === updated.user.id;
            } else {
              ownerStatus = await checkOwnership(network.id, updated);
            }
            setNetwork(updated);
            setIsOwner(ownerStatus);
          } finally {
            isCheckingOwnership.current = false;
          }
        }
      }
    };
    updateNetworkFromContext();
  }, [networks, network, checkOwnership, user?.id, isOwner]);

  const hasSteward = network?.permissions?.steward?.enabled === true;
  const loadDashboard = useCallback((query: string) => networksService.getNetworkDashboard(networkId, query), [networksService, networkId]);
  const dashboardSharing = useMemo(() => ({
    networkKey: networkKey ?? null,
    setPublic: (isPublic: boolean) => networksService.setNetworkDashboardSharing(networkId, isPublic),
  }), [networkKey, networksService, networkId]);

  // Redirect invalid tab slugs and non-owner tab access to the base path
  useEffect(() => {
    if (!tabParam || loading) return;
    const invalidSlug = !URL_TO_TAB[tabParam];
    if (invalidSlug || (!isOwner && (activeTab === 'settings' || activeTab === 'access' || activeTab === 'steward' || (activeTab === 'dashboard' && !publicDashboard))) || (activeTab === 'steward' && !hasSteward)) {
      navigate(resolvedBasePath, { replace: true });
    }
  }, [tabParam, loading, isOwner, hasSteward, publicDashboard, activeTab, resolvedBasePath, navigate]);

  const handleDeleted = () => navigate('/networks');
  const [leaving, setLeaving] = useState(false);
  const leave = async () => {
    if (!network) return;
    setLeaving(true);
    try {
      await api.post(`/networks/${network.id}/leave`, {});
      removeNetwork(network.id);
      notifications.success(`Left ${network.title}`);
      navigate('/networks');
    } catch {
      notifications.error('Failed to leave network');
    } finally {
      setLeaving(false);
    }
  };
  const leaveDialog = leaveRequested && network && (
    <ConfirmWindow title="leave" body={`leave ${network.title}? you can rejoin later if the network is public or you are invited again.`}
      confirmLabel="leave" busy={leaving} onCancel={() => { if (!leaving) setLeaveRequested(false); }} onConfirm={() => void leave()} />
  );

  const isPublic = network?.permissions?.joinPolicy === 'anyone';

  if (plain) {
    const ready = !loading && !notFound && !loadFailed && network;
    const tabs: TabValue[] = isOwner ? ['home', 'overview', 'dashboard', 'access', ...(hasSteward ? ['steward' as const] : []), 'settings'] : ['home', 'overview', ...(publicDashboard ? ['dashboard' as const] : [])];
    return <>
      {leaveDialog}
      <Tabs.Root value={activeTab} onValueChange={handleTabChange} style={{ height: '100%' }}>
        <PageView
          title={<span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {ready && <NetworkAvatar id={network.id} title={network.title} imageUrl={network.imageUrl} size={40} />}
            <span>{network?.title || 'network'}</span>
          </span>}
          back={{ label: "networks", onClick: () => navigate('/networks') }}
          actions={ready && !isOwner && <button type="button" className="sv-btn sm" onClick={() => setLeaveRequested(true)}>leave</button>}
          sub={ready ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><NetworkAccessTag isPublic={isPublic} long /><span>{[network._count?.members !== undefined ? `${network._count.members} people` : null, isOwner ? "owner" : "member"].filter(Boolean).join(" · ")}</span></span> : undefined}
          seg={ready && <Tabs.List className="sv-seg" aria-label="network views">
            {tabs.map((tab) => <Tabs.Trigger key={tab} value={tab} aria-pressed={activeTab === tab}>{tabLabel(tab)}</Tabs.Trigger>)}
          </Tabs.List>}
        >
          {loading ? <Placeholder.Window rows={4} label="loading this network" />
            : notFound ? <EmptyState message="this network doesn't exist, or you don't have access to it." action={{ label: "back to networks", to: "/networks" }} />
            : loadFailed ? <EmptyState tone="error" message="couldn't load this network." action={{ label: "try again", onClick: () => { setLoading(true); setReloadKey((k) => k + 1); } }} />
            : network && <>
              <Tabs.Content value="home"><NetworkHomePanel key={network.id} network={network} /></Tabs.Content>
              <Tabs.Content value="overview"><NetworkOverviewPanel network={network} isOwner={isOwner} /></Tabs.Content>
              <Tabs.Content value="dashboard" style={{ padding: '0 20px' }}>{activeTab === 'dashboard' && <NetworkDashboard networkId={network.id} load={loadDashboard} sharing={dashboardSharing} />}</Tabs.Content>
              {isOwner && <>
                <Tabs.Content value="settings" className="pl pl-netdetail-panel" style={{ padding: '0 20px' }}><NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="settings" /></Tabs.Content>
                <Tabs.Content value="access" className="pl pl-netdetail-panel" style={{ padding: '0 20px' }}><NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="access" /></Tabs.Content>
                {hasSteward && <Tabs.Content value="steward" className="pl pl-netdetail-panel" style={{ padding: '0 20px' }}><NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="steward" /></Tabs.Content>}
              </>}
            </>}
        </PageView>
      </Tabs.Root>
    </>;
  }

  return (
    <>
      {leaveDialog}
      <Stage width={860} height="min(660px, calc(100vh - 112px))">
      <Window title={network?.title?.toLowerCase() || 'networks'} onClose={() => navigate('/networks')} style={{ height: '100%' }}>
      {loading ? (
        <Placeholder.Window rows={5} label="loading this network" style={{ padding: "28px 24px" }} />
      ) : notFound ? (
        <EmptyState
          style={{ padding: "64px 24px" }}
          message="this network doesn't exist, or you don't have access to it."
          action={{ label: "back to networks", to: "/networks" }}
        />
      ) : loadFailed ? (
        <EmptyState
          tone="error"
          style={{ padding: "64px 24px" }}
          message="couldn't load this network."
          action={{ label: "try again", onClick: () => { setLoading(true); setReloadKey((k) => k + 1); } }}
        />
      ) : network ? (
        <Tabs.Root value={activeTab} onValueChange={handleTabChange} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <div style={{ padding: compact ? "12px 16px 0" : "14px 24px 0", borderBottom: "1px solid #e3e3e0" }}>
            <button type="button" onClick={() => navigate('/networks')} style={{ padding: 0, border: "none", background: "transparent", cursor: "pointer", fontSize: 12, color: "var(--ink-2)" }}>← back</button>
            <div style={{ marginTop: 12, marginBottom: 14, display: "flex", alignItems: "center", gap: 14 }}>
              <NetworkTile id={network.id} name={network.title} photo={network.imageUrl} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 16, fontWeight: 500, color: "var(--ink)" }}>{network.title}</div>
                <div style={{ marginTop: 5, display: "flex", flexWrap: "wrap", gap: "4px 16px", fontSize: 12, color: "#666" }}>
                  <NetworkAccessTag isPublic={isPublic} long />
                  {network._count?.members !== undefined && <span>{network._count.members} members</span>}
                  {isOwner && <span>owner</span>}
                </div>
              </div>
              {!isOwner && (
                <button type="button" onClick={() => setLeaveRequested(true)} style={{ flex: "0 0 auto", cursor: "pointer", fontSize: 12, padding: "5px 12px", border: "1px solid #ddd", borderRadius: 3, background: "#fff", color: "var(--ink-warn)" }}>leave</button>
              )}
            </div>
              <Tabs.List style={{ display: "flex", gap: 2 }}>
                {(isOwner ? ['home', 'overview', 'dashboard', 'access', ...(hasSteward ? ['steward'] : []), 'settings'] as TabValue[] : ['home', 'overview', ...(publicDashboard ? ['dashboard'] : [])] as TabValue[]).map((tab) => (
                  <Tabs.Trigger key={tab} value={tab} style={{ padding: "8px 14px", border: "none", borderBottom: activeTab === tab ? "1px solid var(--ink)" : "1px solid transparent", marginBottom: -1, background: "transparent", fontSize: 13, fontWeight: activeTab === tab ? 500 : 400, color: activeTab === tab ? "var(--ink)" : "var(--ink-2)", textTransform: "capitalize", cursor: "pointer" }}>{tabLabel(tab)}</Tabs.Trigger>
                ))}
              </Tabs.List>
          </div>
          <div className="mac-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: compact ? "14px 16px 20px" : "14px 24px 20px" }}>
            <Tabs.Content value="home">
              <PageView><NetworkHomePanel key={network.id} network={network} /></PageView>
            </Tabs.Content>
            <Tabs.Content value="overview">
              <NetworkOverviewPanel network={network} isOwner={isOwner} />
            </Tabs.Content>
            <Tabs.Content value="dashboard">
              {activeTab === 'dashboard' && <NetworkDashboard networkId={network.id} load={loadDashboard} sharing={dashboardSharing} />}
            </Tabs.Content>
            {isOwner && (
              <>
                <Tabs.Content value="settings">
                  <NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="settings" />
                </Tabs.Content>
                <Tabs.Content value="access">
                  <NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="access" />
                </Tabs.Content>
                {hasSteward && (
                  <Tabs.Content value="steward">
                    <NetworkSettingsPanel network={network} onDeleted={handleDeleted} activeTab="steward" />
                  </Tabs.Content>
                )}
              </>
            )}
          </div>
        </Tabs.Root>
      ) : null}
      </Window>
      </Stage>
    </>
  );
}

export const Component = NetworkDetailPage;
