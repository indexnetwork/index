import { createBrowserRouter, Navigate, Outlet, ScrollRestoration } from "react-router";

import { AuthProvider } from "@/contexts/AuthContext";
import { APIProvider } from "@/contexts/APIContext";
import { NotificationProvider } from "@/contexts/NotificationContext";
import { DiscoveryFilterProvider } from "@/contexts/DiscoveryFilterContext";

import ClientWrapper from "@/components/ClientWrapper";
import { RouteErrorBoundary } from "@/components/RouteErrorBoundary";
import { lazyRoute } from "@/lib/lazy-route-recovery";
import { OPPORTUNITY_PAGE } from "@/lib/features";

/**
 * Root layout that wraps all routes with the provider tree and app shell.
 * Mirrors the provider nesting from the original Next.js layout.tsx.
 */
function RootLayout() {
  return (
    <AuthProvider>
      <APIProvider>
        <NotificationProvider>
          <DiscoveryFilterProvider>
            <ClientWrapper>
              <ScrollRestoration />
              <Outlet />
            </ClientWrapper>
          </DiscoveryFilterProvider>
        </NotificationProvider>
      </APIProvider>
    </AuthProvider>
  );
}

/** A conversation alone cannot identify an owner task; use the task index. */
function NegotiationIndexRedirect() {
  return <Navigate to="/negotiations" replace />;
}

// Collapse `//` before the router reads location. A path of `//` is
// protocol-relative to history.pushState/replaceState and throws.
if (typeof window !== "undefined" && window.location.pathname.includes("//")) {
  const pathname = window.location.pathname.replace(/\/{2,}/g, "/") || "/";
  window.history.replaceState(
    window.history.state,
    "",
    pathname + window.location.search + window.location.hash,
  );
}

export const router = createBrowserRouter([
  {
    path: "/connect",
    lazy: lazyRoute("/connect", () => import("@/app/connect/page")),
    errorElement: <RouteErrorBoundary />,
  },
  {
    element: <RootLayout />,
    errorElement: <RouteErrorBoundary />,
    children: [
      {
        path: "/",
        lazy: lazyRoute("/", () => import("@/app/page")),
      },
      {
        path: "/about",
        lazy: lazyRoute("/about", () => import("@/app/about/page")),
      },
      {
        path: "/careers",
        lazy: lazyRoute("/careers", () => import("@/app/careers/page")),
      },
      {
        path: "/hermes",
        lazy: lazyRoute("/hermes", () => import("@/app/hermes/page")),
      },
      {
        path: "/chatgpt",
        lazy: lazyRoute("/chatgpt", () => import("@/app/chatgpt/page")),
      },
      {
        path: "/waitlist",
        element: <Navigate to="/login" replace />,
      },
      {
        path: "/found-in-translation",
        lazy: lazyRoute("/found-in-translation", () => import("@/app/found-in-translation/page")),
      },
      {
        path: "/protocol",
        lazy: lazyRoute("/protocol", () => import("@/app/protocol/page")),
      },
      {
        // Unlisted: reachable only via the token in the path, linked from nowhere.
        // The old contents page is gone; its link was shared, so it opens the overview.
        path: "/9db20a5fbe",
        element: <Navigate to="/9db20a5fbe/overview" replace />,
      },
      {
        path: "/9db20a5fbe/demo",
        lazy: lazyRoute("/9db20a5fbe/demo", () => import("@/app/dataroom-demo/page")),
      },
      {
        path: "/9db20a5fbe/overview",
        lazy: lazyRoute("/9db20a5fbe/overview", () => import("@/app/dataroom-overview/page")),
      },
      {
        path: "/9db20a5fbe/roadmap",
        lazy: lazyRoute("/9db20a5fbe/roadmap", () => import("@/app/roadmap/page")),
      },
      {
        path: "/9db20a5fbe/edge-city-metrics",
        lazy: lazyRoute("/9db20a5fbe/edge-city-metrics", () => import("@/app/edge-city-metrics/page")),
      },
      {
        path: "/for-networks",
        lazy: lazyRoute("/for-networks", () => import("@/app/for-networks/page")),
      },
      {
        // The old organizer overview; links to it were shared, so keep them working.
        path: "/communities",
        element: <Navigate to="/for-networks" replace />,
      },
      {
        path: "/blog",
        lazy: lazyRoute("/blog", () => import("@/app/blog/page")),
      },
      {
        path: "/blog/:slug",
        lazy: lazyRoute("/blog/:slug", () => import("@/app/blog/[slug]/page")),
      },
      {
        path: "/chat",
        lazy: lazyRoute("/chat", () => import("@/app/chat/page")),
      },
      {
        path: "/chat/:conversationId",
        element: <NegotiationIndexRedirect />,
      },
      {
        path: "/negotiations",
        lazy: lazyRoute("/negotiations", () => import("@/app/negotiations/page")),
      },
      {
        path: "/negotiations/:conversationId",
        element: <NegotiationIndexRedirect />,
      },
      {
        path: "/onboarding",
        lazy: lazyRoute("/onboarding", () => import("@/app/onboarding/page")),
      },
      {
        path: "/peers",
        lazy: lazyRoute("/peers", () => import("@/app/peers/page")),
      },
      {
        path: "/peers/:personId",
        lazy: lazyRoute("/peers/:personId", () => import("@/app/peers/page")),
      },
      {
        path: "/intents",
        lazy: lazyRoute("/intents", () => import("@/app/intents/page")),
      },
      {
        path: "/i/new",
        lazy: lazyRoute("/i/new", () => import("@/app/i/new/page")),
      },
      {
        path: "/i/:intentId",
        lazy: lazyRoute("/i/:intentId", () => import("@/app/i/[intentId]/page")),
      },
      {
        path: "/o/:id",
        lazy: lazyRoute("/o/:id", () => import("@/app/o/[id]/page")),
      },
      // Behind a switch: off, these paths fall through to not-found.
      ...(OPPORTUNITY_PAGE ? [
        {
          path: "/o/:id/page",
          lazy: lazyRoute("/o/:id/page", () => import("@/app/o/[id]/page/page")),
        },
        {
          path: "/op/:code",
          lazy: lazyRoute("/op/:code", () => import("@/app/op/[code]/page")),
        },
      ] : []),
      {
        // The Get Index page is gone; its links were shared, so they open sign-in.
        path: "/setup",
        element: <Navigate to="/login" replace />,
      },
      {
        path: "/q/:id",
        lazy: lazyRoute("/q/:id", () => import("@/app/q/[id]/page")),
      },
      {
        path: "/download",
        element: <Navigate to="/login" replace />,
      },
      {
        path: "/l/:code",
        lazy: lazyRoute("/l/:code", () => import("@/app/l/[code]/page")),
      },
      {
        path: "/agents",
        lazy: lazyRoute("/agents", () => import("@/app/agents/page")),
      },
      {
        path: "/agents/:id",
        lazy: lazyRoute("/agents/:id", () => import("@/app/agents/[id]/page")),
      },
      {
        path: "/introduce",
        lazy: lazyRoute("/introduce", () => import("@/app/introduce/page")),
      },
      {
        path: "/networks",
        lazy: lazyRoute("/networks", () => import("@/app/networks/page")),
      },
      {
        // Signed-in only: each person sees their own year in negotiations.
        path: "/wrapped",
        lazy: lazyRoute("/wrapped", () => import("@/app/wrapped/page")),
      },
      {
        path: "/networks/contacts",
        lazy: lazyRoute("/networks/contacts", () => import("@/app/networks/contacts/page")),
      },
      {
        path: "/networks/:id/*",
        lazy: lazyRoute("/networks/:id/*", () => import("@/app/networks/[id]/page")),
      },
      {
        path: "/pages/privacy-policy",
        lazy: lazyRoute("/pages/privacy-policy", () => import("@/app/pages/privacy-policy/page")),
      },
      {
        path: "/pages/terms-of-use",
        lazy: lazyRoute("/pages/terms-of-use", () => import("@/app/pages/terms-of-use/page")),
      },
      {
        path: "/settings",
        lazy: lazyRoute("/settings", () => import("@/app/settings/page")),
      },
      {
        path: "/settings/:tab",
        lazy: lazyRoute("/settings/:tab", () => import("@/app/settings/page")),
      },
      {
        path: "/profile",
        lazy: lazyRoute("/profile", () => import("@/app/profile/page")),
      },
      {
        path: "/profile/edit",
        lazy: lazyRoute("/profile/edit", () => import("@/app/profile/edit/page")),
      },
      {
        path: "/u/:id",
        lazy: lazyRoute("/u/:id", () => import("@/app/u/[id]/page")),
      },
      {
        path: "/u/:id/chat",
        lazy: lazyRoute("/u/:id/chat", () => import("@/app/u/[id]/chat/page")),
      },
      {
        path: "/opportunities/:id/skip",
        lazy: lazyRoute("/opportunities/:id/skip", () => import("@/app/opportunities/[id]/skip/page")),
      },
      {
        path: "/cli-auth",
        lazy: lazyRoute("/cli-auth", () => import("@/app/cli-auth/page")),
      },
      {
        path: "/device",
        lazy: lazyRoute("/device", () => import("@/app/device/page")),
      },
      {
        path: "/login/verify",
        lazy: lazyRoute("/login/verify", () => import("@/app/login/verify/page")),
      },
      {
        path: "/login",
        lazy: lazyRoute("/login", () => import("@/app/login/page")),
      },
      {
        path: "/mcp/consent",
        lazy: lazyRoute("/mcp/consent", () => import("@/app/mcp/consent/page")),
      },
      {
        // index.network/<username> or /<network-link-name>; static routes above win.
        path: "/:handle/*",
        lazy: lazyRoute("/:handle/*", () => import("@/app/handle/page")),
      },
      {
        path: "*",
        lazy: lazyRoute("*", () => import("@/app/not-found")),
      },
    ],
  },
]);
