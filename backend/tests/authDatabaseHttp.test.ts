/** Database-backed HTTP contracts and additional adversarial cases; isolated runner only. */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

if (process.env.NODE_ENV !== "test" || !/^br-/.test(process.env.AUTH_TEST_VERIFIED_TARGET ?? "")) {
  test("Database HTTP contracts require a verified isolated target", { skip: "Use scripts/auth-db-tests.mjs" }, () => {});
} else {
  const { pool } = await import("../src/database/pool.ts");
  const auth = await import("../src/services/authService.ts");
  const { createApp } = await import("../src/app.ts");
  const { setAuthTestMailSink } = await import("../src/services/authMail.ts");
  const { hashPassword, sha256Hex, sign, base64UrlEncode } = await import("../src/utils/crypto.ts");
  const { issueSessionToken } = await import("../src/services/sessionService.ts");
  const { publicAccount } = await import("../src/services/authorizationService.ts");
  const users = await import("../src/repositories/userRepository.ts");
  const password = "Synthetic-contract-password-123";
  const mail = new Map<string, string>();
  setAuthTestMailSink(async message => {
    const code = message.text?.match(/\b[0-9]{6}\b/)?.[0];
    assert.ok(code, "Synthetic email contains an OTP");
    mail.set(message.to, code);
    return { state: "accepted", providerResponse: "isolated_test_sink" };
  });
  const email = () => randomBytes(12).toString("hex") + "@phase3.example.invalid";
  const context = () => ({ owner: randomBytes(32).toString("hex"), caller: randomBytes(16).toString("hex") });
  const wrong = (code: string) => code === "000000" ? "111111" : "000000";
  const rejected = (status: number) => (error: unknown) => (error as { status?: number }).status === status;
  async function account(role = "resident", status = "verified") {
    return (await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
      VALUES ('Synthetic HTTP Phase 3',$1,'09170000000',$2,$3,$4) RETURNING *`,
      [email(), await hashPassword(password), role, status])).rows[0];
  }
  async function ageBudgets() {
    await pool.query("UPDATE rate_limit_events SET created_at=created_at-interval '2 hours'");
  }
  async function admin() {
    const user = await account("admin"), ctx = context();
    const login = await auth.authenticate({ email: user.email, password }, ctx);
    assert.equal(login.outcome, "admin_otp_required");
    if (login.outcome !== "admin_otp_required") throw new Error("Expected challenge");
    return { user, ctx, id: login.challengeId, code: mail.get(user.email)! };
  }
  async function registration(ctx = context(), address = email()) {
    const binding = await auth.generateEmailOtp(address, ctx);
    return { ctx, address, binding, code: mail.get(address)! };
  }
  function browser() {
    const app = createApp(), jar = new Map<string, string>(), peer = randomBytes(16).toString("hex");
    let csrf = "";
    async function request(path: string, body?: unknown, csrfOverride?: string) {
      const headers: Record<string, string> = { Origin: "http://localhost:5173", Cookie: [...jar].map(([k,v]) => k + "=" + v).join("; ") };
      if (body !== undefined) { headers["Content-Type"] = "application/json"; headers["X-CSRF-Token"] = csrfOverride ?? csrf; }
      const response = await app.request(path, { method: body === undefined ? "GET" : "POST", headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, { trustedPeer: peer });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(";", 1)[0], equal = pair.indexOf("=");
        const name = pair.slice(0, equal), value = pair.slice(equal + 1);
        if (value) jar.set(name, value); else jar.delete(name);
      }
      const data = await response.json();
      if (path === "/csrf-token" && response.ok) csrf = data.data.csrf_token;
      return { status: response.status, data, headers: response.headers };
    }
    return { request, bootstrap: () => request("/csrf-token"), token: () => jar.get("oroconnect_session") };
  }

  test("Phase 3 isolated PostgreSQL HTTP and adversarial security", async t => {
    try {
      await t.test("concurrent admin and recovery failures persist all five attempts", async () => {
        const a = await admin(), user = await account(), ctx = context();
        const p = await auth.requestPasswordReset(user.email, ctx), code = mail.get(user.email)!;
        for (const flow of [
          { verify: (value: string) => auth.verifyAdminOtp({ challengeId: a.id, code: value }, a.ctx), code: a.code,
            table: "admin_login_otps", column: "challenge_hash", id: sha256Hex(a.id) },
          { verify: (value: string) => auth.verifyPasswordResetOtp({ challengeId: p.challenge_id, code: value }, ctx), code,
            table: "password_reset_otps", column: "id", id: p.challenge_id },
        ]) {
          const results = await Promise.allSettled(Array.from({ length: 5 }, () => flow.verify(wrong(flow.code))));
          assert.equal(results.filter(r => r.status === "rejected").length, 5);
          assert.equal((await pool.query(`SELECT attempts FROM ${flow.table} WHERE ${flow.column}=$1`, [flow.id])).rows[0].attempts, 5);
          await assert.rejects(flow.verify(flow.code), rejected(429));
        }
      });
      await t.test("admin resend enforces cooldown, owner, expiry and consumption", async () => {
        const a = await admin();
        await assert.rejects(auth.resendAdminOtp(a.id, a.ctx), rejected(429));
        await ageBudgets();
        await assert.rejects(auth.resendAdminOtp(a.id, context()), rejected(422));
        assert.ok(mail.get(a.user.email) === a.code, "Unauthorized resend sends no replacement");
        await ageBudgets();
        await pool.query("UPDATE admin_login_otps SET expires_at=now()-interval '1 second' WHERE challenge_hash=$1", [sha256Hex(a.id)]);
        await assert.rejects(auth.resendAdminOtp(a.id, a.ctx), rejected(422));
        const b = await admin();
        await auth.verifyAdminOtp({ challengeId: b.id, code: b.code }, b.ctx);
        await ageBudgets();
        await assert.rejects(auth.resendAdminOtp(b.id, b.ctx), rejected(422));
      });
      await t.test("registration attempt secrets, verified-proof expiry and same-email resend are enforced", async () => {
        const a = await registration();
        await assert.rejects(auth.verifyEmailOtp(a.address, a.code,
          { ...a.binding, registration_attempt_id: randomBytes(32).toString("hex") }, a.ctx), rejected(422));
        await auth.verifyEmailOtp(a.address, a.code, a.binding, a.ctx);
        await pool.query("UPDATE registration_email_otps SET expires_at=now()-interval '1 second' WHERE id=$1", [a.binding.registration_challenge_id]);
        await assert.rejects(auth.registerResident({ name: "Synthetic", email: a.address, phoneNumber: "09170000000", password, ...a.binding }, a.ctx), rejected(422));
        const b = await registration();
        await ageBudgets();
        const replacement = await registration(b.ctx, b.address);
        await assert.rejects(auth.verifyEmailOtp(b.address, b.code, b.binding, b.ctx), rejected(422));
        await auth.verifyEmailOtp(replacement.address, replacement.code, replacement.binding, replacement.ctx);
      });
      await t.test("HTTP admin sign-in requires CSRF and password challenge before issuing a cookie", async () => {
        const user = await account("admin"), owner = browser(), foreign = browser();
        await owner.bootstrap(); await foreign.bootstrap();
        assert.equal((await owner.request("/login", { email: user.email, password }, "0".repeat(64))).status, 403);
        assert.equal((await owner.request("/admin/auth/verify-otp", { user_id: user.id, otp: "000000" })).status, 422);
        assert.equal((await owner.request("/admin/auth/resend-otp", { user_id: user.id })).status, 422);
        const login = await owner.request("/login", { email: user.email, password });
        assert.equal(login.status, 200); assert.equal(login.data.data.otp_required, true);
        assert.ok(!owner.token(), "Password stage creates no session");
        const challenge = login.data.data.challenge_id, otp = mail.get(user.email)!;
        assert.equal((await foreign.request("/admin/auth/verify-otp", { challenge_id: challenge, otp })).status, 422);
        assert.equal((await owner.request("/admin/auth/verify-otp", { challenge_id: challenge, otp: wrong(otp) })).status, 422);
        assert.equal((await pool.query("SELECT attempts FROM admin_login_otps WHERE challenge_hash=$1", [sha256Hex(challenge)])).rows[0].attempts, 1);
        const verified = await owner.request("/admin/auth/verify-otp", { challenge_id: challenge, otp });
        assert.equal(verified.status, 200); assert.equal(verified.data.data.user.role, "admin");
        assert.ok(owner.token(), "Both stages create a session");
        assert.ok(verified.headers.getSetCookie().some(v => v.startsWith("oroconnect_session=") && /HttpOnly/i.test(v) && /SameSite=Lax/i.test(v)));
        assert.ok(verified.headers.getSetCookie().some(v => v.startsWith("oroconnect_session=") && /Max-Age=28800(;|$)/i.test(v)), "Administrators keep 8 hours");
        assert.equal((await owner.request("/me")).status, 200);
        assert.equal((await owner.request("/admin/auth/verify-otp", { challenge_id: challenge, otp })).status, 422);
        const old = owner.token();
        assert.equal((await owner.request("/logout", {})).status, 200); assert.ok(!owner.token());
        assert.equal((await createApp().request("/me", { headers: { Cookie: "oroconnect_session=" + old } })).status, 401);
      });
      await t.test("HTTP registration stays pending and cannot reuse consumed proof", async () => {
        const client = browser(), address = email(); await client.bootstrap();
        const issued = await client.request("/register/email-otp/request", { email: address });
        assert.equal(issued.status, 200);
        const { registration_challenge_id, registration_attempt_id } = issued.data.data;
        const binding = { registration_challenge_id, registration_attempt_id };
        assert.equal((await client.request("/register/email-otp/verify", { email: address, otp: mail.get(address), ...binding })).status, 200);
        const payload = { name: "Synthetic HTTP Resident", email: address, phone_number: "09170000000", password, ...binding };
        const created = await client.request("/register", payload);
        assert.equal(created.status, 201); assert.equal(created.data.data.user.verification_status, "pending");
        assert.equal((await client.request("/register", payload)).status, 422);
        const login = await client.request("/login", { email: address, password });
        assert.equal(login.status, 403); assert.equal(login.data.data.status_only, true);
        assert.equal((await client.request("/registration/status")).status, 200);
        assert.equal((await client.request("/documents/my-requests")).status, 403);
      });
      await t.test("HTTP recovery enforces password policy, owner, one-time proof and old-session invalidation", async () => {
        const user = await account(), owner = browser(), foreign = browser();
        await owner.bootstrap(); await foreign.bootstrap();
        assert.equal((await owner.request("/login", { email: user.email, password })).status, 200);
        const old = owner.token();
        const issued = await owner.request("/password/recovery/request", { email: user.email });
        const decoy = await foreign.request("/password/recovery/request", { email: email() });
        assert.equal(issued.status, 200); assert.equal(decoy.status, 200);
        assert.equal(issued.data.message, decoy.data.message);
        assert.deepEqual(Object.keys(issued.data.data).sort(), Object.keys(decoy.data.data).sort());
        const id = issued.data.data.challenge_id, otp = mail.get(user.email)!;
        const verified = await owner.request("/password/recovery/verify", { challenge_id: id, otp });
        assert.equal(verified.status, 200);
        const token = verified.data.data.reset_token;
        const reset = { challenge_id: id, reset_token: token, password: password + "x", password_confirmation: password + "x" };
        assert.equal((await owner.request("/password/recovery/complete", { ...reset, password: "short", password_confirmation: "short" })).status, 422);
        assert.equal((await owner.request("/password/recovery/complete", { ...reset, password_confirmation: "mismatch" })).status, 422);
        assert.equal((await foreign.request("/password/recovery/complete", reset)).status, 422);
        assert.equal((await owner.request("/password/recovery/complete", reset)).status, 200);
        assert.ok(!owner.token(), "Recovery does not automatically sign in");
        assert.equal((await owner.request("/password/recovery/complete", reset)).status, 422);
        assert.equal((await createApp().request("/me", { headers: { Cookie: "oroconnect_session=" + old } })).status, 401);
        assert.equal((await owner.request("/login", { email: user.email, password })).status, 401);
        assert.equal((await owner.request("/login", { email: user.email, password: password + "x" })).status, 200);
      });
      await t.test("database evidence controls service access, role boundaries and cross-owner reads", async () => {
        const reviewer = await account("admin"), full = await account(), limited = await account(), absent = await account();
        await pool.query("INSERT INTO face_verification_logs(user_id,verification_status,reviewed_by,reviewed_at) VALUES ($1,'manually_approved',$2,now()),($3,'auto_approved',NULL,NULL)", [full.id, reviewer.id, limited.id]);
        const app = createApp();
        const get = (user: typeof full, path: string) => app.request(path, { headers: { Cookie: "oroconnect_session=" + issueSessionToken(user.id, Number(user.auth_version), 3600, "full", user.role) } });
        for (const [user, expected] of [[full, [200,200,200]], [limited, [403,403,200]], [absent, [403,403,403]]] as const) {
          for (const [index, path] of ["/documents/my-requests", "/appointment/user/" + user.id, "/complaint/user/" + user.id].entries())
            assert.equal((await get(user, path)).status, expected[index]);
          assert.equal((await get(user, "/admin/documents/queue")).status, 403);
        }
        assert.equal((await get(full, "/appointment/user/" + limited.id)).status, 403);
        assert.equal((await get(full, "/complaint/user/" + limited.id)).status, 403);
        assert.equal((await get(full, "/verification/status/" + limited.id)).status, 403);
        assert.equal((await get(reviewer, "/admin/documents/queue")).status, 200);
        await pool.query("INSERT INTO face_verification_logs(user_id,verification_status,reviewed_by,reviewed_at) VALUES ($1,'manually_rejected',$2,now())", [full.id, reviewer.id]);
        assert.equal((await publicAccount((await users.findById(full.id))!)).service_capabilities.identity_assurance, "unavailable");
        assert.equal((await get(full, "/documents/my-requests")).status, 403);
        for (const status of ["unverified", "pending", "rejected", "suspended"]) {
          const user = await account("resident", status);
          assert.equal((await get(user, "/documents/my-requests")).status, status === "suspended" ? 401 : 403);
          assert.equal((await get(user, "/registration/status")).status, status === "suspended" ? 401 : 200);
        }
      });
      await t.test("role changes and expired session cookies cannot retain authentication", async () => {
        const user = await account("admin"), app = createApp();
        const token = issueSessionToken(user.id, Number(user.auth_version), 3600, "full", "admin");
        await pool.query("UPDATE users SET role='resident' WHERE id=$1", [user.id]);
        assert.equal((await app.request("/me", { headers: { Cookie: "oroconnect_session=" + token } })).status, 401);
        const expired = issueSessionToken(user.id, Number(user.auth_version), -1, "full", "resident");
        assert.equal((await app.request("/me", { headers: { Cookie: "oroconnect_session=" + expired } })).status, 401);
      });
      await t.test("resident sessions last 30 days, administrators' never pass 8 hours, and every way of ending one still works", async () => {
        const app = createApp(), day = 86400, now = Math.floor(Date.now() / 1000);
        const me = async (token: string) => (await app.request("/me", { headers: { Cookie: "oroconnect_session=" + token } })).status;
        // A correctly signed cookie as it would look some time after sign-in.
        const aged = (user: { id: number; auth_version: number; role: string }, age: number, life: number, scope = "full") => {
          const body = base64UrlEncode(JSON.stringify({ uid: Number(user.id), av: Number(user.auth_version), iat: now - age, exp: now - age + life, nonce: randomBytes(16).toString("hex"), scope, role: user.role }));
          return "v1." + body + "." + sign(["v1", body]);
        };
        const user = await account(), phone = browser();
        await phone.bootstrap();
        const login = await phone.request("/login", { email: user.email, password });
        assert.equal(login.status, 200);
        assert.ok(login.headers.getSetCookie().some(v => v.startsWith("oroconnect_session=") && /HttpOnly/i.test(v) && /Max-Age=2592000(;|$)/i.test(v)));
        const pending = await account("resident", "pending"), waiting = browser();
        await waiting.bootstrap();
        const status = await waiting.request("/login", { email: pending.email, password });
        assert.ok(status.headers.getSetCookie().some(v => v.startsWith("oroconnect_session=") && /Max-Age=28800(;|$)/i.test(v)), "Not verified yet: 8 hours");

        await pool.query("UPDATE users SET verification_updated_at = now() - interval '60 days' WHERE id=$1", [user.id]);
        assert.equal(await me(aged(user, 29 * day, 30 * day)), 200);
        assert.equal(await me(aged(user, 31 * day, 30 * day)), 401);
        assert.equal(await me(aged(user, 31 * day, 90 * day)), 401, "A longer expiry in the cookie does not help");
        const staff = await account("admin");
        assert.equal(await me(aged(staff, 7 * 3600, 8 * 3600)), 200);
        assert.equal(await me(aged(staff, 9 * 3600, 30 * day)), 401, "8 hours apply whatever the cookie says");

        const old = phone.token()!;
        assert.equal((await phone.request("/logout", {})).status, 200);
        assert.equal(await me(old), 401);
        const kept = (await pool.query("SELECT extract(epoch FROM expires_at - now())::int AS left FROM auth_session_revocations WHERE token_hash=$1", [sha256Hex(old)])).rows[0].left;
        assert.ok(kept > 29 * day, "The revocation is kept as long as the cookie could be used");
        const second = aged(user, 10 * day, 30 * day);
        assert.equal(await me(second), 200);
        const changed = await auth.changePassword({ userId: user.id, currentPassword: password, newPassword: password + "x" });
        assert.equal(changed.session.maxAge, 30 * day);
        assert.equal(await me(second), 401);
        assert.equal(await me(changed.session.token), 200);
        await pool.query("UPDATE users SET verification_status='suspended' WHERE id=$1", [user.id]);
        assert.equal(await me(changed.session.token), 401);
      });
    } finally { await pool.end(); }
  });
}
