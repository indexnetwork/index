import { Navigate, useLocation } from "react-router";

/** Bookmarks to the old /availability or /settings/connections pages land on Settings → Access → Availability. */
export default function AvailabilityRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/settings/access${search}#availability`} replace />;
}

export const Component = AvailabilityRedirect;
