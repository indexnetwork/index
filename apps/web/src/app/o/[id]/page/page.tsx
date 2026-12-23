import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";

import { OpportunityPageBody, type ItemActions } from "@/components/opportunity-page/OpportunityPageView";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { Stage, Window } from "@/components/workbench/Workbench";
import { useOpportunities } from "@/contexts/APIContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useNotifications } from "@/contexts/NotificationContext";
import { useBack } from "@/hooks/useBack";
import type { OpportunityPageItem, OpportunityPageView } from "@/services/opportunities";

/** Who has made the page public, in the bar beside the share button. */
function shareHint(page: OpportunityPageView): string {
  const [me, them] = page.parties;
  const first = them.name.split(" ")[0];
  const rest = "anyone with the link can read it, except the parts marked only you and anything kept between you two.";
  if (me.agreed && them.agreed) return `you and ${first} shared it. ${rest}`;
  if (me.agreed) return `you shared it. ${rest}`;
  if (them.agreed) return `${first} shared it. ${rest}`;
  return "only you two can see this page.";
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
  const [copied, setCopied] = useState(false);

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

  const report = useCallback((error: unknown) => showError(error instanceof Error ? error.message : "that didn't go through"), [showError]);

  const actions = useMemo<ItemActions>(() => {
    const add = (run: () => Promise<OpportunityPageView>) => {
      setBusy(true);
      return run().then((res) => { setPage(res); return true; }, (error: unknown) => { report(error); return false; })
        .finally(() => setBusy(false));
    };
    return {
      busy,
      onAddNote: (text, isPublic) => add(() => opportunities.addPageNote(id, text, isPublic)),
      onAddFile: (file, caption, isPublic) => add(() => opportunities.addPageFile(id, file, caption, isPublic)),
      onSetPublic: (itemId, isPublic) => { void add(() => opportunities.setPageItemPublic(id, itemId, isPublic)); },
      onRemove: (itemId) => { void add(() => opportunities.removePageItem(id, itemId)); },
      onOpenFile: (item: OpportunityPageItem) => {
        opportunities.getPageFile(id, item.id).then((blob) => {
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = item.fileName ?? "file";
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }, report);
      },
    };
  }, [busy, id, opportunities, report]);

  const shareUrl = page?.shareCode ? `${window.location.origin}/op/${page.shareCode}` : null;
  const copy = () => {
    if (!shareUrl) return;
    void navigator.clipboard?.writeText(shareUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  if (!isAuthenticated) return null;
  const them = page?.parties[1];

  return (
    <Frame onClose={back}>
      <div className="op-scroll">
        {page ? (
          <OpportunityPageBody page={page} actions={actions} />
        ) : (
          <div className="op-wait" role="status">{failed ? `${failed.toLowerCase()}.` : "your agent is writing this page…"}</div>
        )}
      </div>
      {page && them && (
        <div className="sv-bar">
          {!page.parties[0].agreed && (
            <button type="button" className="sv-btn" disabled={busy} onClick={() => act(() => opportunities.setPageConsent(id, true))}>share</button>
          )}
          {shareUrl && <button type="button" className="sv-btn" onClick={copy}>{copied ? "link copied" : "copy link"}</button>}
          {page.parties[0].agreed && (
            <button type="button" className="sv-open" style={{ marginLeft: 0 }} disabled={busy} onClick={() => act(() => opportunities.setPageConsent(id, false))}>stop sharing</button>
          )}
          <span className="hint">{shareHint(page)}</span>
          <Link className="sv-open" to={`/u/${them.userId}`}>open {them.name.split(" ")[0]} ›</Link>
        </div>
      )}
    </Frame>
  );
}

export const Component = OpportunityPage;
