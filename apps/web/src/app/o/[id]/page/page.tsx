import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";

import { OpportunityPageBody } from "@/components/opportunity-page/OpportunityPageView";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { Stage, Window } from "@/components/workbench/Workbench";
import { useOpportunities } from "@/contexts/APIContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useBack } from "@/hooks/useBack";
import type { OpportunityPageView } from "@/services/opportunities";

/** How the opportunity's state reads in the bar, with its status square. */
function statusOf(status: string): { label: string; cls: string } {
  if (status === "accepted") return { label: "accepted", cls: "live" };
  if (status === "pending") return { label: "waiting on an answer", cls: "waiting" };
  if (status === "negotiating") return { label: "agents still talking", cls: "talks" };
  return { label: status === "rejected" ? "not a fit" : "missed", cls: "paused" };
}

/** In the app it fills the main pane; elsewhere (phones) it gets its own window. */
function Frame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const inFrame = useInAppFrame();
  const pane = (
    <div className="sv">
      <section className="sv-pane">
        <button type="button" className="sv-x" aria-label="close (esc)" title="close (esc)" onClick={onClose} style={{ zIndex: 1 }}>×</button>
        {children}
      </section>
    </div>
  );
  if (inFrame) return pane;
  return (
    <Stage width={760}>
      <Window title="opportunity" onClose={onClose} style={{ height: "100%" }}>{pane}</Window>
    </Stage>
  );
}

/**
 * `/o/:id/page`: the page the agents wrote about one opportunity. Opened from
 * the opportunity's row in a person's summary. Deciding stays in the person
 * pane; this page links back to it.
 */
export default function OpportunityPage() {
  const { id = "" } = useParams();
  const back = useBack("/");
  const opportunities = useOpportunities();
  const { error: showError } = useNotifications();
  const { isAuthenticated, isLoading, openLoginModal } = useAuthContext();
  const [page, setPage] = useState<OpportunityPageView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (isLoading) return;
    if (!isAuthenticated) { openLoginModal(window.location.href); return; }
    let active = true;
    opportunities.getPage(id).then(
      (res) => { if (active) setPage(res); },
      (error: unknown) => { if (active) setFailed(error instanceof Error ? error.message : "couldn't open this page"); },
    );
    return () => { active = false; };
  }, [id, isLoading, isAuthenticated, openLoginModal, opportunities]);

  const act = useCallback((run: () => Promise<OpportunityPageView>) => {
    setBusy(true);
    run().then(setPage, (error: unknown) => showError(error instanceof Error ? error.message : "that didn't go through"))
      .finally(() => setBusy(false));
  }, [showError]);

  if (!isAuthenticated) return null;
  const them = page?.parties[1];
  const status = page ? statusOf(page.status) : null;

  return (
    <Frame onClose={back}>
      <div className="op-scroll">
        {page ? (
          <OpportunityPageBody
            page={page}
            busy={busy}
            onConsent={(agree) => act(() => opportunities.setPageConsent(id, agree))}
            onHide={(section, hidden) => act(() => opportunities.setPageSectionHidden(id, section, hidden))}
          />
        ) : (
          <div className="op-wait" role="status">{failed ? `${failed.toLowerCase()}.` : "your agent is writing this page…"}</div>
        )}
      </div>
      {page && them && status && (
        <div className="sv-bar">
          <span className={`sv-status ${status.cls}`}>{status.label}</span>
          <Link className="sv-open" to={`/u/${them.userId}`}>open {them.name.split(" ")[0]} ›</Link>
        </div>
      )}
    </Frame>
  );
}

export const Component = OpportunityPage;
