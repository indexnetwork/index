import { Navigate, useLocation } from "react-router";

/** Bookmarks to the old /availability or /settings/connections pages land on Settings → Access → Integrations. */
export default function AvailabilityRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/settings/access${search}#integrations`} replace />;
}

export const Component = AvailabilityRedirect;
