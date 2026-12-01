import { Link, useSearchParams } from "react-router";

import { Stage, Window } from "@/components/workbench/Workbench";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import PageHead from "@/components/intents-home/PageHead";
import { useCompact } from "@/hooks/useCompact";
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

function CallbackBody() {
  const [params] = useSearchParams();
  const status = params.get("status") ?? "error";
  const message = params.get("message");
  const copy = MESSAGES[status] ?? MESSAGES.error;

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
