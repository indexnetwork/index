import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { OpportunityPageBody, type ItemActions } from "@/components/opportunity-page/OpportunityPageView";
import { useInAppFrame } from "@/components/intents-home/appFrameContext";
import { Stage, Window } from "@/components/workbench/Workbench";
import { useOpportunities } from "@/contexts/APIContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useConversation } from "@/contexts/ConversationContext";
import { PAIR_STATUSES, statusOf } from "@/components/intents-home/opportunityStatus";
import { useUndo } from "@/components/intents-home/undo";
import { useOpportunityActions } from "@/hooks/useOpportunityActions";
import { openReview, reviewAfterYes } from "@/services/onboarding";
import { useNotifications } from "@/contexts/NotificationContext";
import { useBack } from "@/hooks/useBack";
import type { OpportunityPageItem, OpportunityPageView, RadarCardItem } from "@/services/opportunities";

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
  const { isAuthenticated, isLoading, openLoginModal, user } = useAuthContext();
  const navigate = useNavigate();
  const later = useUndo();
  const { opportunityActionLoading, handleOpportunityAction } = useOpportunityActions();
  const [cardKey, setCardKey] = useState(0);
  const [page, setPage] = useState<OpportunityPageView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [card, setCard] = useState<RadarCardItem | null>(null);
  const { conversations } = useConversation();
  const peerId = page?.parties[1].userId;

  // The same row the person pane shows for this opportunity.
  useEffect(() => {
    if (!peerId) return;
    let active = true;
    opportunities.getRadarView({ peerUserId: peerId, statuses: PAIR_STATUSES })
      .then((res) => { if (active) setCard(res.items.find((item) => item.opportunityId === id) ?? null); })
      .catch(() => {});
    return () => { active = false; };
  }, [peerId, id, opportunities, cardKey]);
  const hasChat = !!peerId && conversations.some((conv) => (conv.participants ?? []).some((p) => p.participantType === "user" && p.participantId === peerId));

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

  const shareUrl = page ? `${window.location.origin}/op/${page.shareCode}` : null;
  const copy = () => {
    if (!shareUrl) return;
    void navigator.clipboard?.writeText(shareUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  if (!isAuthenticated) return null;
  const them = page?.parties[1];
  const first = them?.name.split(" ")[0] ?? "";
  const status = card ? statusOf(card, hasChat) : null;
  const deciding = !!opportunityActionLoading[id];

  // Same as accept and pass on their profile: a yes opens the chat, a pass can be undone.
  const decide = (action: "accepted" | "rejected") => {
    if (!them) return;
    const send = () => handleOpportunityAction(id, action, them.userId).then((ok) => { setCardKey((k) => k + 1); return ok; });
    if (action === "accepted") {
      void send().then((ok) => {
        if (!ok) return;
        const review = reviewAfterYes(user, { id: them.userId, name: them.name }, card?.introducer?.name);
        if (review) { openReview(navigate, review); return; }
        navigate(`/u/${them.userId}/chat`);
      });
      return;
    }
    later(`passed on ${first}`, () => void send());
  };

  return (
    <Frame onClose={back}>
      <div className="op-scroll">
        {page ? (
          <OpportunityPageBody page={page} card={card} hasChat={hasChat} actions={actions} />
        ) : (
          <div className="op-wait" role="status">{failed ? `${failed.toLowerCase()}.` : "opening…"}</div>
        )}
      </div>
      {page && them && (
        <div className="sv-bar">
          {status?.cls === "waiting" && (
            <>
              <button type="button" className="sv-btn go" disabled={deciding} aria-busy={deciding} onClick={() => decide("accepted")}>{deciding ? "accepting" : "accept"}</button>
              <button type="button" className="sv-btn" disabled={deciding} onClick={() => decide("rejected")}>pass</button>
            </>
          )}
          <button type="button" className="sv-btn" onClick={copy}>{copied ? "link copied" : "copy link"}</button>
          <span className="hint">the link shows only what's marked anyone with the link.</span>
          {status?.cls === "live" && <Link className="sv-open" to={`/u/${them.userId}/chat`}>open chat with {first} ›</Link>}
        </div>
      )}
    </Frame>
  );
}

export const Component = OpportunityPage;
