import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { magicLink, bearer, jwt, deviceAuthorization, mcp } from "better-auth/plugins";
import { apiKey } from "@better-auth/api-key";

import { agentVillage } from "./agent-village.plugin";
import { bonfires } from "./bonfires.plugin";
import { edgeCity } from "./edge-city.plugin";
import { recoverUnclaimedGoogleAccount } from "./google-account-recovery";
import { BOUND_LINK_PARAM, bindLinkToBrowser, browserKeyHashFrom, mayRedeemLink, otherBrowserRedirect } from "./magic-link-browser";
import { mcpConsentSecurity } from "./mcp-consent.plugin";
import { STEWARD_KEY_NAME_PREFIX, isStewardKeyId } from "../steward/steward-key";

export const API_URL =
  process.env.API_URL || `http://localhost:${process.env.PORT || 3001}`;

export const JWT_AUDIENCE = API_URL;

export const WEB_APP_URL = process.env.WEB_APP_URL || 'https://index.network';

/**
 * Browser sign-in runs on the web app's origin, which proxies /api (the web
 * app's VITE_API_SAME_ORIGIN). Flip both together: either alone breaks Google
 * sign-in, because the OAuth state cookie and the callback land on different
 * hosts.
 */
const AUTH_VIA_WEB_APP = process.env.AUTH_VIA_WEB_APP === "true";

/**
 * Refuse a client's key call that touches a steward key: reading, updating or
 * deleting one answers as if it did not exist, and no key may be created or
 * renamed with the steward prefix.
 */
async function refuseStewardKeyAccess(path: string, body: unknown, query: unknown): Promise<void> {
  const fields = { ...(query && typeof query === "object" ? query : {}), ...(body && typeof body === "object" ? body : {}) } as Record<string, unknown>;
  if (typeof fields.name === "string" && fields.name.startsWith(STEWARD_KEY_NAME_PREFIX)) {
    throw new APIError("BAD_REQUEST", { message: "That key name is reserved." });
  }
  const keyId = path === "/api-key/get" ? fields.id : fields.keyId;
  if ((path === "/api-key/get" || path === "/api-key/update" || path === "/api-key/delete") && typeof keyId === "string" && await isStewardKeyId(keyId)) {
    throw new APIError("NOT_FOUND", { message: "API Key not found" });
  }
}

/** The same auth URL on the web app's origin, which proxies /api. */
function onWebApp(url: string): string {
  const target = new URL(url);
  const web = new URL(WEB_APP_URL);
  target.protocol = web.protocol;
  target.host = web.host;
  return target.toString();
}

/** Seconds an emailed sign-in link stays valid. */
const MAGIC_LINK_EXPIRES_IN = 600;

/** In production, only REVIEWER_EMAIL (the plugin-directory test account) may use a password. */
const REVIEWER_EMAIL = process.env.REVIEWER_EMAIL?.trim().toLowerCase();
export const emailPasswordEnabled = process.env.NODE_ENV !== 'production' || !!REVIEWER_EMAIL;

/** Contract for the auth database adapter injected into createAuth. */
export interface AuthDbContract {
  /** Returns a configured adapter object for Better Auth's `database` option. */
  createDrizzleAdapter(): unknown;
}

/**
 * Better Auth's `secondaryStorage` contract — a generic KV used by the
 * library when a backing store is injected.
 */
export interface AuthSecondaryStorage {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Dependencies injected into the Better Auth factory.
 * Keeps this lib module free of direct adapter/infrastructure imports.
 */
export interface AuthDeps {
  authDb: AuthDbContract;
  getTrustedOrigins: (req?: Request) => Promise<string[]> | string[];
  sendMagicLinkEmail: (email: string, url: string) => Promise<void>;
  sendVerificationEmail: (email: string, url: string) => Promise<void>;
  /** Verify a pre-created user only when it has no existing authentication access. */
  verifyUnclaimedGoogleEmail?: (email: string) => Promise<void>;
  /**
   * Optional KV store for Better Auth. When omitted, Better Auth uses its
   * built-in in-memory store.
   */
  secondaryStorage?: AuthSecondaryStorage;
  /** Runs after every successful Edge City sign-in (e.g. network auto-join). */
  onEdgeCitySignIn?: (userId: string) => Promise<void>;
  /** Runs after every successful Bonfires sign-in (e.g. network auto-join). */
  onBonfiresSignIn?: (userId: string) => Promise<void>;
  /** Runs after every successful Agent Village sign-in with the collectives the token lists. */
  onAgentVillageSignIn?: (userId: string, collectiveIds: string[]) => Promise<void>;
  /**
   * Runs after any update to a user whose email is verified, including the
   * one where someone with a profile made for them (a ghost) first signs in,
   * by email link or by Google. Must be idempotent and cheap.
   */
  onVerifiedUserUpdated?: (userId: string) => Promise<void>;
}

/**
 * Creates a configured Better Auth instance.
 * All infrastructure access is provided through `deps` so this module
 * follows the project layering rules (lib receives adapters via injection).
 *
 * @remarks Email/password auth is disabled in production except for
 * REVIEWER_EMAIL — everyone else uses magic link or social OAuth.
 */
export function createAuth(deps: AuthDeps) {
  const { authDb, getTrustedOrigins, sendMagicLinkEmail, secondaryStorage, onEdgeCitySignIn, onBonfiresSignIn, onAgentVillageSignIn, onVerifiedUserUpdated } = deps;

  return betterAuth({
    baseURL: API_URL,
    database: authDb.createDrizzleAdapter(),
    basePath: "/api/auth",
    // Older clients omit errorCallbackURL. Keep OAuth failures on a usable
    // sign-in page instead of the API host's root/error page.
    onAPIError: { errorURL: new URL('/login', WEB_APP_URL).toString() },
    /**
     * Injected via AuthDeps so this lib module stays free of direct adapter
     * imports. Sessions stay in Postgres (`storeSessionInDatabase` below).
     */
    secondaryStorage,
    session: {
      /**
       * Keep sessions in Postgres even when secondaryStorage is configured.
       * Without this, Better Auth silently migrates sessions to Redis on first
       * restart, logging out every existing user.
       */
      storeSessionInDatabase: true,
      /**
       * 30 days rather than the 7-day default. Native devices now hold a
       * session instead of a long-lived API key, and they cache the issued
       * expiry locally to decide whether to send a request at all, so a short
       * window would sign the Mac app out roughly weekly. Revocation is the
       * safety valve: a device can sign itself out and the owner can revoke any
       * device from settings.
       */
      expiresIn: 60 * 60 * 24 * 30,
    },
    rateLimit: {
      enabled: false,
    },
    emailAndPassword: { enabled: emailPasswordEnabled },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // A bound email link is spent only by the browser that asked for it,
        // so a mail scanner clicking it leaves the token for the recipient.
        // MCP clients start at the advertised authorize URL on the API's own
        // host, where a browser may still hold a session from before the
        // switch. Run it on the web app's origin so the current session decides.
        if (AUTH_VIA_WEB_APP && ctx.path === "/mcp/authorize" && ctx.request) {
          const webHost = new URL(WEB_APP_URL).host;
          if (ctx.request.headers.get("x-forwarded-host") !== webHost) throw ctx.redirect(onWebApp(ctx.request.url));
          return;
        }
        if (ctx.path === "/magic-link/verify") {
          if (!(await mayRedeemLink(ctx))) throw ctx.redirect(otherBrowserRedirect(ctx, WEB_APP_URL));
          return;
        }
        // A network steward's key is managed only by switching the steward on
        // and off. Through the owner's key routes it does not exist, and no
        // other key may take its name. Server-side calls (no request) are the
        // steward's own enable, which mints it.
        if (ctx.request && ctx.path.startsWith("/api-key/")) {
          await refuseStewardKeyAccess(ctx.path, ctx.body, ctx.query);
          return;
        }
        if (process.env.NODE_ENV !== 'production') return;
        if (ctx.path !== "/sign-in/email" && ctx.path !== "/sign-up/email") return;
        if (String(ctx.body?.email ?? '').trim().toLowerCase() !== REVIEWER_EMAIL) {
          throw new APIError("FORBIDDEN", { message: "Password sign-in isn't available for this account. Use Google or an email link." });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        // Steward keys never show in the owner's key list.
        if (ctx.path !== "/api-key/list" || !ctx.request) return;
        const returned = ctx.context.returned as { _flag?: string; body?: unknown } | Record<string, unknown> | undefined;
        const body = (returned && "_flag" in returned && returned._flag === "json" ? returned.body : returned) as { apiKeys?: Array<{ name?: string | null }>; total?: number } | undefined;
        if (!body || !Array.isArray(body.apiKeys)) return;
        const apiKeys = body.apiKeys.filter((key) => !(typeof key.name === "string" && key.name.startsWith(STEWARD_KEY_NAME_PREFIX)));
        const hidden = body.apiKeys.length - apiKeys.length;
        if (hidden === 0) return;
        return ctx.json({ ...body, apiKeys, ...(typeof body.total === "number" ? { total: body.total - hidden } : {}) });
      }),
    },
    databaseHooks: {
      user: {
        update: {
          // Sign-in verifies a ghost's email through an update, by email link
          // and by Google alike; this is the one place that sees both.
          after: async (user) => {
            if (!onVerifiedUserUpdated || !user.emailVerified) return;
            // Never fails the sign-in; the callback logs its own errors.
            await onVerifiedUserUpdated(user.id).catch(() => {});
          },
        },
      },
    },
    emailVerification: {
      expiresIn: 3600,
      sendOnSignUp: false,
      sendOnSignIn: false,
      sendVerificationEmail: async ({ user, url }) => {
        await deps.sendVerificationEmail(user.email, AUTH_VIA_WEB_APP ? onWebApp(url) : url);
      },
    },
    user: {
      changeEmail: { enabled: true, updateEmailWithoutVerification: false },
      fields: {
        image: "avatar",
      },
    },
    socialProviders: {
      ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: process.env.GOOGLE_CLIENT_ID,
              clientSecret: process.env.GOOGLE_CLIENT_SECRET,
              // Google has authenticated this profile. Allow an unused domain
              // user to complete first sign-in without weakening account linking
              // for users who already have credentials or sessions.
              mapProfileToUser: async (profile) => {
                await recoverUnclaimedGoogleAccount(profile, {
                  production: process.env.NODE_ENV === 'production',
                  reviewerEmail: REVIEWER_EMAIL,
                  verifyUnclaimedEmail: deps.verifyUnclaimedGoogleEmail,
                });
                return {};
              },
              // Ask for a refresh token. Google access tokens last an hour, and
              // the contacts sync reads Google again long after sign-in.
              accessType: "offline",
              // Return through the web app so the session cookie lands there.
              ...(AUTH_VIA_WEB_APP
                ? { redirectURI: `${WEB_APP_URL}/api/auth/callback/google` }
                : {}),
            },
          }
        : {}),
    },
    trustedOrigins: getTrustedOrigins,
    plugins: [
      magicLink({
        sendMagicLink: async ({ email, url, token, metadata }, ctx) => {
          const browserKeyHash = browserKeyHashFrom(metadata);
          if (browserKeyHash && ctx) {
            await bindLinkToBrowser(ctx, token, browserKeyHash, MAGIC_LINK_EXPIRES_IN);
            const bound = new URL(url);
            bound.searchParams.set(BOUND_LINK_PARAM, "1");
            url = bound.toString();
          }
          await sendMagicLinkEmail(email, url);
        },
        expiresIn: MAGIC_LINK_EXPIRES_IN,
      }),
      bearer(),
      // A key names a user and nothing else. `enableSessionForAPIKeys` stays at
      // its default of off, so create/list/delete need the owner's own session:
      // a leaked key acts as the user in the product but cannot mint a
      // successor. The plugin's own throttle is disabled — it defaults to 10
      // requests per key per day. Names fit `steward:<network uuid>` (44
      // characters); the plugin's default cap is 32.
      apiKey({
        defaultKeyLength: 64,
        maximumNameLength: 64,
        rateLimit: { enabled: false },
      }),
      // Native clients (Mac app, CLI, Hermes) sign in as devices, each holding
      // its own session rather than a shared long-lived key. Local clients can
      // complete via `/cli-auth` loopback redirect; remote/web clients use the
      // standard RFC 8628 device flow via `/device` with explicit approval.
      // `schema: {}` is required, not decorative: the plugin's option parser
      // declares `schema` without `.optional()`, so omitting it fails at boot.
      deviceAuthorization({
        expiresIn: "5m",
        interval: "1s",
        verificationUri: `${WEB_APP_URL}/device`,
        schema: {},
      }),
      // MCP clients discover this provider from the server URL. Every grant
      // needs approval; the companion plugin forces consent and protects both
      // the consent endpoint and the token exchange server-side.
      mcpConsentSecurity(WEB_APP_URL),
      mcp({
        loginPage: `${WEB_APP_URL}/login`,
        resource: `${API_URL}/mcp`,
        oidcConfig: {
          loginPage: `${WEB_APP_URL}/login`,
          consentPage: `${WEB_APP_URL}/mcp/consent`,
        },
      }),
      jwt({
        jwt: {
          issuer: API_URL,
          audience: JWT_AUDIENCE,
          expirationTime: "1h",
          definePayload: ({ user }) => ({
            id: user.id,
            email: user.email,
            name: user.name,
          }),
        },
      }),
      ...(process.env.EDGEOS_TENANT_ID
        ? [
            edgeCity({
              apiBase: process.env.EDGEOS_API_BASE || "https://api.edgeos.world/api/v1",
              tenantId: process.env.EDGEOS_TENANT_ID,
              onSignIn: onEdgeCitySignIn,
            }),
          ]
        : []),
      ...(process.env.BONFIRES_ISSUER
        ? [
            bonfires({
              issuer: process.env.BONFIRES_ISSUER,
              jwksUrl: process.env.BONFIRES_JWKS_URL,
              audience: API_URL,
              onSignIn: onBonfiresSignIn,
            }),
          ]
        : []),
      ...(process.env.AGENT_VILLAGE_ISSUER
        ? [
            agentVillage({
              issuer: process.env.AGENT_VILLAGE_ISSUER,
              jwksUrl: process.env.AGENT_VILLAGE_JWKS_URL,
              audience: API_URL,
              onSignIn: onAgentVillageSignIn,
            }),
          ]
        : []),
    ],
    advanced: {
      // Cookie attributes must match the scheme the API is actually served on.
      // `SameSite=None` requires `Secure`, and browsers drop Secure cookies set
      // over plain http — Chrome carves out localhost, Firefox does not, so an
      // unconditional `secure: true` makes local email/password login succeed
      // server-side while the browser silently discards the session cookie.
      defaultCookieAttributes: API_URL.startsWith("https")
        ? { sameSite: "none", secure: true }
        : { sameSite: "lax", secure: false },
      database: {
        generateId: () => crypto.randomUUID(),
      },
    },
  });
}
