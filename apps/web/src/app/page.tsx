import { useEffect, useState } from "react";
import { Navigate, useNavigate } from "react-router";

import { useAuthContext } from "@/contexts/AuthContext";
import { firstRunFirst, needsOnboarding } from "@/services/onboarding";
import { takePendingPairRedirect } from "@/lib/pending-pair";
import { clearAfterFirstRun, readAfterFirstRun } from "@/lib/after-first-run";
import HomeDashboard from "@/components/intents-home/HomeDashboard";
import MobileHome from "@/components/intents-home/MobileHome";
import { useCompact } from "@/hooks/useCompact";
import LandingPage from "@/app/landing/page";

/**
 * Root route. Renders the chat/discovery app for authenticated users and the
 * public landing page (landing) for guests.
 *
 * AuthContext only mounts route children once auth has settled (it shows a
 * loading screen while pending).
 */
function RootPage() {
  const { isAuthenticated, user } = useAuthContext();
  const compact = useCompact();
  const navigate = useNavigate();
  // First run ends here. Where the account was headed before it (a network it
  // joined, a chat a link opened) comes next.
  const [afterFirstRun] = useState(() => (isAuthenticated && !needsOnboarding(user) ? readAfterFirstRun() : null));
  useEffect(() => {
    if (!afterFirstRun) return;
    clearAfterFirstRun();
    navigate(afterFirstRun, { replace: true });
  }, [afterFirstRun, navigate]);

  if (isAuthenticated) {
    // Same durable gate as the Mac app: an unconfirmed profile reviews it first,
    // unless an introduction is waiting on them; home shows it with accept and pass.
    if (firstRunFirst(user)) return <Navigate to="/onboarding" replace />;
    // Onboarding ends here. Someone who signed up from a profile's "pair agents"
    // goes back to that profile, which finishes the pair.
    const pendingPairPath = takePendingPairRedirect();
    if (pendingPairPath) return <Navigate to={pendingPairPath} replace />;
    if (afterFirstRun) return null;
    // Desktop: the dashboard beside the sidebar, inside the shell. A phone has
    // no shell, so Home there carries what it needs (and the intents shelf is
    // its own tab, at /intents).
    return compact ? <MobileHome /> : <HomeDashboard />;
  }

  return <LandingPage />;
}

export default RootPage;
export const Component = RootPage;
