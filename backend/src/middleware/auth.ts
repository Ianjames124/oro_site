/**
 * Authentication and authorization middleware.
 *
 * Session state is re-validated against the database on every request, not just
 * read from the cookie: `auth_version` must still match, the account must not
 * be suspended, and a resident must still be verified. These are exactly the
 * checks the legacy oroconnect_session_user_id() performed.
 */
import type { MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { env } from "../config/env.ts";
import { forbidden, unauthenticated } from "../errors/AppError.ts";
import * as users from "../repositories/userRepository.ts";
import { pool } from "../database/pool.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { accountCapabilities, type ServiceCapabilities } from "../services/authorizationService.ts";
import { expiredCookieOptions, readSessionToken, sessionLifetime } from "../services/sessionService.ts";
import type { AuthenticatedUser } from "../types/models.ts";

export type AppEnv = {
  Bindings: { trustedPeer?: string };
  Variables: {
    sessionScope: "full" | "status";
    capabilities: ServiceCapabilities;
    /** Present only once requireAuth (or a role guard) has run. */
    user: AuthenticatedUser;
    /** Set by loadSession for every request; null when not signed in. */
    sessionUser: AuthenticatedUser | null;
  };
};

/** Clears a session cookie that no longer corresponds to a usable account. */
function clearSession(c: Parameters<MiddlewareHandler<AppEnv>>[0]): void {
  setCookie(c, env.sessionCookieName, "", expiredCookieOptions());
}

export type ResolvedSession = { user: AuthenticatedUser; scope: "full" | "status"; capabilities: ServiceCapabilities };

/** Who a session cookie belongs to right now. `stale` marks a cookie that was genuine but must no longer be used. */
export async function resolveSession(token: string | undefined): Promise<{ session: ResolvedSession | null; stale: boolean }> {
  const payload = readSessionToken(token);
  if (!payload) return { session: null, stale: false };
  const stale = { session: null, stale: true };

  const row = await users.findById(payload.uid);
  if (!row) return stale;

  // A password change, reset or administrative revocation bumps auth_version,
  // which retires every cookie issued before it.
  if (Number(row.auth_version) !== payload.av || (payload.role !== undefined && payload.role !== row.role)) return stale;

  // The lifetime allowed for this account today is enforced here as well as in the
  // token, so no administrator session can outlive the short limit whatever
  // expiry it carries, and lowering a limit applies to sessions already issued.
  if (payload.iat + sessionLifetime(row.role, payload.scope ?? "full") <= Math.floor(Date.now() / 1000)) return stale;

  // A suspended account loses access at once, without waiting for expiry.
  if (row.verification_status === "suspended") return stale;

  const revoked = await pool.query("SELECT 1 FROM auth_session_revocations WHERE token_hash = $1 AND expires_at > now()", [sha256Hex(token!)]);
  if (revoked.rowCount) return stale;
  const approvedAfterLogin = row.role === "resident" && row.verification_status === "verified" &&
    row.verification_updated_at && Math.floor(row.verification_updated_at.getTime() / 1000) > payload.iat;
  return {
    stale: false,
    session: {
      scope: approvedAfterLogin ? "status" : payload.scope ?? "full",
      capabilities: await accountCapabilities(row),
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        verificationStatus: row.verification_status,
        authVersion: row.auth_version,
      },
    },
  };
}

/**
 * Resolves the caller's session if there is one. Never rejects: routes that
 * require a session use requireAuth, and public routes still benefit from
 * knowing who is calling.
 */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("sessionUser", null);
  c.set("sessionScope", "status");

  const { session, stale } = await resolveSession(getCookie(c, env.sessionCookieName));
  if (stale) clearSession(c);
  if (session) {
    c.set("sessionScope", session.scope);
    c.set("capabilities", session.capabilities);
    c.set("sessionUser", session.user);
  }

  await next();
};

/** Requires any authenticated account. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("sessionUser");
  if (!user) throw unauthenticated();
  c.set("user", user);
  await next();
};

/** Requires an administrator. Barangay staff use the administrator role. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("sessionUser");
  if (!user) throw unauthenticated();
  if (user.role !== "admin") throw forbidden("Administrator access is required.");
  c.set("user", user);
  await next();
};

/**
 * Requires a verified resident. An unverified, pending or rejected resident can
 * still read their own registration status, but cannot transact.
 */
export const requireVerifiedResident: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("sessionUser");
  if (!user) throw unauthenticated();
  if (user.role !== "resident") throw forbidden("This action is available to residents only.");
  if (user.verificationStatus !== "verified") {
    throw forbidden("Your account is still being verified. This action is unavailable until it is approved.");
  }
  if (c.get("sessionScope") !== "full") throw forbidden("Sign in again after approval to use resident services.");
  c.set("user", user);
  await next();
};

/** Service permissions are recomputed from database evidence on every request. */
export function requireCapability(capability: "document_requests" | "appointments" | "complaints"): MiddlewareHandler<AppEnv> {
  return async (c, next) => requireVerifiedResident(c, async () => {
    if (!c.get("capabilities")?.[capability]) throw forbidden("Additional identity verification is required for this service.");
    await next();
  });
}

export function requireServiceAccess(capability: "document_requests" | "appointments" | "complaints"): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.get("sessionUser")?.role === "admin") return requireAdmin(c, next);
    return requireCapability(capability)(c, next);
  };
}

/**
 * Ownership guard for `/<resource>/user/:userId` style routes: a resident may
 * read only their own records, an administrator may read anyone's. Without this
 * the id in the path would be an insecure direct object reference.
 */
export function assertCanAccessUser(caller: AuthenticatedUser, targetUserId: number): void {
  if (caller.role === "admin") return;
  if (caller.id !== targetUserId) throw forbidden("You can only access your own records.");
}
