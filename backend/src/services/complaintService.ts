import { assertServiceAuthority } from "./authorizationService.ts";
/**
 * Complaint management.
 *
 * Lifecycle: received -> under_review -> in_progress -> resolved -> closed.
 * `pending` and `rejected` are legacy statuses: rows written by the previous
 * system still carry them, so they are accepted as a starting point and can
 * move forward, but nothing new is created in those states.
 */
import { COMPLAINT_TRANSITIONS, type ComplaintStatus } from "../config/constants.ts";
import { lockByName, withTransaction } from "../database/transaction.ts";
import { conflict, forbidden, notFound, validationFailed } from "../errors/AppError.ts";
import * as audit from "../repositories/auditRepository.ts";
import * as complaints from "../repositories/complaintRepository.ts";
import * as residents from "../repositories/residentRepository.ts";
import type { AuthenticatedUser, ComplaintRow } from "../types/models.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { notifyUser } from "./notificationService.ts";
import { queueSms } from "./smsService.ts";
import * as storage from "./storageService.ts";

const DUPLICATE_WINDOW_SECONDS = 60;

/**
 * A fingerprint of everything a client may have reviewed. A client echoes it
 * back as `expected_revision`; if the row moved on, the write is refused.
 */
export function revisionOf(row: ComplaintRow): string {
  return sha256Hex(
    JSON.stringify([
      row.id,
      row.status,
      row.response,
      row.resolution,
      row.closure_reason,
      row.image ? 1 : 0,
      new Date(row.updated_at).toISOString(),
    ]),
  );
}

/** Storage keys never leave the server; clients get the protected route instead. */
const imagePath = (row: ComplaintRow) => (row.image ? `complaint/image/${row.id}` : null);

/** What a resident may see of their own complaint (no internal columns). */
export function residentComplaint(row: ComplaintRow) {
  return {
    id: row.id,
    user_id: row.user_id,
    category: row.category,
    subject: row.subject,
    complaint_text: row.complaint_text,
    image: imagePath(row),
    status: row.status,
    response: row.response,
    resolution: row.resolution,
    closure_reason: row.closure_reason,
    request_source: row.request_source,
    created_at: row.created_at,
    updated_at: row.updated_at,
    revision: revisionOf(row),
  };
}

/** The administrative view: the resident view plus who filed it. */
export function adminComplaint(row: ComplaintRow & { user_name?: string | null; user_email?: string | null }) {
  return {
    ...residentComplaint(row),
    resident_id: row.resident_id,
    user_name: row.user_name ?? null,
    user_email: row.user_email ?? null,
  };
}

export function canTransition(from: ComplaintStatus, to: ComplaintStatus): boolean {
  if (from === to) return true;
  return COMPLAINT_TRANSITIONS[from]?.includes(to) ?? false;
}

type Evidence = { bytes: Uint8Array } | null;

/** Refuses a bad image before anything is stored or inserted. */
function checkEvidence(evidence: Evidence): void {
  if (!evidence) return;
  if (!storage.detectImageType(evidence.bytes)) {
    throw validationFailed("Attach a JPEG, PNG or WebP image.", { image: ["Unsupported image."] });
  }
}

/** Removes an object stored for a complaint that was not saved. */
async function discardOrphan(key: string | null): Promise<void> {
  if (!key) return;
  try {
    await storage.deleteObject(key, storage.NAMESPACES.complaintEvidence);
  } catch {
    // Nothing references it; a leftover private object is harmless.
  }
}

export type FiledComplaint = { complaint: ComplaintRow; replayed: boolean };

export async function createComplaint(input: {
  actor: AuthenticatedUser;
  category: string;
  subject: string | null;
  complaintText: string;
  requestKey?: string;
  evidence?: Evidence;
}): Promise<FiledComplaint> {
  const evidence = input.evidence ?? null;
  checkEvidence(evidence);
  const requestKeyHash = input.requestKey ? sha256Hex(input.requestKey) : null;
  const payloadHash = sha256Hex(
    JSON.stringify([
      input.actor.id,
      input.category,
      input.subject,
      input.complaintText,
      evidence ? sha256Hex(evidence.bytes) : null,
    ]),
  );

  let storedKey: string | null = null;
  try {
    return await withTransaction(async (client) => {
      await assertServiceAuthority(client, input.actor, "complaints");
      // One filing per resident at a time, so two taps cannot both pass the checks below.
      await lockByName(client, `oroconnect:complaints:user:${input.actor.id}`);

      // Retry of a submission whose answer was lost: return the original complaint.
      if (requestKeyHash) {
        const replay = await audit.findReplay(client, "complaint_created", input.actor.id, requestKeyHash);
        if (replay) {
          if (replay.payloadHash && replay.payloadHash !== payloadHash) {
            throw conflict("This retry identifier belongs to a different complaint.");
          }
          const id = Number(replay.metadata.complaint_id);
          const original = Number.isInteger(id) ? await complaints.findById(id, client) : null;
          if (original) return { complaint: original, replayed: true };
        }
      }

      // Accidental double submit of the same form.
      const duplicate = await complaints.findRecentDuplicate(
        client, input.actor.id, input.category, input.complaintText, DUPLICATE_WINDOW_SECONDS,
      );
      if (duplicate) return { complaint: duplicate, replayed: true };

      // The photo is stored before the row so a complaint never claims evidence it lacks.
      if (evidence) {
        const stored = await storage.putImage({
          namespace: storage.NAMESPACES.complaintEvidence,
          scope: input.actor.id,
          bytes: evidence.bytes,
        });
        storedKey = stored.key;
      }

      const residentId = await residents.findResidentIdForUser(input.actor.id, client);
      const complaint = await complaints.insertComplaint(client, {
        userId: input.actor.id,
        residentId,
        requestSource: "online",
        createdBy: input.actor.id,
        category: input.category,
        subject: input.subject,
        complaintText: input.complaintText,
        image: storedKey,
      });

      await audit.recordAudit(client, "complaint_created", input.actor.id, input.actor.id, {
        complaint_id: complaint.id,
        category: input.category,
        has_evidence: storedKey !== null,
        request_key_hash: requestKeyHash,
        payload_hash: payloadHash,
      });
      await notifyUser(client, input.actor.id, "Complaint received",
        `Your complaint "${input.subject ?? input.category}" has been received and will be reviewed.`);
      await queueSms(client, { userId: input.actor.id, type: "complaint_received", relatedType: "complaint", relatedId: complaint.id, details: [] });

      return { complaint, replayed: false };
    });
  } catch (error) {
    await discardOrphan(storedKey);
    throw error;
  }
}

/** Walk-in complaint recorded at the counter for a resident. */
export async function createWalkInComplaint(input: {
  actor: AuthenticatedUser;
  userId: number;
  category: string;
  subject: string | null;
  complaintText: string;
  evidence?: Evidence;
}): Promise<ComplaintRow> {
  const evidence = input.evidence ?? null;
  checkEvidence(evidence);
  let storedKey: string | null = null;
  try {
    return await withTransaction(async (client) => {
      const residentId = await residents.findResidentIdForUser(input.userId, client);
      if (evidence) {
        storedKey = (await storage.putImage({
          namespace: storage.NAMESPACES.complaintEvidence,
          scope: input.userId,
          bytes: evidence.bytes,
        })).key;
      }
      const complaint = await complaints.insertComplaint(client, {
        userId: input.userId,
        residentId,
        requestSource: "walk_in",
        createdBy: input.actor.id,
        category: input.category,
        subject: input.subject,
        complaintText: input.complaintText,
        image: storedKey,
      });
      await audit.recordAudit(client, "complaint_created", input.actor.id, input.userId, {
        complaint_id: complaint.id,
        request_source: "walk_in",
      });
      await queueSms(client, { userId: input.userId, type: "complaint_received", relatedType: "complaint", relatedId: complaint.id, details: [] });
      return complaint;
    });
  } catch (error) {
    await discardOrphan(storedKey);
    throw error;
  }
}

/** The caller's own complaints, in the shape the mobile app parses. */
export async function getResidentComplaints(userId: number) {
  return (await complaints.listByUser(userId)).map(residentComplaint);
}

/** The raw row, after the ownership check. Internal: it carries the storage key. */
export async function loadAuthorizedComplaint(id: number, caller: AuthenticatedUser): Promise<ComplaintRow> {
  const complaint = await complaints.findById(id);
  if (!complaint) throw notFound("Complaint not found.");
  // Ownership check: a resident sees only their own complaint.
  if (caller.role !== "admin" && complaint.user_id !== caller.id) {
    throw forbidden("You can only view your own complaints.");
  }
  return complaint;
}

export async function getComplaintDetails(id: number, caller: AuthenticatedUser) {
  const complaint = await loadAuthorizedComplaint(id, caller);
  return caller.role === "admin"
    ? adminComplaint({ ...complaint, ...(await complaints.findFiler(complaint.user_id)) })
    : residentComplaint(complaint);
}

/** What the caller said they reviewed: a revision (preferred) or a status. */
type Expectation = { revision?: string; status?: ComplaintStatus };

function assertFresh(row: ComplaintRow, expected: Expectation, message: string): void {
  if (expected.revision !== undefined) {
    if (revisionOf(row) !== expected.revision) throw conflict(message);
    return;
  }
  if (expected.status !== undefined && row.status !== expected.status) throw conflict(message);
}

/** Records the barangay's reply and moves the complaint under review. */
export async function respondToComplaint(input: {
  actor: AuthenticatedUser;
  complaintId: number;
  response: string;
  expected: Expectation;
}): Promise<ComplaintRow> {
  return withTransaction(async (client) => {
    const row = await complaints.findByIdForUpdate(client, input.complaintId);
    if (!row) throw notFound("Complaint not found.");
    if (row.status === "closed") throw conflict("That complaint is closed.");
    assertFresh(row, input.expected, "This complaint changed since you reviewed it. Reload before responding.");

    // Responding to a brand-new complaint also advances it out of the inbox.
    const nextStatus =
      row.status === "received" || row.status === "pending" ? "under_review" : row.status;

    const updated = await complaints.updateComplaint(client, input.complaintId, row.status, {
      status: nextStatus,
      response: input.response,
    });
    if (!updated) throw conflict("This complaint changed while the response was being saved.");

    await audit.recordAudit(client, "complaint_responded", input.actor.id, row.user_id, {
      complaint_id: input.complaintId,
      previous_status: row.status,
      new_status: nextStatus,
    });
    await notifyUser(client, row.user_id, "Response to your complaint",
      `The barangay has responded to "${row.subject ?? row.category}": ${input.response}`);
    // The reply itself stays in the app. A new reply is a new message; the same one sent twice is not.
    await queueSms(client, { userId: row.user_id, type: "complaint_response", relatedType: "complaint", relatedId: input.complaintId,
      occurrence: sha256Hex(input.response).slice(0, 16), details: [] });

    return updated;
  });
}

export async function updateComplaintStatus(input: {
  actor: AuthenticatedUser;
  complaintId: number;
  nextStatus: ComplaintStatus;
  expected: Expectation;
  resolution?: string | null;
  closureReason?: string | null;
}): Promise<{ complaint: ComplaintRow; replayed: boolean }> {
  const { actor, complaintId, nextStatus, expected } = input;

  if (nextStatus === "resolved" && !input.resolution?.trim()) {
    throw validationFailed("Describe how the complaint was resolved.", {
      resolution: ["A resolution is required."],
    });
  }
  if (nextStatus === "closed" && !input.closureReason?.trim()) {
    throw validationFailed("A closure reason is required.", {
      closure_reason: ["A closure reason is required."],
    });
  }

  return withTransaction(async (client) => {
    const row = await complaints.findByIdForUpdate(client, complaintId);
    if (!row) throw notFound("Complaint not found.");

    if (row.status === nextStatus) return { complaint: row, replayed: true };
    assertFresh(row, expected, "This complaint changed since you reviewed it. Reload before deciding.");
    if (!canTransition(row.status, nextStatus)) {
      throw validationFailed(`A complaint cannot move from ${row.status} to ${nextStatus}.`);
    }

    const updated = await complaints.updateComplaint(client, complaintId, row.status, {
      status: nextStatus,
      resolution: input.resolution?.trim() || null,
      closureReason: input.closureReason?.trim().slice(0, 32) || null,
    });
    if (!updated) throw conflict("This complaint changed while the update was being processed.");

    await audit.recordAudit(client, "complaint_status_changed", actor.id, row.user_id, {
      complaint_id: complaintId,
      previous_status: row.status,
      new_status: nextStatus,
    });
    await notifyUser(client, row.user_id, `Complaint ${nextStatus.replace(/_/g, " ")}`,
      nextStatus === "resolved"
        ? `Your complaint "${row.subject ?? row.category}" has been resolved: ${input.resolution}`
        : `Your complaint "${row.subject ?? row.category}" is now ${nextStatus.replace(/_/g, " ")}.`);
    const about = { userId: row.user_id, relatedType: "complaint", relatedId: complaintId } as const;
    if (nextStatus === "resolved" || nextStatus === "closed") await queueSms(client, { ...about, type: `complaint_${nextStatus}`, details: [] });
    else await queueSms(client, { ...about, type: "complaint_status", occurrence: nextStatus, details: [nextStatus] });

    return { complaint: updated, replayed: false };
  });
}

/**
 * Adds a photo to a complaint that was already filed.
 *
 * The caller's right to the complaint is checked before anything is stored,
 * so a stranger cannot write objects against someone else's complaint. An
 * earlier photo stays in storage (evidence on a live record is never deleted);
 * the complaint simply points at the newest one.
 */
export async function attachComplaintEvidence(input: {
  actor: AuthenticatedUser;
  complaintId: number;
  bytes: Uint8Array;
}): Promise<ComplaintRow> {
  checkEvidence({ bytes: input.bytes });
  const existing = await loadAuthorizedComplaint(input.complaintId, input.actor);
  if (existing.status === "closed" || existing.status === "resolved") {
    throw conflict("Evidence cannot be added to a complaint that is already resolved or closed.");
  }

  const stored = await storage.putImage({
    namespace: storage.NAMESPACES.complaintEvidence,
    scope: existing.user_id,
    bytes: input.bytes,
  });
  try {
    return await withTransaction(async (client) => {
      const row = await complaints.findByIdForUpdate(client, input.complaintId);
      if (!row) throw notFound("Complaint not found.");
      if (row.status === "closed" || row.status === "resolved") {
        throw conflict("Evidence cannot be added to a complaint that is already resolved or closed.");
      }
      await complaints.setImage(client, input.complaintId, stored.key);
      await audit.recordAudit(client, "complaint_evidence_uploaded", input.actor.id, row.user_id, {
        complaint_id: input.complaintId,
      });
      return (await complaints.findById(input.complaintId, client)) as ComplaintRow;
    });
  } catch (error) {
    await discardOrphan(stored.key);
    throw error;
  }
}

export async function listComplaints(filters: Parameters<typeof complaints.listComplaints>[0]) {
  const [page, counts] = await Promise.all([complaints.listComplaints(filters), complaints.statusCounts()]);
  return {
    items: page.items.map(adminComplaint),
    total: page.total,
    // Whole-queue totals per status, independent of the filter and page shown.
    counts,
  };
}

export async function getComplaintStatistics() {
  return complaints.complaintStatistics();
}
