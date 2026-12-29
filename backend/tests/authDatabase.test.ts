/** Real PostgreSQL tests: run only through scripts/auth-db-tests.mjs. */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

if (process.env.NODE_ENV !== "test" || !/^br-/.test(process.env.AUTH_TEST_VERIFIED_TARGET ?? "")) {
  test("Phase 3 database security requires an approved isolated target", { skip: "Run scripts/auth-db-tests.mjs after target verification" }, () => {});
} else {
const { pool } = await import("../src/database/pool.ts");
const auth = await import("../src/services/authService.ts");
const { setAuthTestMailSink } = await import("../src/services/authMail.ts");
const { sign, hashPassword, sha256Hex } = await import("../src/utils/crypto.ts");
const { readSessionToken, issueSessionToken } = await import("../src/services/sessionService.ts");
const { createApp } = await import("../src/app.ts");
const { authBudget } = await import("../src/services/authRateLimit.ts");
const { withTransaction } = await import("../src/database/transaction.ts");
const { publicAccount } = await import("../src/services/authorizationService.ts");
const users = await import("../src/repositories/userRepository.ts");
const mail = new Map<string, string>();
setAuthTestMailSink(async message => {
  const code = message.text?.match(/\b[0-9]{6}\b/)?.[0];
  assert.ok(code, "Test email has a code"); mail.set(message.to, code);
  return { state: "accepted", providerResponse: "isolated_test_sink" };
});
const password = "Synthetic-only-password-123";
const context = () => ({ owner: randomBytes(32).toString("hex"), caller: randomBytes(16).toString("hex") });
const email = () => randomBytes(12).toString("hex") + "@phase3.example.invalid";
async function account(role = "resident", status = "verified") {
  const address = email();
  const { rows } = await pool.query(`INSERT INTO users (name,email,phone_number,password,role,verification_status)
    VALUES ('Synthetic Phase 3',$1,'09170000000',$2,$3,$4) RETURNING *`, [address, await hashPassword(password), role, status]);
  return rows[0];
}
async function registration() {
  const address = email(), ctx = context();
  const binding = await auth.generateEmailOtp(address, ctx);
  return { address, ctx, binding, code: mail.get(address)! };
}
async function admin() {
  const user = await account("admin"), ctx = context();
  const result = await auth.authenticate({ email: user.email, password }, ctx);
  assert.equal(result.outcome, "admin_otp_required");
  if (result.outcome !== "admin_otp_required") throw new Error("Challenge required");
  return { user, ctx, id: result.challengeId, code: mail.get(user.email)! };
}
async function recovery() {
  const user = await account(), ctx = context();
  const issue = await auth.requestPasswordReset(user.email, ctx);
  return { user, ctx, id: issue.challenge_id, code: mail.get(user.email)! };
}
const wrong = (code: string) => code === "000000" ? "111111" : "000000";
async function failureCount(table: string, id: string, adminLookup = false) {
  const { rows } = await pool.query(`SELECT attempts FROM ${table} WHERE ${adminLookup ? "challenge_hash" : "id"} = $1`, [adminLookup ? sha256Hex(id) : id]);
  return rows[0].attempts;
}
// Time passage is represented by aging synthetic rows, never by weakening limits.
async function ageBudgets() { await pool.query("UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'"); }

test("Phase 3 isolated PostgreSQL security", async t => {
  try {
    await t.test("all three flows persist wrong-code attempts and reject the sixth code", async () => {
      const r = await registration(), a = await admin(), p = await recovery();
      const flows = [
        { table: "registration_email_otps", id: r.binding.registration_challenge_id, admin: false, code: r.code, verify: (code: string) => auth.verifyEmailOtp(r.address, code, r.binding, r.ctx) },
        { table: "admin_login_otps", id: a.id, admin: true, code: a.code, verify: (code: string) => auth.verifyAdminOtp({ challengeId: a.id, code }, a.ctx) },
        { table: "password_reset_otps", id: p.id, admin: false, code: p.code, verify: (code: string) => auth.verifyPasswordResetOtp({ challengeId: p.id, code }, p.ctx) },
      ];
      for (const flow of flows) {
        for (let i = 1; i <= 5; i++) {
          await assert.rejects(flow.verify(wrong(flow.code)));
          assert.equal(await failureCount(flow.table, flow.id, flow.admin), i);
        }
        await assert.rejects(flow.verify(flow.code));
        assert.equal(await failureCount(flow.table, flow.id, flow.admin), 5);
      }
    });
    await t.test("concurrent wrong registration submissions persist every rejected attempt", async () => {
      const r = await registration();
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => auth.verifyEmailOtp(r.address, wrong(r.code), r.binding, r.ctx)));
      assert.equal(results.filter(r => r.status === "rejected").length, 5);
      assert.equal(await failureCount("registration_email_otps", r.binding.registration_challenge_id), 5);
    });
    await t.test("admin challenge requires password, account, owner, credential version and one-time consumption", async () => {
      const a = await admin();
      await assert.rejects(auth.authenticate({ email: a.user.email, password: "Wrong password" }, context()));
      await assert.rejects(auth.verifyAdminOtp({ challengeId: a.id, code: a.code }, context()));
      await assert.rejects(auth.resendAdminOtp(randomBytes(32).toString("hex"), a.ctx));
      const b = await admin();
      await assert.rejects(auth.verifyAdminOtp({ challengeId: b.id, code: a.code }, a.ctx));
      const results = await Promise.allSettled([1, 2].map(() => auth.verifyAdminOtp({ challengeId: a.id, code: a.code }, a.ctx)));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      await assert.rejects(auth.verifyAdminOtp({ challengeId: a.id, code: a.code }, a.ctx));
      await users.bumpAuthVersion(b.user.id);
      await assert.rejects(auth.verifyAdminOtp({ challengeId: b.id, code: b.code }, b.ctx));
    });
    await t.test("admin resend preserves failed-attempt count and fixed expiry", async () => {
      const a = await admin();
      await assert.rejects(auth.verifyAdminOtp({ challengeId: a.id, code: wrong(a.code) }, a.ctx));
      const before = (await pool.query("SELECT expires_at FROM admin_login_otps WHERE challenge_hash=$1", [sha256Hex(a.id)])).rows[0].expires_at;
      await ageBudgets();
      await auth.resendAdminOtp(a.id, a.ctx);
      assert.equal(await failureCount("admin_login_otps", a.id, true), 1);
      const after = (await pool.query("SELECT expires_at FROM admin_login_otps WHERE challenge_hash=$1", [sha256Hex(a.id)])).rows[0].expires_at;
      assert.equal(after.getTime(), before.getTime());
      assert.notEqual(mail.get(a.user.email), a.code);
      await assert.rejects(auth.verifyAdminOtp({ challengeId: a.id, code: a.code }, a.ctx));
    });
    await t.test("registration rejects another owner, changed email, expired and replayed proofs", async () => {
      const r = await registration();
      await assert.rejects(auth.verifyEmailOtp(r.address, r.code, r.binding, context()));
      await assert.rejects(auth.verifyEmailOtp(email(), r.code, r.binding, r.ctx));
      await auth.verifyEmailOtp(r.address, r.code, r.binding, r.ctx);
      await assert.rejects(auth.verifyEmailOtp(r.address, r.code, r.binding, r.ctx));
      const results = await Promise.allSettled([1, 2].map(() => auth.registerResident({ name: "Synthetic", email: r.address, phoneNumber: "09170000000", password, ...r.binding }, r.ctx)));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      assert.equal((await users.findByEmail(r.address))?.verification_status, "pending");
    });
    await t.test("resend and changed email invalidate previously verified registration proof", async () => {
      const r = await registration();
      await auth.verifyEmailOtp(r.address, r.code, r.binding, r.ctx);
      await auth.generateEmailOtp(email(), r.ctx);
      await assert.rejects(auth.registerResident({ name: "Synthetic", email: r.address, phoneNumber: "09170000000", password, ...r.binding }, r.ctx));
    });
    await t.test("expired codes are rejected in all flows", async () => {
      const r = await registration(), a = await admin(), p = await recovery();
      await pool.query("UPDATE registration_email_otps SET expires_at=now()-interval '1 second' WHERE id=$1", [r.binding.registration_challenge_id]);
      await pool.query("UPDATE admin_login_otps SET expires_at=now()-interval '1 second' WHERE challenge_hash=$1", [sha256Hex(a.id)]);
      await pool.query("UPDATE password_reset_otps SET expires_at=now()-interval '1 second' WHERE id=$1", [p.id]);
      await assert.rejects(auth.verifyEmailOtp(r.address, r.code, r.binding, r.ctx));
      await assert.rejects(auth.verifyAdminOtp({ challengeId: a.id, code: a.code }, a.ctx));
      await assert.rejects(auth.verifyPasswordResetOtp({ challengeId: p.id, code: p.code }, p.ctx));
    });
    await t.test("recovery proof is single-use and resets password plus auth version atomically", async () => {
      const p = await recovery();
      await assert.rejects(auth.verifyPasswordResetOtp({ challengeId: p.id, code: p.code }, context()));
      const results = await Promise.allSettled([1, 2].map(() => auth.verifyPasswordResetOtp({ challengeId: p.id, code: p.code }, p.ctx)));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      const proof = results.find(r => r.status === "fulfilled") as PromiseFulfilledResult<{ reset_token: string }>;
      await assert.rejects(auth.resetPassword({ challengeId: p.id, resetToken: proof.value.reset_token, newPassword: password + "x" }, context()));
      const completed = await Promise.allSettled([1, 2].map(() => auth.resetPassword({ challengeId: p.id, resetToken: proof.value.reset_token, newPassword: password + "x" }, p.ctx)));
      assert.equal(completed.filter(r => r.status === "fulfilled").length, 1);
      const changed = await users.findById(p.user.id);
      assert.equal(Number(changed?.auth_version), Number(p.user.auth_version) + 1);
      assert.notEqual(changed?.password, p.user.password);
    });
    await t.test("unknown and existing recovery accounts return identical wrong-code errors and limits", async () => {
      const p = await recovery(), ctx = context();
      const unknown = await auth.requestPasswordReset(email(), ctx);
      await pool.query("UPDATE password_reset_otps SET otp_hash=$1 WHERE id=$2", [sign(["otp", "recovery", "654321"]), unknown.challenge_id]);
      for (let i = 0; i < 6; i++) {
        const rejection = (error: unknown) => ({ status: (error as { status: number }).status, message: (error as Error).message });
        const real = await auth.verifyPasswordResetOtp({ challengeId: p.id, code: wrong(p.code) }, p.ctx).catch(rejection);
        const decoy = await auth.verifyPasswordResetOtp({ challengeId: unknown.challenge_id, code: "000000" }, ctx).catch(rejection);
        assert.deepEqual(real, decoy);
      }
      assert.equal(await failureCount("password_reset_otps", unknown.challenge_id), 5);
    });
    await t.test("generic recovery response, expired reset proof, resend and auth-version invalidation", async () => {
      const empty = await auth.requestPasswordReset(email(), context());
      assert.match(empty.challenge_id, /^[a-f0-9]{32}$/);
      const p = await recovery();
      const proof = await auth.verifyPasswordResetOtp({ challengeId: p.id, code: p.code }, p.ctx);
      await pool.query("UPDATE password_reset_otps SET reset_expires_at=now()-interval '1 second' WHERE id=$1", [p.id]);
      await assert.rejects(auth.resetPassword({ challengeId: p.id, resetToken: proof.reset_token, newPassword: password + "x" }, p.ctx));
      const q = await recovery();
      await users.bumpAuthVersion(q.user.id);
      await assert.rejects(auth.verifyPasswordResetOtp({ challengeId: q.id, code: q.code }, q.ctx));
      await ageBudgets();
      await auth.requestPasswordReset(p.user.email, p.ctx);
      await assert.rejects(auth.verifyPasswordResetOtp({ challengeId: p.id, code: p.code }, p.ctx));
    });
    await t.test("concurrent budget requests cannot overrun the configured maximum; denial persists", async () => {
      const key = randomBytes(16).toString("hex");
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => authBudget("synthetic-concurrency", [{ key, limit: 3 }], 900)));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 3);
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM rate_limit_events WHERE scope='synthetic-concurrency' AND subject_key=$1", [sign(["rate", "synthetic-concurrency", key])]);
      assert.equal(rows[0].n, 10);
    });
    await t.test("logout revokes only its token; suspension and password change invalidate old sessions", async () => {
      const user = await account(), app = createApp();
      const a = issueSessionToken(user.id, Number(user.auth_version)), b = issueSessionToken(user.id, Number(user.auth_version));
      const me = (token: string) => app.request('/me', { headers: { Cookie: 'oroconnect_session=' + token } });
      assert.equal((await me(a)).status, 200);
      await auth.recordLogout(a);
      assert.equal((await me(a)).status, 401); assert.equal((await me(b)).status, 200);
      const changed = await auth.changePassword({ userId: user.id, currentPassword: password, newPassword: password + "x" });
      assert.equal((await me(b)).status, 401); assert.equal((await me(changed.session.token)).status, 200);
      await pool.query("UPDATE users SET verification_status='suspended' WHERE id=$1", [user.id]);
      assert.equal((await me(changed.session.token)).status, 401);
      assert.ok(readSessionToken(changed.session.token));
    });
    await t.test("pending scope stays restricted after approval, and missing assurance grants no services", async () => {
      const user = await account("resident", "pending"), ctx = context(), app = createApp();
      const result = await auth.authenticate({ email: user.email, password }, ctx);
      assert.equal(result.outcome, "session"); if (result.outcome !== "session") throw new Error("Expected restricted session");
      const headers = { Cookie: 'oroconnect_session=' + result.session.token };
      assert.equal((await app.request('/registration/status', { headers })).status, 200);
      assert.equal((await app.request('/me', { headers })).status, 403);
      await pool.query("UPDATE users SET verification_status='verified' WHERE id=$1", [user.id]);
      assert.equal((await app.request('/me', { headers })).status, 403);
      assert.equal((await app.request('/appointment/availability', { headers })).status, 403);
      const dto = await publicAccount((await users.findById(user.id))!);
      assert.equal(dto.service_capabilities.document_requests, false);
    });
    await t.test("unexpected transaction errors still roll back security writes", async () => {
      const key = randomBytes(16).toString("hex");
      await assert.rejects(withTransaction(async client => {
        await client.query("INSERT INTO rate_limit_events(scope,subject_key) VALUES ('rollback-test',$1)", [key]);
        throw new Error("Synthetic transaction failure");
      }));
      assert.equal((await pool.query("SELECT 1 FROM rate_limit_events WHERE scope='rollback-test' AND subject_key=$1", [key])).rowCount, 0);
    });
  } finally { await pool.end(); }
});

}
