import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { useAvailability } from "@/contexts/APIContext";
import { Stage, Window } from "@/components/workbench/Workbench";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import PageHead from "@/components/intents-home/PageHead";
import { useCompact } from "@/hooks/useCompact";
import type { CustomMcpToolMapping } from "@/services/availability";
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

function ConfigurePending({ pendingId }: { pendingId: string }) {
  const availability = useAvailability();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [tools, setTools] = useState<Array<{ name: string; description?: string }>>([]);
  const [mapping, setMapping] = useState<CustomMcpToolMapping | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    availability.getCustomMcpPending(pendingId)
      .then((pending) => {
        if (cancelled) return;
        setName(pending.name || "custom mcp server");
        setTools(pending.tools);
        setMapping(pending.suggestions[0] ?? (pending.tools[0] ? {
          capability: "availability",
          tool: pending.tools[0].name,
          args: { start: "from", end: "to" },
          timezone: "offset_in_args",
          output: { busyPath: "busy" },
        } : null));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "this setup session expired. nothing was connected.");
      });
    return () => { cancelled = true; };
  }, [availability, pendingId]);

  async function confirm() {
    if (!mapping) {
      setError("pick a tool for availability before connecting.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await availability.completeCustomMcp({ pendingId, name, mappings: [mapping] });
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "couldn't finish connecting. nothing was saved.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <>
        <h2 className="st-h" style={{ marginTop: 0 }}>connected</h2>
        <p className="st-note">the custom mcp server is connected. times are read on demand and are not stored.</p>
        <div className="ig-setup-actions">
          <Link to="/settings/integrations" className="wb-btn primary">back to integrations</Link>
        </div>
      </>
    );
  }

  return (
    <>
      <h2 className="st-h" style={{ marginTop: 0 }}>confirm tools</h2>
      <p className="st-note">index listed tools on the server and suggested one for availability. confirm or pick another. a test call runs before anything is saved.</p>
      <label className="st-note" style={{ display: "block", margin: "12px 0 6px" }} htmlFor="custom-mcp-name">name</label>
      <input id="custom-mcp-name" className="st-input" value={name} onChange={(event) => setName(event.target.value)} />
      <label className="st-note" style={{ display: "block", margin: "12px 0 6px" }} htmlFor="custom-mcp-tool">availability tool</label>
      <select
        id="custom-mcp-tool"
        className="st-input"
        value={mapping?.tool ?? ""}
        onChange={(event) => setMapping((current) => ({
          capability: "availability",
          tool: event.target.value,
          args: current?.args ?? { start: "from", end: "to" },
          timezone: current?.timezone ?? "offset_in_args",
          output: current?.output ?? { busyPath: "busy" },
        }))}
      >
        {tools.map((tool) => (
          <option key={tool.name} value={tool.name}>{tool.name}{tool.description ? ` — ${tool.description}` : ""}</option>
        ))}
      </select>
      {mapping && (
        <p className="st-note" style={{ marginTop: 12 }}>
          mapping: {mapping.args.start || "start"} ← start, {mapping.args.end || "end"} ← end
          {mapping.timezone === "offset_in_args" ? ", timezone in the timestamps" : mapping.args.timezone ? `, timezone arg ${mapping.args.timezone}` : ""}.
        </p>
      )}
      {error && <p className="st-note" role="alert" style={{ marginTop: 12 }}>{error}</p>}
      <div className="ig-setup-actions">
        <Link to="/settings/integrations" className="wb-btn">cancel</Link>
        <button type="button" className="wb-btn primary" onClick={() => void confirm()} disabled={busy || !mapping}>{busy ? "testing…" : "connect"}</button>
      </div>
    </>
  );
}

function CallbackBody() {
  const [params] = useSearchParams();
  const status = params.get("status") ?? "error";
  const pendingId = params.get("pending");
  const message = params.get("message");
  const copy = MESSAGES[status] ?? MESSAGES.error;

  if (status === "configure" && pendingId) {
    return <ConfigurePending pendingId={pendingId} />;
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
  const body = (
    <div className="st-body" style={{ maxWidth: 520 }}>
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
    <Stage width={640} height="min(520px, calc(100vh - 112px))">
      <Window title="integrations" style={{ height: "100%" }}>
        <div className="mac-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: compact ? "14px 16px 22px" : "18px 24px 22px" }}>
          {body}
        </div>
      </Window>
    </Stage>
  );
}

export const Component = IntegrationsCallbackPage;
