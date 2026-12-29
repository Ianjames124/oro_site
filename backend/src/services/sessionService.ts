/** Signed cookies retain auth_version invalidation and per-request status checks.
 * New cookies include a nonce, scope and role. Logout records a token hash in
 * auth_session_revocations; existing valid v1 cookies remain readable. */
import { env } from "../config/env.ts";
import { base64UrlDecode, base64UrlEncode, randomToken, sign, timingSafeEqual } from "../utils/crypto.ts";

export type SessionPayload = {
  /** users.id */
  uid: number;
  /** users.auth_version at the time of issue. */
  av: number;
  /** Issued-at, epoch seconds. */
  iat: number;
  /** Expiry, epoch seconds. */
  exp: number;
  nonce?: string;
  scope?: "full" | "status";
  role?: "admin" | "resident";
};

const VERSION = "v1";

/**
 * How long a session may last for this account, in seconds. Only a verified
 * resident gets the long one; everyone else, administrators above all, keeps
 * the short one.
 */
export function sessionLifetime(role: "admin" | "resident", scope: "full" | "status"): number {
  return role === "resident" && scope === "full" ? env.residentSessionTtlSeconds : env.sessionTtlSeconds;
}

/** Produces the signed cookie value for an authenticated account. */
export function issueSessionToken(userId: number, authVersion: number, ttlSeconds = env.sessionTtlSeconds, scope: "full" | "status" = "full", role: "admin" | "resident" = "resident"): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = { uid: userId, av: authVersion, iat: now, exp: now + ttlSeconds, nonce: randomToken(16), scope, role };
  const body = base64UrlEncode(JSON.stringify(payload));
  return `${VERSION}.${body}.${sign([VERSION, body])}`;
}

/**
 * Verifies signature and expiry. Returns null for anything malformed, which the
 * caller treats as "not signed in" — it never throws, so a tampered cookie
 * cannot turn into a 500.
 */
export function readSessionToken(token: string | undefined | null): SessionPayload | null {
  if (!token || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [version, body, signature] = parts;
  if (version !== VERSION) return null;
  if (!timingSafeEqual(signature, sign([version, body]))) return null;

  let payload: SessionPayload;
  try {
    payload = JSON.parse(base64UrlDecode(body)) as SessionPayload;
  } catch {
    return null;
  }

  if (
    typeof payload?.uid !== "number" ||
    typeof payload?.av !== "number" ||
    typeof payload?.exp !== "number" ||
    !Number.isSafeInteger(payload.uid) || payload.uid < 1 ||
    !Number.isSafeInteger(payload.av) || payload.av < 0 ||
    !Number.isSafeInteger(payload.iat) || payload.iat > Math.floor(Date.now() / 1000) + 30 ||
    !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat ||
    (payload.scope !== undefined && payload.scope !== "status" && payload.scope !== "full") ||
    (payload.role !== undefined && payload.role !== "resident" && payload.role !== "admin") ||
    (payload.nonce !== undefined && !/^[a-f0-9]{32}$/.test(payload.nonce))
  ) {
    return null;
  }
  if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/** Cookie attributes shared by the session and CSRF cookies. */
export function cookieOptions(maxAgeSeconds: number) {
  return {
    path: "/",
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: env.cookieSameSite,
    maxAge: maxAgeSeconds,
  } as const;
}

/** Attributes for clearing a cookie. */
export function expiredCookieOptions() {
  return { ...cookieOptions(0), maxAge: 0 } as const;
}
