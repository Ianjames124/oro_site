import type { AppEnv } from "../src/middleware/auth.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { validateAuthSecurity } from "../src/config/authSecurity.ts";

// No operational environment, database connection or provider is used here.
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/not_a_database";
process.env.APP_SECRET = randomBytes(32).toString("hex");
process.env.MAIL_PROVIDER = "none";
const { issueSessionToken, readSessionToken, cookieOptions, sessionLifetime } = await import("../src/services/sessionService.ts");
const { newPasswordSchema } = await import("../src/middleware/validate.ts");
const { sign, base64UrlEncode } = await import("../src/utils/crypto.ts");
const { capabilitiesFor } = await import("../src/services/authorizationService.ts");
const { Hono } = await import("hono");
const { verifyCsrf, issueCsrfToken } = await import("../src/middleware/csrf.ts");
const { errorHandler } = await import("../src/middleware/security.ts");
const { authContext, verifyAdminOtp, resendAdminOtp, verifyPasswordRecovery, register } = await import("../src/http/controllers/authController.ts");
const { assertCanAccessUser, requireAdmin } = await import("../src/middleware/auth.ts");
const config = { production: true, secret: randomBytes(32).toString("hex"), secure: true,
  sameSite: "None", origins: ["https://admin.example.invalid"], ttl: 28800, residentTtl: 2592000, otpMax: 5 };

test("production requires a stable explicit secret, secure cookie, exact HTTPS origins and positive throttle", () => {
  assert.doesNotThrow(() => validateAuthSecurity(config));
  for (const patch of [{ secret: "" }, { secret: "a".repeat(64) }, { secret: "dev-only-secret:" + "a".repeat(40) },
    { secure: false }, { sameSite: "invalid" }, { origins: [] }, { origins: ["*"] },
    { origins: ["http://admin.example.invalid"] }, { origins: ["https://admin.example.invalid/path"] },
    { otpMax: 0 }, { ttl: 0 }, { ttl: 1.5 }, { ttl: 86401 }, { residentTtl: 0 }, { residentTtl: 1.5 }, { residentTtl: 2592001 }]) assert.throws(() => validateAuthSecurity({ ...config, ...patch }));
});
test("new sessions are unique and retain signed scope, expiry, version and HttpOnly cookie", () => {
  const a = issueSessionToken(12, 3), b = issueSessionToken(12, 3);
  assert.notEqual(a, b);
  assert.equal(readSessionToken(a)?.uid, 12);
  assert.equal(readSessionToken(issueSessionToken(12, 3, 600, "status"))?.scope, "status");
  assert.equal(readSessionToken(a + "x"), null);
  assert.equal(readSessionToken(issueSessionToken(12, 3, -1)), null);
  assert.equal(cookieOptions(600).httpOnly, true);
});
test("only a verified resident gets the 30-day session; administrators and unapproved residents keep 8 hours", () => {
  assert.equal(sessionLifetime("resident", "full"), 30 * 24 * 60 * 60);
  assert.equal(sessionLifetime("resident", "status"), 8 * 60 * 60);
  assert.equal(sessionLifetime("admin", "full"), 8 * 60 * 60);
  assert.equal(sessionLifetime("admin", "status"), 8 * 60 * 60);
  const payload = readSessionToken(issueSessionToken(12, 3, sessionLifetime("resident", "full")))!;
  assert.equal(payload.exp - payload.iat, 2592000);
});
test("valid legacy signed cookies remain readable; malformed signed claims fail closed", () => {
  const now = Math.floor(Date.now()/1000);
  const payload = { uid: 12, av: 0, iat: now, exp: now + 60 };
  const token = (patch: object) => { const body = base64UrlEncode(JSON.stringify({ ...payload, ...patch })); return "v1." + body + "." + sign(["v1", body]); };
  assert.equal(readSessionToken(token({}))?.uid, 12);
  for (const patch of [{ uid: 1.5 }, { av: -1 }, { iat: now + 300 }, { exp: now }, { scope: "admin" }, { nonce: "bad" }]) assert.equal(readSessionToken(token(patch)), null);
});
test("password policy accepts 10+ Unicode characters within bcrypt's 72-byte limit", () => {
  for (const value of ["a".repeat(10), "a".repeat(72), "é".repeat(36), "😀".repeat(10)]) assert.equal(newPasswordSchema.safeParse(value).success, true);
  for (const value of ["a".repeat(9), "a".repeat(73), "é".repeat(37), "😀".repeat(5), "😀".repeat(19)]) assert.equal(newPasswordSchema.safeParse(value).success, false);
});
test("account capabilities distinguish pending, suspended, reviewed identity, name-only and missing evidence", () => {
  for (const status of ["pending", "unverified", "rejected", "suspended"]) assert.equal(capabilitiesFor(status, "resident", "full").complaints, false);
  assert.equal(capabilitiesFor("verified", "resident", "full").document_requests, true);
  assert.equal(capabilitiesFor("verified", "resident", "name_only").appointments, false);
  assert.equal(capabilitiesFor("verified", "resident", "name_only").complaints, true);
  assert.equal(capabilitiesFor("verified", "resident", "unavailable").complaints, false);
  assert.equal(capabilitiesFor("verified", "admin", "full").document_requests, false);
});
test("CSRF rejects missing, tampered and cross-browser tokens", async () => {
  const app = new Hono<AppEnv>(); app.onError(errorHandler); app.get("/csrf", c => c.json({ data: { csrf_token: issueCsrfToken(c) } }));
  app.use("/write", verifyCsrf); app.post("/write", c => c.json({ ok: true }));
  const seed = await app.request("/csrf"); const body = await seed.json();
  const cookie = seed.headers.get("set-cookie")!.split(";")[0];
  const token = body.data.csrf_token ?? body.data.token;
  for (const headers of [{}, { Cookie: cookie }, { Cookie: cookie, "X-CSRF-Token": "0".repeat(64) }, { Cookie: "oroconnect_csrf=" + "a".repeat(64), "X-CSRF-Token": token }])
    assert.equal((await app.request("/write", { method: "POST", headers: headers as Record<string, string> })).status, 403);
  assert.equal((await app.request("/write", { method: "POST", headers: { Cookie: cookie, "X-CSRF-Token": token } })).status, 200);
});
test("legacy user-id and email-only auth contracts are rejected before touching the database", async () => {
  const app = new Hono<AppEnv>(); app.onError(errorHandler);
  app.post("/admin-verify", verifyAdminOtp); app.post("/admin-resend", resendAdminOtp); app.post("/recovery", verifyPasswordRecovery); app.post("/register", register);
  for (const [path, body] of [["/admin-verify", { user_id: 1, otp: "123456" }], ["/admin-resend", { user_id: 1 }], ["/recovery", { email: "a@example.invalid", otp: "123456" }]]) {
    assert.equal((await app.request(String(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status, 422);
  }
  assert.equal((await app.request("/register", { method: "POST", body: new FormData() })).status, 422);
});
test("forwarded headers cannot choose rate-limit identity or anonymous session ownership", async () => {
  const app = new Hono<AppEnv>(); app.get("/context", c => c.json(authContext(c)));
  const headers = { Cookie: "oroconnect_csrf=" + "a".repeat(64) };
  const first = await (await app.request("/context", { headers })).json();
  const spoof = await (await app.request("/context", { headers: { ...headers, "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" } })).json();
  assert.deepEqual(first, spoof);
  assert.equal(first.caller, "unattributed");
});
test("resident cannot access admin routes or another resident's resources", async () => {
  const resident = { id: 1, role: "resident", name: "Synthetic", email: "test@example.invalid", verificationStatus: "verified", authVersion: "0" } as const;
  assert.throws(() => assertCanAccessUser(resident, 2));
  assert.doesNotThrow(() => assertCanAccessUser(resident, 1));
  const app = new Hono<AppEnv>(); app.onError(errorHandler); app.use("*", async (c, next) => { c.set("sessionUser", resident); await next(); });
  app.get("/admin", requireAdmin, c => c.json({ ok: true }));
  assert.equal((await app.request("/admin")).status, 403);
});

test("CORS exposes credentials only to the configured exact origin", async () => {
  const { createApp } = await import("../src/app.ts");
  const app = createApp();
  const allowed = await app.request("/csrf-token", { headers: { Origin: "http://localhost:5173" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173");
  assert.equal(allowed.headers.get("access-control-allow-credentials"), "true");
  for (const origin of ["https://evil.example.invalid", "http://localhost:5173.evil.example.invalid", "null"]) {
    const response = await app.request("/csrf-token", { headers: { Origin: origin } });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
});
