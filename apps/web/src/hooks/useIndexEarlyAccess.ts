import { useCallback, useEffect, useState } from "react";

import { useNetworks } from "@/contexts/APIContext";
import { log } from "@/lib/logger";
import type { IndexEarlyAccess } from "@/services/networks";

const logger = log.hook.from("useIndexEarlyAccess");

/**
 * Index Early is invite-only: a signed-in person asks for an invite and its
 * owners let them in. This reads where the viewer stands and sends the ask.
 *
 * @param enabled - Read only when it matters: signed in and not already a member.
 * @returns `access` (null until read, or when the read failed), `loaded` once
 *   the read has settled either way, and `request`, which resolves to where
 *   they stand afterwards, or null when it failed.
 */
export function useIndexEarlyAccess(enabled: boolean) {
  const networksService = useNetworks();
  const [access, setAccess] = useState<IndexEarlyAccess | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    networksService.getIndexEarlyAccess()
      .then((res) => { if (active) setAccess(res); })
      .catch((err) => logger.error("Failed to read invite status", { error: err }))
      .finally(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, [enabled, networksService]);

  const request = useCallback(async (): Promise<IndexEarlyAccess | null> => {
    setRequesting(true);
    setFailed(false);
    try {
      const res = await networksService.requestIndexEarlyInvite();
      setAccess(res);
      return res;
    } catch (err) {
      logger.error("Failed to request an invite", { error: err });
      setFailed(true);
      return null;
    } finally {
      setRequesting(false);
    }
  }, [networksService]);

  return { access: enabled ? access : null, loaded: enabled && loaded, requesting, failed, request };
}
