import { useEffect, useMemo, useState } from "react";

import { useAuthenticatedAPI } from "@/lib/api";
import { createIntroducerService, type HelpRow, type IntroducerStatus } from "@/services/introducer";

/**
 * People you can help, loaded once for Home. `rows` is null until it has
 * loaded (or when it couldn't). `status` says whether you've connected your
 * contacts yet, which is what the section's starter goes by.
 */
export function useHelpRows(enabled: boolean) {
  const api = useAuthenticatedAPI();
  const service = useMemo(() => createIntroducerService(api), [api]);
  const [rows, setRows] = useState<HelpRow[] | null>(null);
  const [status, setStatus] = useState<IntroducerStatus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // Home works without it: a failure just leaves the section out.
    service.help().then((people) => { if (live) setRows(people); }).catch(() => {});
    service.status().then((value) => { if (live) setStatus(value); }).catch(() => {});
    return () => { live = false; };
  }, [enabled, service]);
  return { rows, setRows, service, status };
}

export type HelpState = ReturnType<typeof useHelpRows>;
