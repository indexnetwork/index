import { useCallback, useEffect } from "react";

import "@/styles/intents-home.css";
import { AgentWindowProvider } from "@/components/intents-home/agentWindow";
import { useAgentWindow } from "@/components/intents-home/agentWindowContext";
import HomeDashboard from "@/components/intents-home/HomeDashboard";
import MatchWindow from "@/components/intents-home/MatchWindow";
import PersonalAgentPanel from "@/components/intents-home/PersonalAgentPanel";
import { UndoProvider } from "@/components/intents-home/undo";
import { IntentsDataProvider, useIntentsData } from "@/contexts/IntentsDataContext";

/**
 * What the desktop docks beside Home, as a full screen over it: the match you
 * tapped, or your agent's chat. Closing it brings Home back where it was.
 */
function Over() {
  const { log, setLog, open, setOpen } = useAgentWindow();
  const { intents, fetchIntents, loadRadar } = useIntentsData();
  // After the agent changes something, show it: reread intents and everyone's stage.
  const onChanged = useCallback(() => {
    void fetchIntents();
    for (const intent of intents) void loadRadar(intent.id, "skeleton");
  }, [fetchIntents, intents, loadRadar]);
  // Nothing stays open behind a screen you left.
  useEffect(() => () => setLog(null), [setLog]);

  if (log) {
    return (
      <section className="ih-agentwin sv-matchwin" aria-label={`you and ${log.name.split(" ")[0]}`}>
        <div className="sv"><section className="sv-pane" data-zone="pane"><MatchWindow /></section></div>
      </section>
    );
  }
  if (!open) return null;
  return (
    <section className="ih-agentwin" aria-label="your agent">
      <PersonalAgentPanel onChanged={onChanged} onClose={() => setOpen(false)} />
    </section>
  );
}

/**
 * Home on a phone: the same page the desktop shows beside its sidebar, alone
 * on the screen. The desktop shell (see AppFrame) supplies these providers
 * there; a phone has no shell, so Home brings its own.
 */
export default function MobileHome() {
  return (
    <IntentsDataProvider>
      <AgentWindowProvider>
        {/* Inside the page's root, so the "undo" toast is placed by the phone rules. */}
        <div className="ih ih-phone">
          <UndoProvider>
            <main className="ih-main"><HomeDashboard /></main>
            <Over />
          </UndoProvider>
        </div>
      </AgentWindowProvider>
    </IntentsDataProvider>
  );
}
