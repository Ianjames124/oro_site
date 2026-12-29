/**
 * Identity verification: evidence intake, review decisions, and the account
 * states that follow from them.
 *
 * Two distinctions run through this file and must not be blurred:
 *
 *   1. A masterlist match compares four name fields against the barangay's
 *      official list. It is NOT government ID authentication, biometric
 *      verification, or liveness verification. It can justify giving someone
 *      access to an account; it cannot assert that they are who they claim.
 *   2. An email OTP proves control of an email address. It proves nothing
 *      about identity.
 *
 * No score here is invented. Without a biometric provider configured, a
 * submission is recorded with no confidence, no liveness result and no face
 * detection, and it waits for a person to review it. Reporting a fabricated
 * match score would be reporting evidence that does not exist.
 */
import { lockByName, withTransaction, type TxClient } from "../database/transaction.ts";
import { pool, type Queryable } from "../database/pool.ts";
import { conflict, forbidden, notFound, validationFailed } from "../errors/AppError.ts";
import * as audit from "../repositories/auditRepository.ts";
import * as residents from "../repositories/residentRepository.ts";
import * as userRepo from "../repositories/userRepository.ts";
import * as verification from "../repositories/verificationRepository.ts";
import * as notifications from "./notificationService.ts";
import { queueSms } from "./smsService.ts";
import * as matching from "./residentMatchingService.ts";
import * as storage from "./storageService.ts";
import { SUPPORTED_ID_TYPES } from "../config/constants.ts";
import type { IdReading } from "./idReader.ts";
import type {
  AuthenticatedUser,
  FaceVerificationLogRow,
  RegistrationSubmissionRow,
} from "../types/models.ts";
import type { VerificationLogStatus } from "../config/constants.ts";

export const RISK_LOW = "low_risk";
export const RISK_MEDIUM = "medium_risk";
export const RISK_HIGH = "high_risk";

/**
 * Automatic approval is off.
 *
 * The legacy system shipped it disabled behind gates tied to one isolated test
 * database, and recorded why: approving an account automatically requires
 * independent identity assurance, which this system does not have. A name on a
 * list is not that assurance. Every approval therefore passes through a person.
 */
export const AUTOMATIC_APPROVAL_ENABLED = false;
export const INDEPENDENT_IDENTITY_ASSURANCE_AVAILABLE = false;

/** Maps a verification outcome to the account state it implies. */
export function userStatusForLogOutcome(logStatus: string): string | null {
  switch (logStatus) {
    case "verified":
    case "manually_approved":
      return "verified";
    case "manually_rejected":
      return "rejected";
    case "pending":
    case "under_review":
      return "pending";
    // A failed automatic check says nothing about the person, so it does not
    // move the account into review on its own.
    default:
      return null;
  }
}

/**
 * Risk level for a submission, from the evidence and the account's recent
 * history. Repeated attempts and repeated failures raise it, because that
 * pattern is what a reviewer most needs to see first.
 */
export async function computeRiskLevel(
  client: Queryable,
  input: {
    confidence: number;
    livenessPassed: boolean;
    failureReason: string | null;
    userId: number | null;
  },
): Promise<string> {
  const attempts =
    input.userId && input.userId > 0
      ? await verification.countRecentAttempts(client, input.userId, 24)
      : 0;
  const failures =
    input.userId && input.userId > 0
      ? await verification.countRecentFailures(client, input.userId, 24)
      : 0;

  if (
    (input.confidence > 0 && input.confidence < 80) ||
    input.failureReason === "liveness_failed" ||
    failures >= 2 ||
    attempts >= 4
  ) {
    return RISK_HIGH;
  }

  const hasWarning =
    (input.failureReason !== null && input.failureReason !== "") ||
    (input.confidence > 0 && input.confidence >= 80 && input.confidence < 90);
  if (hasWarning) return RISK_MEDIUM;

  if (input.confidence >= 90 && input.livenessPassed && !input.failureReason) return RISK_LOW;

  // No evidence of either kind: a reviewer still has to look at it.
  return RISK_MEDIUM;
}

/** Queue ordering score, 0–100. Mirrors the SQL used by the queue listing. */
export function computePriorityScore(input: {
  confidence: number;
  riskLevel: string;
  livenessPassed: boolean;
  failureReason: string | null;
  createdAt: Date;
}): number {
  let score = input.riskLevel === RISK_HIGH ? 40 : input.riskLevel === RISK_MEDIUM ? 22 : 8;
  if (input.confidence > 0 && input.confidence < 80) score += 30;
  else if (input.confidence > 0 && input.confidence < 90) score += 15;
  if (!input.livenessPassed) score += 12;
  if (input.failureReason) score += 10;
  const ageHours = Math.max(
    0,
    Math.floor((Date.now() - input.createdAt.getTime()) / 3_600_000),
  );
  score += Math.min(25, ageHours * 2);
  return Math.min(100, score);
}

/**
 * Writes an account's verification state and keeps the linked masterlist
 * record's claim state consistent with it.
 *
 * A suspended account keeps its link and its names; only the claim returns to
 * pending, until an explicit reinstatement.
 */
export async function syncUserVerificationStatus(
  client: Queryable,
  userId: number,
  userStatus: string,
  notes: string | null = null,
): Promise<void> {
  if (!["unverified", "pending", "verified", "rejected", "suspended"].includes(userStatus)) {
    throw conflict("That account state is not recognised.");
  }

  const updated = await client.query(
    `UPDATE users
        SET verification_status = $2,
            verification_updated_at = now(),
            verification_notes = coalesce($3, verification_notes)
      WHERE id = $1`,
    [userId, userStatus, notes],
  );
  if (updated.rowCount !== 1) throw conflict("Account verification update failed.");

  const residentStatus =
    userStatus === "verified" ? "verified" : userStatus === "rejected" ? "rejected" : "pending";
  await client.query(`UPDATE residents SET verification_status = $2 WHERE user_id = $1`, [
    userId,
    residentStatus,
  ]);
}

/**
 * Claims one official masterlist record for an account, inside an approval.
 *
 * Every precondition is re-checked under a row lock: the record still exists,
 * is still an active official record, is still unlinked, and the account does
 * not already hold another record. A failure here rolls the approval back
 * rather than leaving an account approved against nothing.
 */
export async function linkMasterlistResident(
  client: TxClient,
  userId: number,
  residentId: number,
): Promise<void> {
  const candidate = await residents.findByIdForUpdate(client, residentId);
  if (!candidate) throw conflict("The proposed masterlist resident no longer exists.");
  if (
    candidate.masterlist_status !== "active" ||
    !["admin_entry", "existing_system"].includes(candidate.record_source)
  ) {
    throw conflict("The proposed resident is not active or is not an official masterlist record.");
  }
  if (candidate.user_id !== null) {
    throw conflict("The proposed masterlist resident is already linked to another account.");
  }

  const existing = await client.query(
    `SELECT id FROM residents WHERE user_id = $1 FOR UPDATE`,
    [userId],
  );
  if ((existing.rowCount ?? 0) > 0) {
    throw conflict("This account already has a resident record and cannot claim another one.");
  }

  const linked = await residents.linkResidentToUser(client, residentId, userId);
  if (!linked) throw conflict("The proposed masterlist resident could not be linked safely.");
}

/** Confirms the acting administrator inside the writing transaction. */
export async function assertAdminAuthority(client: TxClient, actor: AuthenticatedUser): Promise<void> {
  const { rows } = await client.query<{
    role: string;
    verification_status: string;
    auth_version: string;
  }>(
    `SELECT role, verification_status, auth_version::text AS auth_version
       FROM users WHERE id = $1 FOR UPDATE`,
    [actor.id],
  );
  const row = rows[0];
  if (
    !row ||
    row.role !== "admin" ||
    row.verification_status === "suspended" ||
    row.auth_version !== actor.authVersion
  ) {
    throw forbidden("Administrator authorization is no longer active.");
  }
}

// -- Submission ---------------------------------------------------------------

export type VerificationSubmission = {
  selfie: Uint8Array;
  governmentId: Uint8Array;
  governmentIdType: string;
  /** Anything OCR actually read, or null. Never a guess. */
  ocrData?: Record<string, unknown> | null;
};

/**
 * Records a resident's verification evidence and puts it in the review queue.
 *
 * The images go to private storage; only their keys reach the database. The
 * masterlist is classified at this point so a reviewer can see what the name
 * matched, but nothing is approved or linked here.
 */
export async function submitVerification(input: {
  user: AuthenticatedUser;
  submission: VerificationSubmission;
}): Promise<{ verification_log_id: number; status: string; message: string }> {
  if (!(SUPPORTED_ID_TYPES as readonly string[]).includes(input.submission.governmentIdType)) {
    throw validationFailed("Choose a supported government ID type.", {
      government_id_type: "Choose a National ID, driver's licence or postal ID.",
    });
  }

  // Store the evidence before opening the transaction: a stored object with no
  // row is recoverable, a row pointing at nothing is not.
  const selfie = await storage.putImage({
    namespace: storage.NAMESPACES.verificationSelfie,
    scope: input.user.id,
    bytes: input.submission.selfie,
  });
  const governmentId = await storage.putImage({
    namespace: storage.NAMESPACES.verificationId,
    scope: input.user.id,
    bytes: input.submission.governmentId,
  });

  return withTransaction(async (client) => {
    const active = await verification.findActiveSubmission(client, input.user.id, {
      forUpdate: true,
    });
    if (active) {
      throw conflict("Your verification is already awaiting review.", {
        verification_log_id: active.id,
      });
    }

    const submission = await verification.findSubmissionByUser(input.user.id, client);
    const nameFields: matching.NameFields = submission
      ? {
          first_name: submission.first_name,
          middle_name: submission.middle_name,
          last_name: submission.last_name,
          suffix: submission.suffix,
        }
      : {};

    const match = await matching.classify(client, nameFields);
    const uniqueCandidate =
      match.classification === matching.POSSIBLE_MATCH && match.candidates.length === 1
        ? match.candidates[0]
        : null;

    // No biometric provider is configured, so there is no confidence score,
    // no liveness result and no face-detection result to record. They stay at
    // their "nothing measured" defaults rather than being invented.
    const riskLevel = await computeRiskLevel(client, {
      confidence: 0,
      livenessPassed: false,
      failureReason: null,
      userId: input.user.id,
    });

    const log = await verification.insertLog(client, {
      userId: input.user.id,
      selfiePath: selfie.key,
      governmentIdType: input.submission.governmentIdType,
      governmentIdPath: governmentId.key,
      ocrDataJson: input.submission.ocrData ? JSON.stringify(input.submission.ocrData) : null,
      livenessPassed: false,
      faceDetected: false,
      matchConfidence: 0,
      verificationStatus: "pending",
      masterlistMatchStatus: match.classification,
      matchedResidentId: uniqueCandidate?.id ?? null,
      masterlistMatchReason: matching.matchReason(match),
      verificationNotes:
        "Awaiting manual review. No biometric comparison or liveness check was performed.",
      failureReason: null,
      riskLevel,
    });

    if (submission) {
      await client.query(
        `UPDATE registration_submissions SET verification_log_id = $2 WHERE user_id = $1`,
        [input.user.id, log.id],
      );
    }

    await verification.insertTimelineEvent(client, {
      userId: input.user.id,
      verificationLogId: log.id,
      eventType: "verification_submitted",
      eventTitle: "Verification submitted",
      eventDescription:
        "Your identity documents were received and are waiting for a barangay administrator to review them.",
    });

    return {
      verification_log_id: log.id,
      status: "pending",
      message: "Your verification was submitted and is waiting for review.",
    };
  });
}

// -- Registration intake ------------------------------------------------------

export type RegistrationDetails = {
  name: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  suffix: string | null;
  email: string;
  phone_number: string;
  birthdate: string | null;
  place_of_birth: string | null;
  gender: string | null;
  house_no: string | null;
  address: string | null;
  purok: string | null;
  id_number: string | null;
};

/** True when the masterlist record states a birthdate and it differs from the submitted one. */
async function birthdateConflicts(
  client: Queryable,
  residentId: number,
  submitted: string | null,
): Promise<boolean> {
  if (!submitted) return false;
  const { rows } = await client.query<{ birthdate: string | null }>(
    `SELECT birthdate::text AS birthdate FROM residents WHERE id = $1`,
    [residentId],
  );
  const recorded = rows[0]?.birthdate;
  return Boolean(recorded) && recorded !== submitted;
}

/**
 * Records a new registrant's details and evidence and queues them for review.
 *
 * Runs inside the registration transaction, so the account, its submission
 * and its verification case exist together or not at all. The masterlist is
 * classified here only so a reviewer can see what the name matched; nothing
 * is approved or linked.
 */
export async function recordRegistrationEvidence(
  client: TxClient,
  input: {
    userId: number;
    details: RegistrationDetails;
    idType: string;
    idKey: string;
    selfieKey: string | null;
    /** What the server itself read from the ID text the phone sent, or null. */
    reading?: IdReading | null;
  },
): Promise<{ verification_log_id: number }> {
  if (!(SUPPORTED_ID_TYPES as readonly string[]).includes(input.idType)) {
    throw validationFailed("Choose a supported government ID type.", {
      id_type: "Choose a National ID, driver's licence or postal ID.",
    });
  }
  const d = input.details;
  const match = await matching.classify(client, {
    first_name: d.first_name,
    middle_name: d.middle_name,
    last_name: d.last_name,
    suffix: d.suffix,
  });
  let candidate =
    match.classification === matching.POSSIBLE_MATCH && match.candidates.length === 1
      ? match.candidates[0]
      : null;
  let matchStatus: string = match.classification;
  let reason = matching.matchReason(match);
  if (candidate && (await birthdateConflicts(client, candidate.id, d.birthdate))) {
    candidate = null;
    matchStatus = matching.CONFLICTING_IDENTITY;
    reason = "One masterlist record has this name, but a different birthdate. Staff must decide.";
  }

  const riskLevel = await computeRiskLevel(client, {
    confidence: 0,
    livenessPassed: false,
    failureReason: null,
    userId: input.userId,
  });
  const log = await verification.insertLog(client, {
    userId: input.userId,
    selfiePath: input.selfieKey,
    governmentIdType: input.idType,
    governmentIdPath: input.idKey,
    ocrDataJson: input.reading ? JSON.stringify(input.reading) : null,
    livenessPassed: false,
    faceDetected: false,
    matchConfidence: 0,
    verificationStatus: "pending",
    masterlistMatchStatus: matchStatus,
    matchedResidentId: candidate?.id ?? null,
    masterlistMatchReason: reason,
    verificationNotes:
      "Awaiting staff review of the uploaded ID. The image has not been authenticated and no biometric comparison was performed.",
    failureReason: null,
    riskLevel,
  });
  await verification.insertSubmission(client, {
    userId: input.userId,
    verificationLogId: log.id,
    submittedName: d.name,
    firstName: d.first_name,
    middleName: d.middle_name,
    lastName: d.last_name,
    suffix: d.suffix,
    email: d.email,
    phoneNumber: d.phone_number,
    birthdate: d.birthdate,
    placeOfBirth: d.place_of_birth,
    gender: d.gender,
    houseNo: d.house_no,
    address: d.address,
    purok: d.purok,
    submittedIdNumber: d.id_number,
  });
  await verification.insertTimelineEvent(client, {
    userId: input.userId,
    verificationLogId: log.id,
    eventType: "verification_submitted",
    eventTitle: "Registration submitted",
    eventDescription:
      "Your details and ID were received. A barangay administrator will review them before your account is approved.",
  });
  await audit.recordAudit(client, "registration_evidence_submitted", input.userId, input.userId, {
    verification_log_id: log.id,
    id_type: input.idType,
    masterlist_match_status: matchStatus,
  });
  // The in-app copy is visible once the account is approved and the resident signs in.
  await notifications.notifyUser(
    client,
    input.userId,
    "Registration received",
    "Your registration and ID were received. A barangay administrator will review them before your account is approved.",
  );
  return { verification_log_id: log.id };
}

// -- Review -------------------------------------------------------------------

/** Takes a pending case into review so two administrators do not duplicate work. */
export async function beginReview(input: {
  actor: AuthenticatedUser;
  logId: number;
}): Promise<FaceVerificationLogRow> {
  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const claimed = await verification.claimForReview(client, input.logId, input.actor.id);
    if (!claimed) {
      const existing = await verification.findLog(input.logId, client);
      if (!existing) throw notFound("Verification case not found.");
      throw conflict("That case is no longer pending. Reload the queue.");
    }

    await verification.insertReviewLog(client, {
      verificationLogId: claimed.id,
      adminId: input.actor.id,
      action: "review_started",
      previousStatus: "pending",
      newStatus: "under_review",
      notes: null,
    });

    return claimed;
  });
}

/** What the administrator decided about the applicant's record. Nothing is ever chosen for them. */
export type ApprovalChoice = {
  /** The official record this person is. */
  residentId: number | null;
  /** They are not on the masterlist: make a non-official record from what they typed. */
  createResident?: boolean;
  /** Needed when the chosen record differs from what was typed: "I compared them, and it is the same person." */
  differencesConfirmed?: boolean;
  /** Needed with createResident: the records that look alike and that the administrator says are other people. */
  otherPeople?: number[];
};

const typedDetails = (submission: RegistrationSubmissionRow | null): matching.Applicant | null => submission && {
  first_name: submission.first_name, middle_name: submission.middle_name, last_name: submission.last_name,
  suffix: submission.suffix, birthdate: submission.birthdate,
};

/**
 * Approves a verification after a person reviewed the evidence.
 *
 * The administrator must say which official record this person is, or that they are not on the masterlist. The
 * record is linked or made in the same transaction. Every rule is checked here, whatever the screen showed.
 */
export async function approveVerification(input: {
  actor: AuthenticatedUser;
  logId: number;
  expectedStatus: VerificationLogStatus;
  notes: string | null;
} & ApprovalChoice): Promise<FaceVerificationLogRow> {
  const createResident = input.createResident === true;
  if (createResident && input.residentId !== null) {
    throw validationFailed("Choose a masterlist record or “Not on the masterlist”, not both.", { resident_id: "Choose one of the two." });
  }

  const result = await withTransaction(async (client) => {
    // Names first, as everywhere: while this is decided nobody can add, or register as, a person with this name.
    const typed = typedDetails(await verification.findSubmissionByLog(input.logId, client));
    if (typed) await lockByName(client, matching.nameLockName(typed));
    await assertAdminAuthority(client, input.actor);
    await residents.waitForImport(client);

    const log = await verification.findLogForUpdate(client, input.logId);
    if (!log) throw notFound("Verification case not found.");
    if (!log.user_id) throw conflict("That case has no account to approve.");
    if (!["pending", "under_review"].includes(log.verification_status)) {
      throw conflict("That case was already decided.");
    }
    if (log.verification_status !== input.expectedStatus) {
      throw conflict("This case changed since you opened it. Reload before deciding.");
    }

    const existingLink = await residents.findByUserId(log.user_id, client);
    let residentId = input.residentId;
    let linkMethod: "existing_link" | "staff_selected" | "not_on_masterlist" = "existing_link";
    let differences: matching.RecordDifference[] = [];
    let otherPeople: number[] = [];

    if (existingLink) {
      if (createResident) throw conflict("This account already has a resident record.");
      if (residentId !== null && existingLink.id !== residentId) {
        throw conflict("This account is already linked to a different resident record.");
      }
    } else if (residentId !== null) {
      // Checks that the record is official, active and free, on the locked row.
      await linkMasterlistResident(client, log.user_id, residentId);
      const record = await residents.findById(residentId, client);
      const compared = matching.compareRecord(typed, record!);
      differences = compared.differences;
      if ((compared.match !== "same" || differences.length > 0) && input.differencesConfirmed !== true) {
        throw validationFailed("This record is not the same as what the resident typed. Compare them, and confirm that it is the same person.",
          { differences_confirmed: "Confirm that it is the same person." }, { match: compared.match, differences });
      }
      linkMethod = "staff_selected";
    } else if (createResident) {
      // Not on the masterlist: keep a resident record built from what the
      // applicant submitted, marked so it never counts as an official record.
      const submission = await verification.findSubmissionByLog(log.id, client);
      if (!submission) throw conflict("This case has no registration details to build a record from.");
      otherPeople = (await matching.recordsLike(client, typedDetails(submission)!)).map((record) => record.id);
      const confirmed = new Set(input.otherPeople ?? []);
      if (otherPeople.some((id) => !confirmed.has(id))) {
        throw conflict("Records with this name or a similar one exist, and not all of them were compared. Look at them before you approve someone as not on the masterlist.",
          { records_to_compare: otherPeople });
      }
      const created = await residents.createResident(
        client,
        {
          first_name: submission.first_name,
          middle_name: submission.middle_name,
          last_name: submission.last_name,
          suffix: submission.suffix,
          birthdate: submission.birthdate,
          place_of_birth: submission.place_of_birth,
          gender: submission.gender,
          address: submission.address,
          house_no: submission.house_no,
          purok: submission.purok,
          contact_number: submission.phone_number,
        },
        "registration",
      );
      const linked = await residents.linkResidentToUser(client, created.id, log.user_id);
      if (!linked) throw conflict("The new resident record could not be linked.");
      residentId = created.id;
      linkMethod = "not_on_masterlist";
    } else {
      throw validationFailed("Choose who this is on the masterlist, or approve as not on the masterlist.",
        { resident_id: "Choose the official resident record, or “Not on the masterlist”." });
    }

    const settled = await verification.settleReview(client, {
      logId: log.id,
      expectedStatus: log.verification_status,
      newStatus: "manually_approved",
      reviewedBy: input.actor.id,
      reviewNotes: input.notes,
      matchedResidentId: residentId ?? existingLink?.id ?? null,
      masterlistMatchStatus:
        linkMethod === "not_on_masterlist" ? "not_on_masterlist" : "administrator_confirmed",
    });
    if (!settled) throw conflict("This case changed while the decision was being recorded.");

    await syncUserVerificationStatus(
      client,
      log.user_id,
      "verified",
      `Approved by administrator #${input.actor.id} after identity review.`,
    );

    await verification.insertReviewLog(client, {
      verificationLogId: log.id,
      adminId: input.actor.id,
      action: "approved",
      previousStatus: log.verification_status,
      newStatus: "manually_approved",
      notes: input.notes,
    });
    await verification.insertTimelineEvent(client, {
      userId: log.user_id,
      verificationLogId: log.id,
      eventType: "verification_approved",
      eventTitle: "Identity verification approved",
      eventDescription:
        "Your account was verified after an administrator reviewed your submitted documents.",
    });
    await audit.recordAudit(client, "verification_approved", input.actor.id, log.user_id, {
      verification_log_id: log.id,
      resident_id: residentId ?? existingLink?.id ?? null,
      link_method: linkMethod,
      ...(differences.length ? { differences_confirmed: differences.map((d) => d.field) } : {}),
      ...(otherPeople.length ? { confirmed_as_other_people: otherPeople } : {}),
    });

    // Queued inside the transaction: if the approval rolls back, the message
    // describing it is rolled back with it.
    const account = await client.query<{ email: string; name: string }>(
      `SELECT email, name FROM users WHERE id = $1`,
      [log.user_id],
    );
    if (account.rows[0]) {
      await notifications.notifyAndEmail(client, {
        userId: log.user_id,
        recipient: account.rows[0].email,
        title: "Identity verification approved",
        message:
          "Your OroConnect resident account has been verified. You may now sign in and access barangay services.",
        templateType: "verification_approved",
      });
    }
    await queueSms(client, { userId: log.user_id, type: "registration_approved", relatedType: "registration", relatedId: log.id, details: [] });

    return settled;
  });

  return result;
}

/** Records a rejection with the reason the resident will be shown. */
export async function rejectVerification(input: {
  actor: AuthenticatedUser;
  logId: number;
  expectedStatus: VerificationLogStatus;
  reason: string;
  notes: string | null;
}): Promise<FaceVerificationLogRow> {
  const reason = (input.reason ?? "").trim();
  if (reason === "" || [...reason].length > 100) {
    throw validationFailed("Give a rejection reason of at most 100 characters.", {
      reason: "A rejection reason is required.",
    });
  }

  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const log = await verification.findLogForUpdate(client, input.logId);
    if (!log) throw notFound("Verification case not found.");
    if (!["pending", "under_review"].includes(log.verification_status)) {
      throw conflict("That case was already decided.");
    }
    if (log.verification_status !== input.expectedStatus) {
      throw conflict("This case changed since you opened it. Reload before deciding.");
    }

    const settled = await verification.settleReview(client, {
      logId: log.id,
      expectedStatus: log.verification_status,
      newStatus: "manually_rejected",
      reviewedBy: input.actor.id,
      reviewNotes: input.notes,
      failureReason: reason,
    });
    if (!settled) throw conflict("This case changed while the decision was being recorded.");

    if (log.user_id) {
      await syncUserVerificationStatus(
        client,
        log.user_id,
        "rejected",
        `Rejected by administrator #${input.actor.id}: ${reason}`,
      );
      await verification.insertTimelineEvent(client, {
        userId: log.user_id,
        verificationLogId: log.id,
        eventType: "verification_rejected",
        eventTitle: "Identity verification update",
        eventDescription: `Your verification was not approved. ${reason}`,
      });

      const account = await client.query<{ email: string }>(
        `SELECT email FROM users WHERE id = $1`,
        [log.user_id],
      );
      if (account.rows[0]) {
        await notifications.notifyAndEmail(client, {
          userId: log.user_id,
          recipient: account.rows[0].email,
          title: "Identity verification update",
          message: `Your OroConnect identity verification was not approved. ${reason} Please review your details or contact the barangay office for assistance.`,
          templateType: "verification_rejected",
        });
      }
      await queueSms(client, { userId: log.user_id, type: "registration_rejected", relatedType: "registration", relatedId: log.id, details: [] });
    }

    await verification.insertReviewLog(client, {
      verificationLogId: log.id,
      adminId: input.actor.id,
      action: "rejected",
      previousStatus: log.verification_status,
      newStatus: "manually_rejected",
      notes: input.notes ?? reason,
    });
    await audit.recordAudit(client, "verification_rejected", input.actor.id, log.user_id, {
      verification_log_id: log.id,
      reason,
    });

    return settled;
  });
}

// -- Disputes over name-only approvals -----------------------------------------

/**
 * Suspends an account that was approved on a name match alone.
 *
 * Login is refused immediately and live sessions end at their next request.
 * The resident link, names, evidence and history are all preserved: this
 * freezes an account for review, it does not undo anything.
 */
export async function suspendAutoApproved(input: {
  actor: AuthenticatedUser;
  userId: number;
  reason: string;
}): Promise<{ user_id: number; verification_log_id: number }> {
  const reason = (input.reason ?? "").trim();
  if (reason === "") {
    throw validationFailed("A suspension reason is required.", {
      reason: "Explain why this account is being suspended.",
    });
  }

  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const { rows } = await client.query<{ role: string; verification_status: string }>(
      `SELECT role, verification_status FROM users WHERE id = $1 FOR UPDATE`,
      [input.userId],
    );
    const user = rows[0];
    if (!user || user.role !== "resident") {
      throw conflict("Only resident accounts can be suspended through this action.");
    }
    if (user.verification_status === "suspended") throw conflict("This account is already suspended.");
    if (user.verification_status !== "verified") {
      throw conflict("Only an approved account can be suspended through this action.");
    }

    // Eligibility: approved by name match, with no later reviewed approval.
    // A staff-reviewed account stays in the manual process instead.
    const assurance = await verification.assuranceSummary(client, input.userId);
    if (!assurance.autoLogId) {
      throw conflict("This account has no automatic masterlist approval to suspend.");
    }
    if (assurance.fullAssurance) {
      throw conflict(
        "This account completed a full identity review and cannot be suspended through this action.",
      );
    }

    const note = `Suspended by administrator #${input.actor.id}: ${reason}`;
    await syncUserVerificationStatus(client, input.userId, "suspended", note);

    await verification.insertReviewLog(client, {
      verificationLogId: assurance.autoLogId,
      adminId: input.actor.id,
      action: "suspended",
      previousStatus: "auto_approved",
      newStatus: "suspended",
      notes: note,
    });
    await verification.insertTimelineEvent(client, {
      userId: input.userId,
      verificationLogId: assurance.autoLogId,
      eventType: "verification_suspended",
      eventTitle: "Account suspended pending review",
      eventDescription: `Your account was suspended pending an administrator review of the masterlist record. ${reason}`,
    });
    await audit.recordAudit(
      client,
      "resident_auto_approval_suspended",
      input.actor.id,
      input.userId,
      { verification_log_id: assurance.autoLogId, reason },
    );

    return { user_id: input.userId, verification_log_id: assurance.autoLogId };
  });
}

/** Restores a suspended account after review, re-validating its link first. */
export async function reinstateAutoApproved(input: {
  actor: AuthenticatedUser;
  userId: number;
  reason: string;
}): Promise<{ user_id: number; resident_id: number; verification_log_id: number }> {
  const reason = (input.reason ?? "").trim();
  if (reason === "") {
    throw validationFailed("A reinstatement reason is required.", {
      reason: "Explain why this account is being reinstated.",
    });
  }

  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const { rows } = await client.query<{ role: string; verification_status: string }>(
      `SELECT role, verification_status FROM users WHERE id = $1 FOR UPDATE`,
      [input.userId],
    );
    const user = rows[0];
    if (!user || user.role !== "resident") {
      throw conflict("Only resident accounts can be reinstated through this action.");
    }
    if (user.verification_status !== "suspended") {
      throw conflict("Only a suspended account can be reinstated through this action.");
    }

    const linked = await client.query<{ id: number; masterlist_status: string; record_source: string }>(
      `SELECT id, masterlist_status, record_source FROM residents WHERE user_id = $1 FOR UPDATE`,
      [input.userId],
    );
    const resident = linked.rows[0];
    if (!resident) throw conflict("This account has no linked resident record to reinstate.");
    if (
      resident.masterlist_status !== "active" ||
      !["admin_entry", "existing_system"].includes(resident.record_source)
    ) {
      throw conflict("The linked resident is no longer an active official masterlist record.");
    }

    const autoLogId = await verification.findAutoApprovalLogForUpdate(client, input.userId);
    if (!autoLogId) throw conflict("No automatic approval record remains for this account.");

    const note = `Reinstated by administrator #${input.actor.id} after dispute review: ${reason}`;
    await syncUserVerificationStatus(client, input.userId, "verified", note);

    await verification.insertReviewLog(client, {
      verificationLogId: autoLogId,
      adminId: input.actor.id,
      action: "reinstated",
      previousStatus: "suspended",
      newStatus: "auto_approved",
      notes: note,
    });
    await verification.insertTimelineEvent(client, {
      userId: input.userId,
      verificationLogId: autoLogId,
      eventType: "verification_reinstated",
      eventTitle: "Account reinstated",
      eventDescription: `Your account was reinstated after an administrator review. ${reason}`,
    });
    await audit.recordAudit(
      client,
      "resident_auto_approval_reinstated",
      input.actor.id,
      input.userId,
      { verification_log_id: autoLogId, resident_id: resident.id, reason },
    );

    return { user_id: input.userId, resident_id: resident.id, verification_log_id: autoLogId };
  });
}

/**
 * Releases a disputed masterlist link from a suspended account.
 *
 * The official record keeps its names, purok, source and masterlist status;
 * only the link and the claim state change, so the record becomes claimable
 * again through ordinary registration. The account stays suspended and its
 * evidence and history are untouched. Nothing is transferred or approved here.
 */
export async function releaseDisputedLink(input: {
  actor: AuthenticatedUser;
  userId: number;
  residentId: number;
  reason: string;
}): Promise<{ user_id: number; resident_id: number; verification_log_id: number }> {
  const reason = (input.reason ?? "").trim();
  if (reason === "") {
    throw validationFailed("A release reason is required.", {
      reason: "Explain why this link is being released.",
    });
  }

  return withTransaction(async (client) => {
    await assertAdminAuthority(client, input.actor);

    const { rows } = await client.query<{ role: string; verification_status: string }>(
      `SELECT role, verification_status FROM users WHERE id = $1 FOR UPDATE`,
      [input.userId],
    );
    const user = rows[0];
    if (!user || user.role !== "resident") {
      throw conflict("Only a resident account link can be released through this action.");
    }
    if (user.verification_status !== "suspended") {
      throw conflict("Only a suspended account link can be released through this action.");
    }

    const resident = await residents.findByIdForUpdate(client, input.residentId);
    if (!resident) throw conflict("The official resident record no longer exists.");
    if (resident.user_id !== input.userId) {
      throw conflict("This resident is not linked to the given account.");
    }
    if (
      resident.masterlist_status !== "active" ||
      !["admin_entry", "existing_system"].includes(resident.record_source)
    ) {
      throw conflict("Only an active official masterlist record can be released through this action.");
    }

    const autoLogId = await verification.findAutoApprovalLogForUpdate(
      client,
      input.userId,
      input.residentId,
    );
    if (!autoLogId) {
      throw conflict("No automatic approval links this resident to the given account.");
    }

    const released = await client.query(
      `UPDATE residents SET user_id = NULL, verification_status = 'pending'
        WHERE id = $1 AND user_id = $2`,
      [input.residentId, input.userId],
    );
    if (released.rowCount !== 1) {
      throw conflict("The resident link changed during review and was not released.");
    }

    const note =
      `Link released by administrator #${input.actor.id}: ${reason} ` +
      "Resident names and Purok preserved; account remains suspended.";
    await verification.insertReviewLog(client, {
      verificationLogId: autoLogId,
      adminId: input.actor.id,
      action: "link_released",
      previousStatus: "linked",
      newStatus: "unlinked",
      notes: note,
    });
    await verification.insertTimelineEvent(client, {
      userId: input.userId,
      verificationLogId: autoLogId,
      eventType: "masterlist_link_released",
      eventTitle: "Masterlist link released",
      eventDescription: `The official resident record was released from your account after an administrator review. Your account remains suspended. ${reason}`,
    });
    await audit.recordAudit(
      client,
      "resident_masterlist_link_released",
      input.actor.id,
      input.userId,
      {
        resident_id: input.residentId,
        verification_log_id: autoLogId,
        reason,
        previous_link: { resident_id: input.residentId, user_id: input.userId },
        resulting_link: "unlinked",
      },
    );

    return { user_id: input.userId, resident_id: input.residentId, verification_log_id: autoLogId };
  });
}

// -- Reads ----------------------------------------------------------------------

/** What a resident is told about their own verification. */
export async function getVerificationStatus(user: AuthenticatedUser) {
  const { rows } = await pool.query<{
    verification_status: string;
    verification_updated_at: Date | null;
    verification_notes: string | null;
  }>(
    `SELECT verification_status, verification_updated_at, verification_notes
       FROM users WHERE id = $1`,
    [user.id],
  );
  const latest = await pool.query<FaceVerificationLogRow>(
    `SELECT id, verification_status, risk_level, failure_reason, created_at, reviewed_at
       FROM face_verification_logs WHERE user_id = $1
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [user.id],
  );
  const resident = await residents.findByUserId(user.id);

  return {
    account_status: rows[0]?.verification_status ?? "unverified",
    status_updated_at: rows[0]?.verification_updated_at ?? null,
    notes: rows[0]?.verification_notes ?? null,
    latest_submission: latest.rows[0]
      ? {
          id: latest.rows[0].id,
          status: latest.rows[0].verification_status,
          submitted_at: latest.rows[0].created_at,
          reviewed_at: latest.rows[0].reviewed_at,
          // The reason is shown to the resident so they know what to correct.
          failure_reason: latest.rows[0].failure_reason,
        }
      : null,
    masterlist_linked: resident !== null,
  };
}

export async function getTimeline(userId: number, limit = 100) {
  return { timeline: await verification.listTimeline(userId, limit) };
}

/**
 * Where a registration stands, for the screen a half-registered account sees.
 *
 * Deliberately says what the person must do next and nothing about other
 * people's records.
 */
export async function getRegistrationStatus(user: AuthenticatedUser) {
  const { rows } = await pool.query<{ verification_status: string; verification_updated_at: Date | null }>(
    "SELECT verification_status, verification_updated_at FROM users WHERE id = $1", [user.id]);
  const status = rows[0]?.verification_status ?? "unverified";
  // A rejected applicant is told why, in the reviewer's own words.
  let rejectionReason: string | null = null;
  if (status === "rejected") {
    const latest = await pool.query<{ failure_reason: string | null }>(
      `SELECT failure_reason FROM face_verification_logs WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [user.id]);
    rejectionReason = latest.rows[0]?.failure_reason ?? null;
  }
  const messages: Record<string, string> = {
    unverified: "Your account requires verification.", pending: "Your account is awaiting review.",
    rejected: rejectionReason
      ? `Your registration was not approved: ${rejectionReason} Contact the barangay office for help.`
      : "Contact the barangay office about your registration.", suspended: "Contact the barangay office about your account.",
    verified: "Your account is approved. Sign in again to continue.",
  };
  return { registration_status: status, message: messages[status], rejection_reason: rejectionReason, updated_at: rows[0]?.verification_updated_at ?? null,
    can_resubmit: false, requires_fresh_login: status === "verified" };
}

export async function getReviewQueue(filters: {
  status?: string;
  riskLevel?: string;
  q?: string;
  limit: number;
  offset: number;
}) {
  const { items, total } = await verification.listReviewQueue(filters);
  return { queue: items, total };
}

export async function getRecentVerifications(limit = 50) {
  return { verifications: await verification.listRecentLogs(limit) };
}

/**
 * One case in full, for the reviewing administrator.
 *
 * Includes the submitted details and the masterlist candidates so the reviewer
 * can compare them. The image bytes are not here: they are fetched through the
 * authenticated image endpoints, one authorization check per read.
 */
/** The ID reading kept with a registration. Older rows hold nothing, or another shape that is not shown. */
function storedReading(json: string | null): IdReading | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Partial<IdReading>;
    return value && typeof value === "object" && value.fields && (value.source === "qr" || value.source === "text") ? (value as IdReading) : null;
  } catch {
    return null;
  }
}

export async function getVerificationDetail(logId: number) {
  const log = await verification.findLog(logId);
  if (!log) throw notFound("Verification case not found.");

  const submission = await verification.findSubmissionByLog(logId);
  const reviewLogs = await verification.listReviewLogs(logId);
  const matchedResident = log.matched_resident_id
    ? await residents.findById(log.matched_resident_id)
    : null;
  const account = log.user_id ? await userRepo.findById(log.user_id) : null;

  // Every record that could be the applicant, so that staff can compare them and pick one. The applicant's own
  // record is separate: that account cannot get another.
  const typed = typedDetails(submission);
  const own = log.user_id ? await residents.findByUserId(log.user_id) : null;
  const deciding = ["pending", "under_review", "failed"].includes(log.verification_status);
  const candidates = typed && deciding ? (await matching.recordsLike(pool, typed)).filter((record) => record.id !== own?.id) : [];

  return {
    verification: {
      ...log,
      ocr_data_json: undefined,
      id_reading: storedReading(log.ocr_data_json),
      // Paths are internal storage keys; the client uses the case id instead.
      selfie_path: undefined,
      government_id_path: undefined,
      user_name: account?.name ?? null,
      user_email: account?.email ?? null,
      account_verification_status: account?.verification_status ?? null,
      has_selfie: log.selfie_path !== null,
      has_government_id: log.government_id_path !== null,
      priority_score: computePriorityScore({
        confidence: log.match_confidence,
        riskLevel: log.risk_level,
        livenessPassed: log.liveness_passed,
        failureReason: log.failure_reason,
        createdAt: log.created_at,
      }),
    },
    submission,
    matched_resident: matchedResident && { ...matchedResident, ...matching.compareRecord(typed, matchedResident) },
    linked_resident: own && matching.compareRecord(typed, own),
    candidates,
    review_logs: reviewLogs,
    assurance_note:
      "A masterlist match compares names against the official list. It is not government ID authentication, biometric verification, or liveness verification.",
  };
}

/** Finds records by name or resident code for one case, each compared with what this applicant typed. */
export async function searchRecordsForCase(logId: number, search: string) {
  const log = await verification.findLog(logId);
  if (!log) throw notFound("Verification case not found.");
  const typed = typedDetails(await verification.findSubmissionByLog(logId));
  const { items, total } = await residents.listResidents({ search, excludeDemo: true, limit: 20, offset: 0 });
  return { records: items.map((record) => matching.compareRecord(typed, record)), total };
}

/** Accounts approved on a name match alone, for the disputes screen. */
export async function getAutoApprovedAccounts(limit = 200) {
  return {
    accounts: await verification.listAutoApprovedAccounts(limit),
    automatic_approval_enabled: AUTOMATIC_APPROVAL_ENABLED,
  };
}

/**
 * Reads one stored evidence image for an authorized administrator.
 *
 * Returning the bytes through the backend keeps every read behind the caller's
 * authorization, which a shareable signed URL would not.
 */
export async function readEvidenceImage(
  logId: number,
  which: "selfie" | "government_id",
): Promise<{ body: Uint8Array; contentType: string; sizeBytes: number }> {
  const log = await verification.findLog(logId);
  if (!log) throw notFound("Verification case not found.");

  const key = which === "selfie" ? log.selfie_path : log.government_id_path;
  if (!key) throw notFound("That image is not available for this case.");

  return storage.readObject(
    key,
    which === "selfie"
      ? storage.NAMESPACES.verificationSelfie
      : storage.NAMESPACES.verificationId,
  );
}
