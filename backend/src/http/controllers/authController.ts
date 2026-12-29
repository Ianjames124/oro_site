import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { env } from "../../config/env.ts";
import { csrfInvalid, unauthenticated, validationFailed } from "../../errors/AppError.ts";
import { cookieOptions, expiredCookieOptions } from "../../services/sessionService.ts";
import * as auth from "../../services/authService.ts";
import { closeSession } from "../../services/importFile/sessions.ts";
import { emailSchema, newPasswordSchema, otpSchema, parseBody, phoneSchema, z } from "../../middleware/validate.ts";
import { created, failure, ok, okEmpty } from "../respond.ts";
import type { AppEnv } from "../../middleware/auth.ts";
import { sign } from "../../utils/crypto.ts";
import { randomUUID } from "node:crypto";
import { SUPPORTED_ID_TYPES, type SupportedIdType } from "../../config/constants.ts";
import { MAX_READ_TEXT, READ_SOURCES, readId, type IdReading } from "../../services/idReader.ts";
import * as storage from "../../services/storageService.ts";
import * as verificationService from "../../services/verificationService.ts";
import * as verificationCodes from "../../services/verificationCodeService.ts";

export function authContext(c: Context<AppEnv>): auth.AuthContext {
  const seed = getCookie(c, env.csrfCookieName);
  if (!seed || !/^[a-f0-9]{64}$/.test(seed)) throw csrfInvalid("Refresh the security token.");
  // Forwarded headers are untrusted here. Only the server adapter supplies the caller (config/clientAddress.ts).
  return { owner: sign(["auth-owner", seed]), caller: c.env?.trustedPeer ?? "unattributed" };
}
const opaque = z.string().regex(/^[a-f0-9]{64}$/);
const registrationId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const binding = { registration_challenge_id: registrationId, registration_attempt_id: opaque };
const registrationOtpSchema = z.object({ email: emailSchema, registration_challenge_id: registrationId.optional(), registration_attempt_id: opaque.optional() }).strict();
export async function requestRegistrationOtp(c: Context<AppEnv>) {
  const body = await parseBody(c, registrationOtpSchema);
  return ok(c, await auth.generateEmailOtp(body.email, authContext(c)), "If that email address can receive mail, a verification code is on its way.");
}
export async function verifyRegistrationOtp(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ email: emailSchema, otp: otpSchema, ...binding }).strict());
  return ok(c, await auth.verifyEmailOtp(body.email, body.otp, body, authContext(c)), "Email address verified.");
}
const registerSchema = z.object({ name: z.string().trim().min(1).max(120), email: emailSchema, phone_number: phoneSchema, password: newPasswordSchema, ...binding }).strict();
const optionalText = (max: number) => z.string().trim().max(max).transform(v => v === "" ? null : v).nullable().optional();
const multipartRegisterSchema = z.object({
  name: z.string().trim().min(1).max(120),
  first_name: z.string().trim().min(1).max(100),
  middle_name: optionalText(100),
  last_name: z.string().trim().min(1).max(100),
  suffix: optionalText(20),
  email: emailSchema,
  phone_number: phoneSchema,
  password: newPasswordSchema,
  id_type: z.enum(SUPPORTED_ID_TYPES, { message: "Choose a National ID, driver's licence or postal ID." }),
  id_number: optionalText(100),
  birthdate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD.")
    .refine(v => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v), "Enter a real date.")
    .refine(v => v <= new Date().toISOString().slice(0, 10), "Birthdate cannot be in the future.")
    .or(z.literal("").transform(() => null)).nullable().optional(),
  place_of_birth: optionalText(150),
  gender: optionalText(20),
  house_no: optionalText(50),
  address: optionalText(500),
  purok: optionalText(100),
  /** What the phone read from the ID. The server reads it again itself, so a bad one is ignored, never a reason to refuse. */
  id_reading: z.string().max(MAX_READ_TEXT * 2).optional(),
  /** Optional barangay-issued code (docs/OPTION_B_PLAN.md). Format is checked by the service, never by rejecting the registration. */
  verification_code: z.string().trim().max(64).optional(),
  ...binding,
}).strip();

/** Reads the ID again from the same text, so staff never see fields that the phone claimed were on the card. */
function submittedReading(idType: SupportedIdType, raw: string | undefined): IdReading | null {
  if (!raw) return null;
  try {
    const sent = z.object({ source: z.enum(READ_SOURCES), text: z.string().min(1).max(MAX_READ_TEXT) }).parse(JSON.parse(raw));
    return readId(idType, sent.source, sent.text);
  } catch {
    return null;
  }
}

/** Resident registration with ID evidence: account, details and evidence are created together. */
async function registerWithEvidence(c: Context<AppEnv>) {
  const form = await c.req.formData();
  const raw: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) if (typeof value === "string") raw[key] = value;
  const parsed = multipartRegisterSchema.safeParse(raw);
  if (!parsed.success) {
    const errors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) (errors[issue.path.join(".") || "_"] ??= []).push(issue.message);
    throw validationFailed("Please correct the highlighted fields.", errors);
  }
  const body = parsed.data;
  const idFile = form.get("government_id");
  if (!(idFile instanceof File) || idFile.size === 0) {
    throw validationFailed("Attach a photo of your ID.", { government_id: ["Attach a photo of your ID."] });
  }
  const selfieFile = form.get("selfie");
  const idBytes = new Uint8Array(await idFile.arrayBuffer());
  const selfieBytes = selfieFile instanceof File && selfieFile.size > 0 ? new Uint8Array(await selfieFile.arrayBuffer()) : null;

  // Evidence goes to private storage first: a stored object with no row is
  // recoverable, a row pointing at nothing is not. A random scope is used
  // because the account does not exist yet.
  const scope = randomUUID();
  const storedKeys: string[] = [];
  try {
    const id = await storage.putImage({ namespace: storage.NAMESPACES.verificationId, scope, bytes: idBytes });
    storedKeys.push(id.key);
    const selfie = selfieBytes
      ? await storage.putImage({ namespace: storage.NAMESPACES.verificationSelfie, scope, bytes: selfieBytes })
      : null;
    if (selfie) storedKeys.push(selfie.key);

    const context = authContext(c);
    const attempt = { email: body.email, caller: context.caller };
    const names = { first_name: body.first_name, middle_name: body.middle_name ?? null, last_name: body.last_name, suffix: body.suffix ?? null };
    let codeRefused = false;
    let autoApproved = false;
    const result = await auth.registerResident(
      { name: body.name, email: body.email, phoneNumber: body.phone_number, password: body.password,
        registration_challenge_id: body.registration_challenge_id, registration_attempt_id: body.registration_attempt_id },
      context,
      async (client, user) => {
        await verificationCodes.prepareForCode(client, { code: body.verification_code, names, attempt });
        const evidence = await verificationService.recordRegistrationEvidence(client, {
        userId: user.id,
        idType: body.id_type,
        idKey: id.key,
        selfieKey: selfie?.key ?? null,
        details: {
          name: body.name, first_name: body.first_name, middle_name: body.middle_name ?? null,
          last_name: body.last_name, suffix: body.suffix ?? null, email: user.email, phone_number: body.phone_number,
          birthdate: body.birthdate ?? null, place_of_birth: body.place_of_birth ?? null, gender: body.gender ?? null,
          house_no: body.house_no ?? null, address: body.address ?? null, purok: body.purok ?? null,
          id_number: body.id_number ?? null,
        },
        reading: submittedReading(body.id_type, body.id_reading),
        });
        const redeemed = await verificationCodes.redeemForRegistration(client, {
          userId: user.id,
          logId: evidence.verification_log_id,
          code: body.verification_code,
          attempt,
          details: { ...names, birthdate: body.birthdate ?? null },
        });
        autoApproved = redeemed.approved;
        codeRefused = !redeemed.approved && redeemed.reason !== verificationCodes.NOT_SUPPLIED;
      },
    );
    if (autoApproved) {
      return created(c, { user: { ...result.user, verification_status: "verified" }, auto_approved: true },
        "Registration approved. Your barangay verification code was accepted. You can now sign in.");
    }
    // One answer for every reason, so it says nothing about codes or masterlist records.
    if (codeRefused) {
      return created(c, { ...result, auto_approved: false, code_accepted: false },
        "Registration submitted. Your barangay verification code could not be used, so a barangay administrator will review your registration. If you were given a code, ask the barangay office about it.");
    }
    return created(c, { ...result, auto_approved: false }, "Registration submitted. A barangay administrator will review your ID before your account is approved.");
  } catch (error) {
    // The account was not created, so the evidence is unreferenced: remove it.
    await Promise.all(storedKeys.map(key => storage.deleteObject(key).catch(() => undefined)));
    throw error;
  }
}

export async function register(c: Context<AppEnv>) {
  if (c.req.header("content-type")?.startsWith("multipart/")) return registerWithEvidence(c);
  const body = await parseBody(c, registerSchema);
  const result = await auth.registerResident({ ...body, phoneNumber: body.phone_number }, authContext(c));
  return created(c, result, "Your account was created and is awaiting verification.");
}
export async function login(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ email: emailSchema, password: z.string().min(1).max(200) }).strict());
  const result = await auth.authenticate(body, authContext(c));
  if (result.outcome === "admin_otp_required") {
    setCookie(c, env.sessionCookieName, "", expiredCookieOptions());
    return ok(c, { otp_required: true, challenge_id: result.challengeId, masked_email: result.maskedEmail, expires_in: result.expiresIn, retry_after: 60 }, "Enter your sign-in code.");
  }
  setCookie(c, env.sessionCookieName, result.session.token, cookieOptions(result.session.maxAge));
  if (result.statusOnly) return failure(c, 403, "Your account is awaiting verification.", "FORBIDDEN", undefined, { status_only: true });
  return ok(c, { user: result.session.user }, "Signed in.");
}
export async function verifyAdminOtp(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ challenge_id: opaque, otp: otpSchema }).strict());
  const { session } = await auth.verifyAdminOtp({ challengeId: body.challenge_id, code: body.otp }, authContext(c));
  setCookie(c, env.sessionCookieName, session.token, cookieOptions(session.maxAge));
  return ok(c, { user: session.user }, "Signed in.");
}
export async function resendAdminOtp(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ challenge_id: opaque }).strict());
  return ok(c, await auth.resendAdminOtp(body.challenge_id, authContext(c)), "A new code was sent.");
}
export async function logout(c: Context<AppEnv>) {
  // A resident list that is still open is forgotten first, whatever happens next.
  const user = c.get("sessionUser");
  if (user) closeSession(user.id);
  await auth.recordLogout(getCookie(c, env.sessionCookieName));
  setCookie(c, env.sessionCookieName, "", expiredCookieOptions());
  // Retires anonymous challenges belonging to the old browser session as well.
  setCookie(c, env.csrfCookieName, "", expiredCookieOptions());
  return okEmpty(c, "Signed out.");
}
export async function me(c: Context<AppEnv>) {
  const user = c.get("sessionUser");
  if (!user) throw unauthenticated();
  if (user.role === "resident" && (user.verificationStatus !== "verified" || c.get("sessionScope") === "status"))
    return failure(c, 403, "Sign in again after approval.", "FORBIDDEN", undefined, { status_only: true });
  const account = await auth.getAuthenticatedUser(user.id);
  if (!account) throw unauthenticated();
  return ok(c, { user: account }, "Account loaded.");
}
const recoveryId = z.string().regex(/^[a-f0-9]{32}$/);
export async function requestPasswordRecovery(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ email: emailSchema }).strict());
  return ok(c, await auth.requestPasswordReset(body.email, authContext(c)), "If that email address has an account, a reset code is on its way.");
}
export async function verifyPasswordRecovery(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ challenge_id: recoveryId, otp: otpSchema }).strict());
  return ok(c, await auth.verifyPasswordResetOtp({ challengeId: body.challenge_id, code: body.otp }, authContext(c)), "Code accepted. Choose a new password.");
}
const completeSchema = z.object({ challenge_id: recoveryId, reset_token: opaque, password: newPasswordSchema, password_confirmation: z.string() }).strict()
  .refine(v => v.password === v.password_confirmation, { message: "Passwords must match.", path: ["password_confirmation"] });
export async function completePasswordRecovery(c: Context<AppEnv>) {
  const body = await parseBody(c, completeSchema);
  await auth.resetPassword({ challengeId: body.challenge_id, resetToken: body.reset_token, newPassword: body.password }, authContext(c));
  setCookie(c, env.sessionCookieName, "", expiredCookieOptions());
  return okEmpty(c, "Your password was changed. Please sign in again.");
}
export async function changePassword(c: Context<AppEnv>) {
  const body = await parseBody(c, z.object({ current_password: z.string().min(1).max(200), new_password: newPasswordSchema }).strict());
  const { session } = await auth.changePassword({ userId: c.get("user").id, currentPassword: body.current_password, newPassword: body.new_password });
  setCookie(c, env.sessionCookieName, session.token, cookieOptions(session.maxAge));
  return ok(c, { user: session.user }, "Your password was changed.");
}
