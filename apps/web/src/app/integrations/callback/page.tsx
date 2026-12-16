import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { Stage, Window } from "@/components/workbench/Workbench";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import PageHead from "@/components/intents-home/PageHead";
import { CustomMcpToolChoices, type CustomMcpListedTool } from "@/components/settings/CustomMcpToolChoices";
import { useAvailability } from "@/contexts/APIContext";
import { useCompact } from "@/hooks/useCompact";
import type { UserPlugin } from "@/services/availability";
import "@/styles/plain.css";

const MESSAGES: Record<string, { title: string; body: string }> = {
  connected: {
    title: "connected",
    body: "the plugin is connected. times are read on demand and are not stored.",
  },
  denied: {
    title: "access denied",
    body: "you denied access. nothing was connected.",
  },
  expired: {
    title: "request expired",
    body: "this authorization request expired. nothing was connected.",
  },
  invalid: {
    title: "couldn't connect",
    body: "the server could not be validated. nothing was connected.",
  },
  error: {
    title: "couldn't connect",
    body: "the authorization request was cancelled or failed. nothing was connected.",
  },
};

function toolsFromPlugin(plugin: UserPlugin | undefined): CustomMcpListedTool[] {
  const listed = plugin?.customManifest && Array.isArray(plugin.customManifest.tools)
    ? plugin.customManifest.tools
    : [];
  const tools: CustomMcpListedTool[] = [];
  const seen = new Set<string>();
  for (const item of listed) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { name?: unknown; description?: unknown };
    if (typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    tools.push({
      name,
      description: typeof raw.description === "string" ? raw.description : undefined,
    });
  }
  return tools;
}

function CustomConnectedBody({ connectionId, fallback }: { connectionId: string; fallback: string }) {
  const availability = useAvailability();
  const [tools, setTools] = useState<CustomMcpListedTool[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const listPluginsRef = useRef(availability.listPlugins);

  useEffect(() => {
    listPluginsRef.current = availability.listPlugins;
  }, [availability.listPlugins]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const plugins = await listPluginsRef.current();
        if (cancelled) return;
        const plugin = plugins.find((item) => item.connections.some((connection) => connection.id === connectionId));
        setTools(toolsFromPlugin(plugin));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "couldn't load the tool list.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [connectionId]);

  const word = (tools?.length ?? 0) === 1 ? "tool" : "tools";
  const body = tools
    ? `the custom mcp server is connected. ${tools.length} ${word} available.`
    : fallback;

  return (
    <>
      <h2 className="st-h" style={{ marginTop: 0 }}>connected</h2>
      <p className="st-note">{loading ? "loading tools…" : body}</p>
      {tools && tools.length > 0 && <CustomMcpToolChoices tools={tools} />}
      {error && <p className="st-note" role="alert" style={{ marginTop: 12 }}>{error}</p>}
      <div className="ig-setup-actions">
        <Link to="/settings/integrations" className="wb-btn primary">back to integrations</Link>
      </div>
    </>
  );
}

function CallbackBody() {
  const [params] = useSearchParams();
  const status = params.get("status") ?? "error";
  const message = params.get("message");
  const connectionId = params.get("connectionId");
  const copy = MESSAGES[status] ?? MESSAGES.error;

  if (status === "connected" && connectionId) {
    return <CustomConnectedBody connectionId={connectionId} fallback={message || copy.body} />;
  }

  return (
    <>
      <h2 className="st-h" style={{ marginTop: 0 }}>{copy.title}</h2>
      <p className="st-note">{message || copy.body}</p>
      <div className="ig-setup-actions">
        <Link to="/settings/integrations" className="wb-btn primary">back to integrations</Link>
      </div>
    </>
  );
}

export default function IntegrationsCallbackPage() {
  const compact = useCompact();
  const plain = useInAppFrame();
  const [params] = useSearchParams();
  const showingTools = (params.get("status") ?? "error") === "connected" && Boolean(params.get("connectionId"));
  const body = (
    <div className="st-body" style={{ maxWidth: showingTools ? 560 : 520 }}>
      <CallbackBody />
    </div>
  );

  if (plain) {
    return (
      <div className="ih-view pl">
        <div className="pl-col">
          <PageHead title="integrations" />
          <div className="pl-page pl-settings">{body}</div>
        </div>
      </div>
    );
  }

  return (
    <Stage width={640} height={showingTools ? "min(720px, calc(100vh - 112px))" : "min(520px, calc(100vh - 112px))"}>
      <Window title="integrations" style={{ height: "100%" }}>
        <div className="mac-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: compact ? "14px 16px 22px" : "18px 24px 22px" }}>
          {body}
        </div>
      </Window>
    </Stage>
  );
}

export const Component = IntegrationsCallbackPage;
