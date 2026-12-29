/**
 * Barangay-issued one-time verification codes (Option B, docs/OPTION_B_PLAN.md).
 *
 * An administrator checks a resident's ID in person and issues that masterlist
 * record a code. A registrant who presents a valid code AND whose submitted
 * details match that same record, and no other, is approved at registration.
 * Anything else is left for staff review: a code alone never approves, and a
 * wrong code never blocks a registration (too many wrong ones do, for a while).
 *
 * Only an HMAC of the code is stored. The plain code is returned once, to the
 * issuing administrator, and is never logged, audited or returned again.
 */
import { randomInt } from "node:crypto";
import { env } from "../config/env.ts";
import { lockByName, withTransaction, type TxClient } from "../database/transaction.ts";
import { pool, type Queryable } from "../database/pool.ts";
import { conflict, notFound, rateLimited, validationFailed } from "../errors/AppError.ts";
import * as audit from "../repositories/auditRepository.ts";
import * as residents from "../repositories/residentRepository.ts";
import * as verification from "../repositories/verificationRepository.ts";
import type { AuthenticatedUser } from "../types/models.ts";
import { normalizeEmail, sign } from "../utils/crypto.ts";
import { compareNames } from "../utils/personName.ts";
import * as notifications from "./notificationService.ts";
import { queueSms } from "./smsService.ts";
import * as matching from "./residentMatchingService.ts";
import { assertAdminAuthority, linkMasterlistResident, syncUserVerificationStatus } from "./verificationService.ts";

// -- The code itself -----------------------------------------------------------

/** 31 symbols: no 0/O or 1/I/L, so a code read aloud or copied by hand is not misread. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 10;
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

/** A fresh random code, normalised (no dashes). ~49.5 bits from the system CSPRNG. */
export function generateCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Shows a code the way it is read out: K7M4-X9QP-2T. */
export function formatCode(normalised: string): string {
  return `${normalised.slice(0, 4)}-${normalised.slice(4, 8)}-${normalised.slice(8)}`;
}

/** Case, spaces and dashes do not matter. Returns null for anything that cannot be a code. */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 64) return null;
  const cleaned = input.toUpperCase().replace(/[\s\-_]+/g, "");
  return CODE_PATTERN.test(cleaned) ? cleaned : null;
}

/** Keyed hash with the server secret: the database alone cannot be used to recover or forge a code. */
export function hashCode(normalised: string): string {
  return sign(["verification-code", normalised]);
}

// -- Administrator actions ----------------------------------------------------

type CodeRow = {
  id: string;
  resident_id: number;
  issued_by: number;
  issued_at: Date;
  expires_at: Date;
  used_at: Date | null;
  used_by_user_id: number | null;
  revoked_at: Date | null;
  revoked_by: number | null;
  expired: boolean;
};

const CODE_COLUMNS = `id::text AS id, resident_id, issued_by, issued_at, expires_at, used_at, used_by_user_id,
                      revoked_at, revoked_by, (expires_at <= now()) AS expired`;

export type CodeStatus = {
  state: "none" | "active" | "used" | "expired" | "revoked";
  issued_at: Date | null;
  issued_by: number | null;
  expires_at: Date | null;
  used_at: Date | null;
  revoked_at: Date | null;
};

function presentStatus(row: CodeRow | undefined): CodeStatus {
  if (!row) return { state: "none", issued_at: null, issued_by: null, expires_at: null, used_at: null, revoked_at: null };
  const state = row.used_at ? "used" : row.revoked_at ? "revoked" : row.expired ? "expired" : "active";
  return {
    state,
    issued_at: row.issued_at,
    issued_by: row.issued_by,
    expires_at: row.expires_at,
    used_at: row.used_at,
    revoked_at: row.revoked_at,
  };
}

/** Why a masterlist record cannot be given a code, or null when it can. */
function ineligibleReason(resident: { user_id: number | null; masterlist_status: string; record_source: string }): string | null {
  if (resident.user_id !== null) return "This masterlist record is already linked to an account.";
  if (resident.masterlist_status !== "active") return "This masterlist record is not active.";
  if (!(matching.OFFICIAL_RECORD_SOURCES as readonly string[]).includes(resident.record_source)) {
    return "Only official masterlist records can be given a verification code.";
  }
  return null;
}

/** The code's state for a resident record. Never the code. */
export async function getStatus(residentId: number) {
  const resident = await residents.findById(residentId);
  if (!resident) throw notFound("Resident not found.");
  const { rows } = await pool.query<CodeRow>(
    `SELECT ${CODE_COLUMNS} FROM resident_verification_codes
      WHERE resident_id = $1 ORDER BY issued_at DESC, id DESC LIMIT 1`,
    [residentId],
  );
  const reason = ineligibleReason(resident);
  return {
    resident_id: residentId,
    status: presentStatus(rows[0]),
    can_issue: reason === null,
    cannot_issue_reason: reason,
    birthdate_missing: !resident.birthdate,
  };
}

async function revokeRow(client: Queryable, id: string, actorId: number): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE resident_verification_codes SET revoked_at = now(), revoked_by = $2
      WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
    [id, actorId],
  );
  if (rowCount !== 1) throw conflict("That code changed while it was being replaced. Reload and try again.");
}

/**
 * Issues a code for one masterlist record. Returns the plain code ONCE.
 *
 * Lock order is code row, then resident row: the same order registration uses
 * when it redeems a code, so the two cannot deadlock.
 */
export async function issueCode(input: {
  actor: AuthenticatedUser;
  residentId: number;
  idCheckedInPerson: boolean;
  birthdateWarningAcknowledged: boolean;
  replace: boolean;
}) {
  if (input.idCheckedInPerson !== true) {
    throw validationFailed("Confirm that you checked the resident's ID in person before issuing a code.", {
      id_checked_in_person: "Confirm you checked the resident's ID in person.",
    });
  }
  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const active = await client.query<CodeRow>(
      `SELECT ${CODE_COLUMNS} FROM resident_verification_codes
        WHERE resident_id = $1 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE`,
      [input.residentId],
    );
    const resident = await residents.findByIdForUpdate(client, input.residentId);
    if (!resident) throw notFound("Resident not found.");
    const reason = ineligibleReason(resident);
    if (reason) throw conflict(reason);

    const birthdateMissing = !resident.birthdate;
    if (birthdateMissing && input.birthdateWarningAcknowledged !== true) {
      throw validationFailed(
        "This record has no birthdate, so the birthdate cannot be cross-checked. Confirm you checked the resident's identity in person and acknowledge the warning.",
        { birthdate_warning_acknowledged: "Acknowledge that this record has no birthdate to check." },
      );
    }

    let replacedId: string | null = null;
    const current = active.rows[0];
    if (current) {
      if (!current.expired && !input.replace) {
        throw conflict("This resident already has an active code. Replace it to issue a new one.", {
          code_status: "active",
        });
      }
      await revokeRow(client, current.id, input.actor.id);
      replacedId = current.id;
    }

    // Retry on the (astronomically unlikely) hash collision rather than fail.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateCode();
      const inserted = await client.query<{ id: string; issued_at: Date; expires_at: Date }>(
        `INSERT INTO resident_verification_codes
           (resident_id, code_hash, issued_by, id_checked_in_person, expires_at)
         VALUES ($1, $2, $3, true, now() + ($4 || ' days')::interval)
         ON CONFLICT (code_hash) DO NOTHING
         RETURNING id::text AS id, issued_at, expires_at`,
        [resident.id, hashCode(code), input.actor.id, String(env.verificationCode.validityDays)],
      );
      const row = inserted.rows[0];
      if (!row) continue;
      await audit.recordAudit(client, "verification_code_issued", input.actor.id, null, {
        code_id: row.id,
        resident_id: resident.id,
        expires_at: row.expires_at,
        id_checked_in_person: true,
        birthdate_missing: birthdateMissing,
        birthdate_warning_acknowledged: birthdateMissing ? true : null,
        replaced_code_id: replacedId,
      });
      return {
        code: formatCode(code),
        resident_id: resident.id,
        resident_name: matching.displayName(resident),
        issued_at: row.issued_at,
        expires_at: row.expires_at,
        replaced: replacedId !== null,
        birthdate_missing: birthdateMissing,
      };
    }
    throw conflict("A code could not be generated. Try again.");
  });
}

/** Revokes a resident's active code. */
export async function revokeCode(input: { actor: AuthenticatedUser; residentId: number; reason: string | null }) {
  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);
    const active = await client.query<CodeRow>(
      `SELECT ${CODE_COLUMNS} FROM resident_verification_codes
        WHERE resident_id = $1 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE`,
      [input.residentId],
    );
    const current = active.rows[0];
    if (!current) throw conflict("This resident has no active verification code to revoke.");
    await revokeRow(client, current.id, input.actor.id);
    await audit.recordAudit(client, "verification_code_revoked", input.actor.id, null, {
      code_id: current.id,
      resident_id: input.residentId,
      reason: input.reason,
    });
    return { resident_id: input.residentId, revoked: true };
  });
}

// -- Registration -------------------------------------------------------------

const LIMIT_SCOPE = "register:code";
const limitKey = (key: string) => sign(["rate", LIMIT_SCOPE, key]);

/** One mailbox has many addresses: ana+1@ and ana+2@ arrive together, and Gmail ignores dots. */
export function mailboxOf(email: string): string {
  const [local, domain = ""] = normalizeEmail(email).split("@");
  const plain = local.split("+")[0];
  return ["gmail.com", "googlemail.com"].includes(domain) ? `${plain.replaceAll(".", "")}@gmail.com` : `${plain}@${domain}`;
}

/** Who is trying a code: the email address was verified by the server, and the connection is what the server saw. */
export type CodeAttempt = { email: string; caller: string };

/**
 * Prepares a registration that presents a code. Runs BEFORE the registration touches any record.
 *
 * Guessing protection. Only wrong codes count, so residents who share the barangay Wi-Fi do not use up each
 * other's tries. They count per mailbox and, with a higher limit, per connection. Neither the browser session nor
 * anything typed in the form is part of the count, so a new session or other details give no new tries. When a
 * limit is reached the registration is refused with an explanation and nothing is stored: a valid code is never
 * quietly turned into a manual review because of what others did.
 *
 * The count, the check of the code and the recording of a wrong one happen under the same locks, so many requests
 * at once cannot slip past the limit.
 *
 * Locks, always in this order: limits, code, name, rows, then the masterlist against a running import. Without the code lock two registrations with one
 * code deadlock (each holds a key-share lock on the record through its case). The name lock keeps a namesake
 * from being added while this registration decides that the name is unique.
 */
export async function prepareForCode(client: TxClient, input: { code: unknown; names: matching.NameFields; attempt: CodeAttempt }): Promise<void> {
  const normalised = normalizeCode(input.code);
  if (!normalised) return;
  const { maxAttempts, maxPerConnection, windowSeconds } = env.verificationCode;
  const minutes = Math.ceil(windowSeconds / 60);
  const limits = [
    { key: limitKey("mailbox:" + mailboxOf(input.attempt.email)), limit: maxAttempts, where: "with this email address", instead: "" },
    { key: limitKey("connection:" + input.attempt.caller), limit: maxPerConnection, where: "from this internet connection", instead: " use mobile data," },
  ].sort((a, b) => a.key.localeCompare(b.key));
  for (const { key } of limits) await lockByName(client, "code-limit:" + key);
  for (const { key, limit, where, instead } of limits) {
    if ((await audit.countAttempts(LIMIT_SCOPE, key, windowSeconds, client)) >= limit) {
      throw rateLimited(`Too many wrong barangay codes were entered ${where}. Your registration was not sent. Wait ${minutes} minutes,${instead} or clear the barangay code so that staff can review your registration.`, windowSeconds);
    }
  }
  await lockByName(client, "verification-code:" + hashCode(normalised));
  await lockByName(client, matching.nameLockName(input.names));
  // The issuer, then the code: the order in which administrators lock them when they replace a code. It has to be
  // now, before the case of this registration holds on to a masterlist record that they lock last.
  const hash = hashCode(normalised);
  await client.query(`SELECT 1 FROM users WHERE id = (SELECT issued_by FROM resident_verification_codes WHERE code_hash = $1) FOR KEY SHARE`, [hash]);
  await client.query(`SELECT 1 FROM resident_verification_codes WHERE code_hash = $1 FOR UPDATE`, [hash]);
  await residents.waitForImport(client);
}

export type CodeRedemption = { approved: boolean; reason: string };

export const NOT_SUPPLIED = "no_code";

/** What a guesser can vary. Trouble with the record or with the issuer is not the applicant's mistake. */
const WRONG_CODE = new Set(["unknown_code", "code_already_used", "code_revoked", "code_expired", "name_does_not_match_code_record", "birthdate_does_not_match_record"]);
const WRONG_DETAILS = new Set(["name_does_not_match_code_record", "birthdate_does_not_match_record"]);

/** The same reasons in words, for the case that staff read. The audit trail keeps the short form. */
const REASON_WORDS: Record<string, string> = {
  malformed_code: "it does not look like a barangay code",
  unknown_code: "no such code was issued",
  code_already_used: "it was already used",
  code_revoked: "it was cancelled or replaced",
  code_expired: "it has expired",
  issuer_not_active: "the staff member who issued it no longer has access",
  record_missing: "its masterlist record no longer exists",
  record_not_eligible_or_linked: "its masterlist record is not active or already belongs to an account",
  name_does_not_match_code_record: "it was given for another name",
  birthdate_does_not_match_record: "the birthdate is not the one on its masterlist record",
  several_records_have_this_name: "several records have this name and the birthdate does not settle which one it is",
  too_many_wrong_details_with_this_code: "it was tried too often with wrong details",
};

async function recordNotApplied(client: TxClient, userId: number, logId: number, reason: string, codeId: string | null) {
  await client.query(
    `UPDATE face_verification_logs
        SET verification_notes = coalesce(verification_notes || ' ', '') || $2
      WHERE id = $1`,
    [logId, `A verification code was entered but not used: ${REASON_WORDS[reason] ?? reason}. Staff review is required.`],
  );
  await audit.recordAudit(client, "verification_code_not_applied", userId, userId, {
    verification_log_id: logId,
    reason,
    code_id: codeId,
  });
}

/**
 * Tries to approve a just-created registration with a verification code.
 *
 * Runs inside the registration transaction, after the account and its pending
 * case exist. It either approves everything together (consume the code, link
 * the record, settle the case as verified, notify) or changes nothing but a
 * staff-visible note and the count of wrong codes; it never throws for a bad
 * code. prepareForCode() must have run first in the same transaction.
 */
export async function redeemForRegistration(
  client: TxClient,
  input: {
    userId: number;
    logId: number;
    code: unknown;
    attempt: CodeAttempt;
    details: {
      first_name: string;
      middle_name: string | null;
      last_name: string;
      suffix: string | null;
      birthdate: string | null;
    };
  },
): Promise<CodeRedemption> {
  const supplied = typeof input.code === "string" && input.code.trim() !== "";
  if (!supplied) return { approved: false, reason: NOT_SUPPLIED };
  const fail = async (reason: string, codeId: string | null = null): Promise<CodeRedemption> => {
    await recordNotApplied(client, input.userId, input.logId, reason, codeId);
    // Stored with the pending registration, or not at all: no answer reaches a guesser without being counted.
    if (WRONG_CODE.has(reason)) {
      await audit.recordAttempt(client, LIMIT_SCOPE, limitKey("mailbox:" + mailboxOf(input.attempt.email)));
      await audit.recordAttempt(client, LIMIT_SCOPE, limitKey("connection:" + input.attempt.caller));
    }
    if (codeId && WRONG_DETAILS.has(reason)) await audit.recordAttempt(client, LIMIT_SCOPE, limitKey("code:" + codeId));
    return { approved: false, reason };
  };
  const normalised = normalizeCode(input.code);
  if (!normalised) return fail("malformed_code");

  // The row lock is what makes two registrations racing for one code safe:
  // the second waits here, then sees used_at set.
  const found = await client.query<CodeRow>(
    `SELECT ${CODE_COLUMNS} FROM resident_verification_codes WHERE code_hash = $1 FOR UPDATE`,
    [hashCode(normalised)],
  );
  const code = found.rows[0];
  if (!code) return fail("unknown_code");
  if (code.used_at) return fail("code_already_used", code.id);
  if (code.revoked_at) return fail("code_revoked", code.id);
  if (code.expired) return fail("code_expired", code.id);

  // Somebody holding another person's code must not find the birthdate by trying: the code itself runs out of tries.
  const wrongDetails = await audit.countAttempts(LIMIT_SCOPE, limitKey("code:" + code.id), (env.verificationCode.validityDays + 1) * 86_400, client);
  if (wrongDetails >= env.verificationCode.maxAttempts) return fail("too_many_wrong_details_with_this_code", code.id);

  // The issuer must still be an administrator in good standing.
  const issuer = await client.query<{ ok: boolean }>(
    `SELECT (role = 'admin' AND verification_status <> 'suspended') AS ok FROM users WHERE id = $1`,
    [code.issued_by],
  );
  if (issuer.rows[0]?.ok !== true) return fail("issuer_not_active", code.id);

  // A record of somebody else is not even locked: its owner may be registering right now.
  const issuedFor = await residents.findById(code.resident_id, client);
  if (issuedFor && compareNames(input.details, issuedFor).outcome !== "equivalent") return fail("name_does_not_match_code_record", code.id);
  const resident = await residents.findByIdForUpdate(client, code.resident_id);
  if (!resident) return fail("record_missing", code.id);
  if (ineligibleReason(resident)) return fail("record_not_eligible_or_linked", code.id);

  // Only the same name, at most formatted differently. A possible match is for staff to decide, code or not.
  if (compareNames(input.details, resident).outcome !== "equivalent") {
    return fail("name_does_not_match_code_record", code.id);
  }
  // A record that states a birthdate must be matched by one. A record with none cannot be cross-checked
  // (the issuer acknowledged that when the code was issued).
  if (resident.birthdate && resident.birthdate !== input.details.birthdate) {
    return fail("birthdate_does_not_match_record", code.id);
  }
  // A code says which record staff meant. When others have the same name, whatever their status, only a birthdate
  // that belongs to this record alone shows that the person registering is the one the code was given to.
  if (!matching.isTheOnlyOne(input.details, resident, await matching.recordsLike(client, input.details))) {
    return fail("several_records_have_this_name", code.id);
  }

  // From here the registrant is accepted: everything below commits or rolls back with the account.
  const used = await client.query(
    `UPDATE resident_verification_codes SET used_at = now(), used_by_user_id = $2
      WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
    [code.id, input.userId],
  );
  if (used.rowCount !== 1) return fail("code_already_used", code.id);

  await linkMasterlistResident(client, input.userId, resident.id);
  const note = `Approved automatically with a barangay verification code; ID checked in person by administrator #${code.issued_by}.`;
  const settled = await verification.settleReview(client, {
    logId: input.logId,
    expectedStatus: "pending",
    newStatus: "verified",
    reviewedBy: code.issued_by,
    reviewNotes: note,
    matchedResidentId: resident.id,
    masterlistMatchStatus: "verification_code_matched",
    masterlistMatchReason: "Barangay-issued one-time code matched this record and the submitted details.",
  });
  if (!settled) throw conflict("This registration changed while it was being approved.");
  await syncUserVerificationStatus(client, input.userId, "verified", note);
  await verification.insertReviewLog(client, {
    verificationLogId: input.logId,
    adminId: code.issued_by,
    action: "approved_by_verification_code",
    previousStatus: "pending",
    newStatus: "verified",
    notes: note,
  });
  await verification.insertTimelineEvent(client, {
    userId: input.userId,
    verificationLogId: input.logId,
    eventType: "verification_approved",
    eventTitle: "Identity verification approved",
    eventDescription: "Your barangay verification code was accepted and your account is verified.",
  });
  await audit.recordAudit(client, "verification_auto_approved_by_code", input.userId, input.userId, {
    verification_log_id: input.logId,
    code_id: code.id,
    resident_id: resident.id,
    issued_by: code.issued_by,
  });
  const account = await client.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [input.userId]);
  if (account.rows[0]) {
    await notifications.notifyAndEmail(client, {
      userId: input.userId,
      recipient: account.rows[0].email,
      title: "Identity verification approved",
      message: "Your OroConnect resident account has been verified. You may now sign in and access barangay services.",
      templateType: "verification_approved",
    });
  }
  await queueSms(client, { userId: input.userId, type: "registration_approved", relatedType: "registration", relatedId: input.logId, details: [] });
  return { approved: true, reason: "approved" };
}
