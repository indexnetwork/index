import { Navigate, useLocation } from "react-router";

/** Bookmarks to the old /availability page land in Settings → Connections. */
export default function AvailabilityRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/settings/connections${search}`} replace />;
}

export const Component = AvailabilityRedirect;
