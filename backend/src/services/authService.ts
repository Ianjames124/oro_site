/** Authentication proofs are bound to purpose, account and initiating session. */
import { env } from "../config/env.ts";
import { pool } from "../database/pool.ts";
import { withTransaction, lockByName, isUniqueViolation, type TxClient } from "../database/transaction.ts";
import { AppError, conflict, forbidden, rateLimited, serviceUnavailable, unauthenticated, validationFailed } from "../errors/AppError.ts";
import * as audit from "../repositories/auditRepository.ts";
import * as challenges from "../repositories/authChallengeRepository.ts";
import type { Challenge, Purpose } from "../repositories/authChallengeRepository.ts";
import * as users from "../repositories/userRepository.ts";
import type { PublicUser, UserRow } from "../types/models.ts";
import { emailKey, generateNumericOtp, hashPassword, normalizeEmail, randomPublicId, randomToken, sha256Hex, sign, timingSafeEqual, verifyPassword } from "../utils/crypto.ts";
import { deliverAuthCode } from "./authMail.ts";
import { authBudget } from "./authRateLimit.ts";
import { issueSessionToken, readSessionToken, sessionLifetime } from "./sessionService.ts";
import { publicAccount } from "./authorizationService.ts";

export type AuthContext = { owner: string; caller: string };
export type RegistrationBinding = { registration_challenge_id: string; registration_attempt_id: string };
export type SessionIssue = { token: string; maxAge: number; user: PublicUser };
const OTP_SECONDS = 600;
const RESET_SECONDS = 900;
const MAX_ATTEMPTS = 5;
const expires = (seconds: number) => new Date(Date.now() + seconds * 1000);
const hashOtp = (purpose: Purpose, code: string) => sign(["otp", purpose, code]);
const invalid = () => validationFailed("That proof is not valid. Start again.");
const DUMMY_HASH = "$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6Ttxa.aXK/H8jmaKGr7oAxFUKGljy";

async function issueFor(row: UserRow): Promise<SessionIssue> {
  const scope = row.role === "resident" && row.verification_status !== "verified" ? "status" : "full";
  const maxAge = sessionLifetime(row.role, scope);
  return { token: issueSessionToken(row.id, Number(row.auth_version), maxAge, scope, row.role),
    maxAge, user: await publicAccount(row) };
}
async function issuance(purpose: Purpose, account: string, context: AuthContext) {
  await authBudget(purpose + ":issue", [
    { key: "account:" + account, limit: env.otp.maxRequests },
    { key: "request:" + context.caller, limit: 30 },
  ], env.otp.requestWindowSeconds);
  await authBudget(purpose + ":cooldown", [{ key: account, limit: 1 }], 60);
}
async function verificationBudget(purpose: Purpose, account: string, key: string, context: AuthContext) {
  await authBudget(purpose + ":verify", [
    { key: "account:" + account, limit: 10 }, { key: "challenge:" + key, limit: 10 },
    { key: "request:" + context.caller, limit: 60 },
  ], 900);
}
function bound(row: Challenge | null, owner: string): row is Challenge {
  return !!row && !!row.owner_hash && timingSafeEqual(row.owner_hash, owner) && !row.consumed_at;
}
/** Return expected rejections so failure counters commit before the HTTP error. */
async function checkCode(client: TxClient, purpose: Purpose, row: Challenge, code: string) {
  if (row.expires_at.getTime() <= Date.now() || row.verified_at) return invalid();
  if (row.attempts >= MAX_ATTEMPTS) return rateLimited("Too many incorrect codes. Start again.");
  if (!timingSafeEqual(row.otp_hash, hashOtp(purpose, code))) {
    await challenges.incrementFailure(client, purpose, row.id);
    return invalid();
  }
  return null;
}
function unwrap<T>(result: T | AppError): T { if (result instanceof AppError) throw result; return result; }

export async function generateEmailOtp(email: string, context: AuthContext) {
  const normalized = normalizeEmail(email);
  await issuance("registration", emailKey(normalized), context);
  const attempt = randomToken();
  const code = generateNumericOtp();
  const result = await withTransaction(async client => {
    await lockByName(client, "registration:" + context.owner);
    await client.query("UPDATE registration_email_otps SET consumed_at = now() WHERE owner_hash = $1 AND consumed_at IS NULL", [context.owner]);
    const { rows } = await client.query<{ id: string }>(`INSERT INTO registration_email_otps
      (email, otp_hash, expires_at, attempt_hash, owner_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id::text`,
    [normalized, hashOtp("registration", code), expires(OTP_SECONDS), sha256Hex(attempt), context.owner]);
    return { id: rows[0].id, send: !(await users.emailExists(normalized, client)) };
  });
  if (result.send) await deliverAuthCode(normalized, code, "registration");
  return { sent: true, registration_challenge_id: result.id, registration_attempt_id: attempt,
    expires_in: OTP_SECONDS, retry_after: 60 };
}
function registrationBound(row: Challenge | null, email: string, binding: RegistrationBinding, context: AuthContext): row is Challenge {
  return bound(row, context.owner) && row.email === normalizeEmail(email) && !!row.attempt_hash &&
    timingSafeEqual(row.attempt_hash, sha256Hex(binding.registration_attempt_id));
}
export async function verifyEmailOtp(email: string, code: string, binding: RegistrationBinding, context: AuthContext) {
  await verificationBudget("registration", emailKey(email), binding.registration_challenge_id, context);
  return unwrap(await withTransaction(async client => {
    await lockByName(client, "registration:" + context.owner);
    const row = await challenges.findChallenge(client, "registration", binding.registration_challenge_id);
    if (!registrationBound(row, email, binding, context)) return invalid();
    const error = await checkCode(client, "registration", row, code);
    if (error) return error;
    await client.query("UPDATE registration_email_otps SET verified_at = now() WHERE id = $1", [row.id]);
    return { verified: true as const };
  }));
}
export async function registerResident(input: { name: string; email: string; phoneNumber: string; password: string } & RegistrationBinding, context: AuthContext,
  /** Runs in the same transaction as the account, so evidence and account are created together or not at all. */
  afterCreate?: (client: TxClient, user: UserRow) => Promise<void>) {
  await authBudget("register:complete", [{ key: context.caller, limit: 20 }], 900,
    "Too many registrations were sent from this internet connection. Wait 15 minutes, or use mobile data, and try again.");
  const passwordHash = await hashPassword(input.password);
  try {
    return await withTransaction(async client => {
      await lockByName(client, "registration:" + context.owner);
      const proof = await challenges.findChallenge(client, "registration", input.registration_challenge_id);
      if (!registrationBound(proof, input.email, input, context) || !proof.verified_at || proof.expires_at.getTime() <= Date.now()) throw invalid();
      const row = await users.createUser({ name: input.name, email: normalizeEmail(input.email), phoneNumber: input.phoneNumber,
        passwordHash, role: "resident", verificationStatus: "pending" }, client);
      if (afterCreate) await afterCreate(client, row);
      if (!(await challenges.consumeChallenge(client, "registration", proof.id))) throw invalid();
      await audit.recordAudit(client, "resident_registered", row.id, row.id, { email_verified: true });
      return { user: users.toPublicUser(row) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict("This registration could not be completed. Sign in or use recovery.");
    throw error;
  }
}

export type LoginResult = { outcome: "session"; session: SessionIssue; statusOnly: boolean } |
  { outcome: "admin_otp_required"; challengeId: string; maskedEmail: string; expiresIn: number };
export async function authenticate(input: { email: string; password: string }, context: AuthContext): Promise<LoginResult> {
  const normalized = normalizeEmail(input.email);
  await authBudget("login", [{ key: "account:" + emailKey(normalized), limit: 10 }, { key: "request:" + context.caller, limit: 60 }], 900);
  const row = await users.findByEmail(normalized);
  const matches = await verifyPassword(input.password, row?.password ?? DUMMY_HASH);
  if (!row || !matches) throw unauthenticated("Those sign-in details are not correct.");
  if (row.verification_status === "suspended") throw forbidden("This account has been suspended. Contact the barangay office.");
  if (row.role === "admin") {
    await issuance("admin", String(row.id), context);
    const challenge = randomToken();
    const code = generateNumericOtp();
    await withTransaction(async client => {
      await lockByName(client, "admin:" + row.id);
      const current = await users.findByIdForUpdate(row.id, client);
      if (!current || current.auth_version !== row.auth_version || current.password !== row.password || current.role !== "admin" || current.verification_status === "suspended") throw unauthenticated();
      await client.query("UPDATE admin_login_otps SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [row.id]);
      await client.query(`INSERT INTO admin_login_otps (user_id,otp_hash,expires_at,challenge_hash,owner_hash,auth_version)
        VALUES ($1,$2,$3,$4,$5,$6)`, [row.id, hashOtp("admin", code), expires(OTP_SECONDS), sha256Hex(challenge), context.owner, row.auth_version]);
    });
    const delivered = await deliverAuthCode(row.email, code, "administrator sign-in");
    if (delivered.state !== "accepted") throw serviceUnavailable("Could not send the sign-in code. Please try again shortly.");
    return { outcome: "admin_otp_required", challengeId: challenge, maskedEmail: maskEmail(row.email), expiresIn: OTP_SECONDS };
  }
  return { outcome: "session", session: await issueFor(row), statusOnly: row.verification_status !== "verified" };
}
export function maskEmail(email: string) {
  const [local, domain] = email.split("@");
  return domain ? local.slice(0, 1) + "***@" + domain : "***";
}
async function adminChallenge(challenge: string, context: AuthContext, resend: boolean, code: string) {
  const key = sha256Hex(challenge);
  const hint = await challenges.findChallenge(pool, "admin", key, false);
  const account = String(hint?.user_id ?? key);
  if (resend) await issuance("admin", account, context);
  else await verificationBudget("admin", account, key, context);
  return unwrap(await withTransaction(async client => {
    await lockByName(client, "admin:" + account);
    const row = await challenges.findChallenge(client, "admin", key);
    if (!bound(row, context.owner) || row.expires_at.getTime() <= Date.now() || row.user_id === null) return invalid();
    const user = await users.findByIdForUpdate(row.user_id, client);
    if (!user || user.role !== "admin" || user.verification_status === "suspended" || user.auth_version !== row.auth_version) return invalid();
    if (row.attempts >= MAX_ATTEMPTS) return rateLimited("Too many incorrect codes. Start again.");
    if (resend) {
      while (timingSafeEqual(row.otp_hash, hashOtp("admin", code))) code = generateNumericOtp();
      await client.query("UPDATE admin_login_otps SET otp_hash = $1 WHERE id = $2", [hashOtp("admin", code), row.id]);
    } else {
      const error = await checkCode(client, "admin", row, code);
      if (error) return error;
      if (!(await challenges.consumeChallenge(client, "admin", row.id))) return invalid();
      await audit.recordAudit(client, "admin_login", user.id, user.id, { method: "password_and_email_otp" });
    }
    return { user, code };
  }));
}
export async function resendAdminOtp(challenge: string, context: AuthContext) {
  const code = generateNumericOtp();
  const result = await adminChallenge(challenge, context, true, code);
  const user = result.user;
  const delivered = await deliverAuthCode(user.email, result.code, "administrator sign-in");
  if (delivered.state !== "accepted") throw serviceUnavailable("Could not send the sign-in code. Please try again shortly.");
  return { sent: true, masked_email: maskEmail(user.email), retry_after: 60 };
}
export async function verifyAdminOtp(input: { challengeId: string; code: string }, context: AuthContext) {
  return { session: await issueFor((await adminChallenge(input.challengeId, context, false, input.code)).user) };
}

export async function requestPasswordReset(email: string, context: AuthContext) {
  const normalized = normalizeEmail(email);
  const key = emailKey(normalized);
  await issuance("recovery", key, context);
  const id = randomPublicId();
  const code = generateNumericOtp();
  const send = await withTransaction(async client => {
    await lockByName(client, "recovery:" + key);
    const user = await users.findByEmail(normalized, client);
    const usable = user && user.verification_status !== "suspended";
    await client.query("UPDATE password_reset_otps SET consumed_at = now() WHERE email_key = $1 AND consumed_at IS NULL", [key]);
    await client.query(`INSERT INTO password_reset_otps (id,user_id,email_key,otp_hash,expires_at,owner_hash,auth_version)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, usable ? user.id : null, key, hashOtp("recovery", code), expires(OTP_SECONDS), context.owner, usable ? user.auth_version : null]);
    return !!usable;
  });
  if (send) await deliverAuthCode(normalized, code, "password reset");
  return { sent: true, challenge_id: id, expires_in: OTP_SECONDS, retry_after: 60 };
}
async function recoveryTransaction<T>(id: string, context: AuthContext, work: (client: TxClient, row: Challenge, user: UserRow) => Promise<T | AppError>, code?: string) {
  const hint = await challenges.findChallenge(pool, "recovery", id, false);
  await verificationBudget("recovery", hint?.email_key ?? id, id, context);
  return unwrap(await withTransaction(async client => {
    await lockByName(client, "recovery:" + (hint?.email_key ?? id));
    const row = await challenges.findChallenge(client, "recovery", id);
    if (!bound(row, context.owner)) return invalid();
    // Decoy and real challenges persist identical failed-code counts and errors.
    if (code !== undefined) {
      const error = await checkCode(client, "recovery", row, code);
      if (error) return error;
    }
    const user = row.user_id === null ? null : await users.findByIdForUpdate(row.user_id, client);
    if (!user || user.verification_status === "suspended" || user.auth_version !== row.auth_version) return invalid();
    return work(client, row, user);
  }));
}
export async function verifyPasswordResetOtp(input: { challengeId: string; code: string }, context: AuthContext) {
  return recoveryTransaction(input.challengeId, context, async (client, row) => {
    const token = randomToken();
    await client.query("UPDATE password_reset_otps SET verified_at = now(), reset_token_hash = $1, reset_expires_at = $2 WHERE id = $3", [sha256Hex(token), expires(RESET_SECONDS), row.id]);
    return { reset_token: token, expires_in: RESET_SECONDS };
  }, input.code);
}
export async function resetPassword(input: { challengeId: string; resetToken: string; newPassword: string }, context: AuthContext) {
  const passwordHash = await hashPassword(input.newPassword);
  return recoveryTransaction(input.challengeId, context, async (client, row, user) => {
    if (!row.verified_at || !row.reset_token_hash || !row.reset_expires_at || row.reset_expires_at.getTime() <= Date.now() || !timingSafeEqual(row.reset_token_hash, sha256Hex(input.resetToken))) return invalid();
    if (!(await challenges.consumeChallenge(client, "recovery", row.id))) return invalid();
    await users.updatePassword(user.id, passwordHash, client);
    await audit.recordAudit(client, "password_reset_completed", user.id, user.id, {});
    return { reset: true as const };
  });
}
export async function changePassword(input: { userId: number; currentPassword: string; newPassword: string }) {
  if (input.currentPassword === input.newPassword) throw validationFailed("Choose a new password that is different from your current one.");
  await authBudget("password:change", [{ key: String(input.userId), limit: 10 }], 900);
  const passwordHash = await hashPassword(input.newPassword);
  const row = await withTransaction(async client => {
    const user = await users.findByIdForUpdate(input.userId, client);
    if (!user || user.verification_status === "suspended") throw unauthenticated();
    if (!(await verifyPassword(input.currentPassword, user.password))) throw unauthenticated("Current password is incorrect.");
    await users.updatePassword(user.id, passwordHash, client);
    await audit.recordAudit(client, "password_changed", user.id, user.id, {});
    return (await users.findById(user.id, client))!;
  });
  return { changed: true as const, session: await issueFor(row) };
}
export async function recordLogout(token: string | undefined) {
  const payload = readSessionToken(token);
  if (!payload || !token) return;
  await withTransaction(async client => {
    await client.query("INSERT INTO auth_session_revocations (token_hash,expires_at) VALUES ($1,$2) ON CONFLICT DO NOTHING", [sha256Hex(token), new Date(payload.exp * 1000)]);
    await audit.recordAudit(client, "logout", payload.uid, payload.uid, {});
  });
}
export async function revokeAllSessions(userId: number) {
  await withTransaction(client => users.bumpAuthVersion(userId, client));
}
export async function getAuthenticatedUser(userId: number): Promise<PublicUser | null> {
  const row = await users.findById(userId);
  return row ? publicAccount(row) : null;
}
