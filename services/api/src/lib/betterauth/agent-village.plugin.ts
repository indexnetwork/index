import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

export interface AgentVillageOptions {
  /** The account service, e.g. https://account.agentvillage.sh. Must match the token's `iss`. */
  issuer: string;
  /** Where the issuer's public keys are. Defaults to `<issuer>/jwks.json` (not under /.well-known/). */
  jwksUrl?: string;
  /** This API's origin. Must match the token's `aud`, so a token made for another service is refused. */
  audience: string;
  /** Runs after each sign-in with the collective ids the token lists right now. */
  onSignIn?: (userId: string, collectiveIds: string[]) => Promise<void>;
}

/** The header type Agent Village puts on assertions for partners. */
const TOKEN_TYPE = "av-assertion+jwt";
/** A token older than this is refused whatever its `exp` says. Agent Village signs them for two minutes. */
const MAX_TOKEN_AGE_S = 120;
/** Allowed clock difference between the issuer and us. */
const CLOCK_TOLERANCE_S = 30;

/**
 * Agent Village sign-in: their control plane exchanges a short token from the
 * Agent Village account service for an Index session, server to server, then
 * creates an API key for the member's agent. There is no browser step.
 *
 * Unlike Bonfires, `sub` is the person's Agent Village account id (stable across
 * collectives) and is the account id here, so a later email change at their end
 * still finds the same Index user. `collectives` lists the collectives the person
 * belongs to now; the caller maps them to networks and never removes any here.
 */
export const agentVillage = (opts: AgentVillageOptions) => {
  const issuer = opts.issuer.replace(/\/+$/, "");
  const keys = createRemoteJWKSet(new URL(opts.jwksUrl || `${issuer}/jwks.json`));
  /** Token ids already used, when no shared store is configured. */
  const used = new Map<string, number>();

  return {
    id: "agent-village",
    endpoints: {
      signInAgentVillage: createAuthEndpoint(
        "/sign-in/agent-village",
        { method: "POST", body: z.object({ token: z.string().min(1) }) },
        async (ctx) => {
          const claims = await jwtVerify(ctx.body.token, keys, {
            issuer,
            audience: opts.audience,
            algorithms: ["ES256"],
            typ: TOKEN_TYPE,
            maxTokenAge: MAX_TOKEN_AGE_S,
            clockTolerance: CLOCK_TOLERANCE_S,
            requiredClaims: ["sub", "exp", "iat", "jti"],
          }).then(
            (verified) => verified.payload,
            () => null,
          );
          if (!claims) throw new APIError("UNAUTHORIZED", { message: "Invalid Agent Village token" });

          const sub = typeof claims.sub === "string" ? claims.sub.trim() : "";
          const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
          if (!sub || !email || claims.email_verified !== true) {
            throw new APIError("UNAUTHORIZED", { message: "Agent Village token has no verified email" });
          }

          const now = Math.floor(Date.now() / 1000);
          const jti = String(claims.jti);
          const ttl = Math.max((claims.exp ?? now) - now, 0) + CLOCK_TOLERANCE_S;
          const store = ctx.context.secondaryStorage;
          if (store) {
            const key = `agent-village:jti:${jti}`;
            if (await store.get(key)) throw new APIError("UNAUTHORIZED", { message: "Agent Village token already used" });
            await store.set(key, "1", ttl);
          } else {
            for (const [id, exp] of used) if (exp < now) used.delete(id);
            if (used.has(jti)) throw new APIError("UNAUTHORIZED", { message: "Agent Village token already used" });
            used.set(jti, now + ttl);
          }

          const collectiveIds = Array.isArray(claims.collectives)
            ? [...new Set(claims.collectives.filter((id): id is string => typeof id === "string" && id.length > 0))]
            : [];
          const name = (typeof claims.name === "string" && claims.name.trim()) || email.split("@")[0];

          const result = await handleOAuthUserInfo(ctx, {
            userInfo: { id: sub, email, name, emailVerified: true },
            account: { providerId: "agent-village", accountId: sub },
            isTrustedProvider: true,
          });
          if (result.error || !result.data) {
            throw new APIError("UNAUTHORIZED", { message: result.error ?? "Agent Village sign-in failed" });
          }

          await opts.onSignIn?.(result.data.user.id, collectiveIds);
          await setSessionCookie(ctx, result.data);
          return ctx.json({ token: result.data.session.token, user: result.data.user });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
};
