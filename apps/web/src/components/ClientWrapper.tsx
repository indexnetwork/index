import { PropsWithChildren, useMemo } from 'react';
import { Navigate, useLocation } from 'react-router';
import { NetworkFilterProvider } from "@/contexts/NetworkFilterContext";
import { NetworksProvider } from "@/contexts/NetworksContext";
import { ConversationProvider } from "@/contexts/ConversationContext";
import { useAuthContext } from "@/contexts/AuthContext";
import { useCompact } from "@/hooks/useCompact";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import MobileTabBar, { isTabRoot } from "@/components/workbench/MobileTabBar";
import ConsentGate from "@/components/ConsentGate";
import NetworkGate, { useHeldAtRequest } from "@/components/NetworkGate";
import { isHandlePath } from "@/lib/handle-route";
import UsernamePrompt from "@/components/UsernamePrompt";
import { firstRunFirst } from "@/services/onboarding";
import { rememberAfterFirstRun } from "@/lib/after-first-run";

import AppFrame from "@/components/intents-home/AppFrame";
import { IntentsDataProvider } from "@/contexts/IntentsDataContext";

const appRoutes = ['/', '/i', '/intents', '/u', '/networks', '/chat', '/negotiations', '/peers', '/settings', '/profile', '/agents', '/onboarding', '/introduce'];
// /l is the chrome-free web invite join; /op is a shared opportunity page.
const bareRoutes = ['/', '/l', '/login', '/download', '/found-in-translation', '/protocol', '/blog', '/about', '/careers', '/hermes', '/pages', '/waitlist', '/9db20a5fbe', '/communities', '/for-networks', '/cli-auth', '/device', '/mcp', '/op'];

/**
 * The app's frame: the rail beside the page on a desktop, the tab bar on a
 * phone. Someone held at the request page gets neither on the pages they can
 * still reach, only the page and a way out.
 */
function AppShell({ framed, onboarding, firstRun, tabBar, children }: PropsWithChildren<{ framed: boolean; onboarding: boolean; /** A first-run step, which carries its own way out. */ firstRun: boolean; tabBar: boolean }>) {
  // First run keeps the frame it is drawn in; it has no rail to show anyway.
  const held = useHeldAtRequest() && !firstRun;
  const { signOut } = useAuthContext();
  const railed = framed && !held;
  return (
    <>
      {/* Outside the workbench, where this link is drawn for the blue desktop. */}
      {held && <button type="button" className="wb-onboarding-out" onClick={() => void signOut()}>sign out</button>}
      <div className={`workbench mac-desktop wb-viewport overflow-hidden flex flex-col${onboarding ? " wb-onboarding" : railed ? "" : " wb-norail"}`}>
        <main className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {railed ? (
            <IntentsDataProvider>
              <AppFrame>{children}</AppFrame>
            </IntentsDataProvider>
          ) : children}
        </main>
        {tabBar && !held && <MobileTabBar />}
      </div>
    </>
  );
}

export default function ClientWrapper({ children }: PropsWithChildren) {
  const { pathname, search } = useLocation();
  const { isAuthenticated, user } = useAuthContext();
  const compact = useCompact();

  const isBareRoute = useMemo(() => {
    // Root is bare (landing) only for guests; authenticated users get the app shell.
    if (pathname === '/') return !isAuthenticated;
    return bareRoutes.some(route =>
      pathname === route || pathname?.startsWith(route + '/')
    );
  }, [pathname, isAuthenticated]);

  const isAppRoute = useMemo(() => {
    return appRoutes.some(route =>
      pathname === route || pathname?.startsWith(route + '/')
    ) || isHandlePath(pathname)
      // An opportunity's page; plain /o/:id stays a bare redirect.
      || /^\/o\/[^/]+\/page$/.test(pathname);
  }, [pathname]);

  const showAppShell = isAppRoute && !isBareRoute;
  // Desktop, signed in: every app page sits beside the intents rail. Onboarding
  // comes before there is anything to put in it.
  const framed = showAppShell && isAuthenticated && !compact && !pathname.startsWith('/onboarding');
  useVisualViewport(showAppShell);

  // A new account goes through first run before any app page, however it got
  // here (a chat link, a network), then comes back to it. Home sends it there
  // itself; a network link that is joining joins first. Someone with an
  // introduction waiting on them answers it first.
  const sendToFirstRun = !isBareRoute && isAuthenticated && firstRunFirst(user)
    && pathname !== '/' && !pathname.startsWith('/onboarding')
    && !(isHandlePath(pathname) && new URLSearchParams(search).get('join') === '1');
  if (sendToFirstRun) {
    rememberAfterFirstRun(pathname + search);
    return <Navigate to="/onboarding" replace />;
  }

  if (isBareRoute) {
    return (
      <NetworksProvider>
        {children}
      </NetworksProvider>
    );
  }

  return (
    <NetworksProvider>
      <NetworkGate>
      <ConversationProvider>
      <NetworkFilterProvider>
          {/* No min-h-screen under the app shell: iOS 100vh is the toolbar-hidden
              height, which made the document scroll the shell under the URL bar. */}
          <div className={`backdrop relative bg-[#FDFDFD] ${showAppShell ? "" : "min-h-screen"}`}>
            {/* Plain style tag: styled-jsx is a Next.js feature and no longer
                transforms after the react-router/Vite migration — `<style jsx>`
                leaked `jsx={true}` onto the DOM element (React non-boolean
                attribute error). The selector is already class-scoped. */}
            <style>{`
              .backdrop:after {
                content: "";
                position: fixed;
                left: 0;
                top: 0;
                bottom: 0;
                right: 0;
                background: url(/noise.jpg);
                opacity: .12;
                pointer-events: none;
                z-index: -1;
              }
            `}</style>

            <ConsentGate>
              <UsernamePrompt />
              {showAppShell ? (
                <AppShell framed={framed} onboarding={pathname.startsWith('/onboarding')} firstRun={pathname.startsWith('/onboarding') || pathname === '/i/new'} tabBar={compact && isAuthenticated && isTabRoot(pathname)}>
                  {children}
                </AppShell>
              ) : (
                <main className="flex flex-col min-h-screen">
                  {children}
                </main>
              )}
            </ConsentGate>
          </div>
      </NetworkFilterProvider>
      </ConversationProvider>
      </NetworkGate>
    </NetworksProvider>
  );
}
