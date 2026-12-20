import type { ReactNode } from "react";

import type { IntroducerStatus } from "@/services/introducer";

/**
 * Getting your contacts in is one step: connect Google, and they are read as
 * soon as you are back. Syncing shows only when Google is already connected
 * and the contacts still haven't come through.
 */
export function ContactsSetup({ status, importing, error, onConnect, onImport, children }: {
  status: IntroducerStatus;
  importing: boolean;
  error: string | null;
  onConnect: () => void;
  onImport: () => void;
  children: ReactNode;
}) {
  const connected = status.google.linked && status.google.contactsScope;
  return (
    <div className="idk-setup">
      {children}
      <ol className="idk-steps one">
        <li>
          <div>
            <b>{connected ? "Your contacts haven't come through yet" : "Connect Google contacts"}</b>
            <small>
              {connected
                ? "Google is connected, but nothing has synced. Try again."
                : status.google.linked
                  ? "Your Google account is linked. Allow Index to read your contacts: your saved contacts and the people you've emailed."
                  : "Sign in with Google and allow Index to read your contacts: your saved contacts and the people you've emailed."}
            </small>
          </div>
          {connected
            ? <button type="button" className="idk-btn go" disabled={importing} onClick={onImport}>{importing ? "Syncing…" : "Sync contacts ▸"}</button>
            : <button type="button" className="idk-btn go" onClick={onConnect}>Connect Google contacts ▸</button>}
        </li>
      </ol>
      <div className="idk-note">Your contacts stay private to you. Nobody else sees them, they are never reached through a network, and never passed on.</div>
      {error && <div className="idk-error">{error}</div>}
    </div>
  );
}
