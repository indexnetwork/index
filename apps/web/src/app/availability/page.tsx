import { Navigate, useLocation } from "react-router";

/** Bookmarks to the old /availability or /settings/connections pages land in Settings → Access. */
export default function AvailabilityRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/settings/access${search}`} replace />;
}

export const Component = AvailabilityRedirect;
