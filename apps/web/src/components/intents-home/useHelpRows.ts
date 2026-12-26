import { useCallback, useEffect, useMemo, useState, type SetStateAction } from "react";

import { useAuthContext } from "@/contexts/AuthContext";
import { useAuthenticatedAPI } from "@/lib/api";
import { createIntroducerService, type HelpRow, type IntroducerStatus, type WantedContact } from "@/services/introducer";

// The last list and status loaded, so a page that mounts later starts from
// them instead of blank (the sidebar's "you can help" would flash otherwise).
// Kept per user, so whoever signs in next in the same tab never sees them.
const lastByUser = new Map<string, { rows: HelpRow[] | null; status: IntroducerStatus | null; wanted: WantedContact[] | null }>();

/**
 * People you can help, loaded once for Home. `rows` is null until it has
 * loaded (or when it couldn't). `status` says whether you've connected your
 * contacts yet, which is what the section's starter goes by.
 */
export function useHelpRows(enabled: boolean) {
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createIntroducerService(api), [api]);
  const userId = useAuthContext().user?.id;
  const last = useMemo(() => {
    const key = userId ?? "";
    if (!lastByUser.has(key)) lastByUser.set(key, { rows: null, status: null, wanted: null });
    return lastByUser.get(key)!;
  }, [userId]);
  const [rows, setRowsState] = useState<HelpRow[] | null>(last.rows);
  const [status, setStatus] = useState<IntroducerStatus | null>(last.status);
  // The same pairs by contact; null until loaded, and empty when it couldn't be.
  const [wanted, setWantedState] = useState<WantedContact[] | null>(last.wanted);
  const setWanted = useCallback((next: SetStateAction<WantedContact[] | null>) => {
    setWantedState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      last.wanted = value;
      return value;
    });
  }, [last]);
  const setRows = useCallback((next: SetStateAction<HelpRow[] | null>) => {
    setRowsState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      last.rows = value;
      return value;
    });
  }, [last]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // Home works without it: a failure just leaves the section out.
    service.help().then((people) => { last.rows = people; if (live) setRowsState(people); }).catch(() => {});
    service.wanted(3).then((contacts) => { last.wanted = contacts; if (live) setWantedState(contacts); }).catch(() => { if (live) setWantedState((current) => current ?? []); });
    service.status().then((value) => { last.status = value; if (live) setStatus(value); }).catch(() => {});
    return () => { live = false; };
  }, [enabled, service, last]);
  return { rows, setRows, service, status, wanted, setWanted };
}

export type HelpState = ReturnType<typeof useHelpRows>;
