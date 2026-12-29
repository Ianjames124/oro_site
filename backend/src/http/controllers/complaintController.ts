/**
 * Complaints: filing, responding, status changes and evidence photos.
 *
 * A complaint can name neighbours and describe disputes, so reads are scoped:
 * a resident sees their own, an administrator sees the queue, and evidence
 * images are streamed only to someone entitled to the complaint.
 *
 * Filing is multipart, because that is what both existing clients send: the
 * text fields and an optional photo arrive in one request.
 */
import type { Context } from "hono";
import { COMPLAINT_CATEGORIES, COMPLAINT_STATUSES } from "../../config/constants.ts";
import { env } from "../../config/env.ts";
import { badRequest, forbidden, validationFailed } from "../../errors/AppError.ts";
import { assertCanAccessUser, type AppEnv } from "../../middleware/auth.ts";
import {
  paginationSchema,
  parseBody,
  parseIdParam,
  parseQuery,
  requestKeySchema,
  toLimitOffset,
  z,
} from "../../middleware/validate.ts";
import * as complaints from "../../services/complaintService.ts";
import * as residentService from "../../services/residentService.ts";
import * as storage from "../../services/storageService.ts";
import { created, ok } from "../respond.ts";

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

type ComplaintFields = {
  userId: number | null;
  category: string;
  subject: string | null;
  complaintText: string;
  requestKey: string | undefined;
  image: File | null;
};

/**
 * Reads the filing fields from either a multipart form or a JSON body.
 *
 * The web and mobile clients both post multipart; JSON is accepted so an
 * integration without a file can use the same route.
 */
async function readComplaintFields(c: Context<AppEnv>): Promise<ComplaintFields> {
  const contentType = c.req.header("content-type") ?? "";
  const errors: Record<string, string> = {};

  let raw: Record<string, unknown>;
  let image: File | null = null;

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData();
    raw = Object.fromEntries(
      [...form.entries()].filter(([, value]) => typeof value === "string"),
    );
    const file = form.get("image");
    if (file instanceof File && file.size > 0) image = file;
  } else {
    try {
      raw = (await c.req.json()) as Record<string, unknown>;
    } catch {
      throw badRequest("Send the complaint as a form or a JSON body.");
    }
  }

  const category = String(raw.category ?? "").trim();
  const subjectRaw = raw.subject === undefined || raw.subject === null ? "" : String(raw.subject).trim();
  const text = String(raw.complaint_text ?? raw.description ?? "").trim();

  if (!(COMPLAINT_CATEGORIES as readonly string[]).includes(category)) errors.category = "Choose a complaint category.";
  if (subjectRaw !== "" && [...subjectRaw].length > 180) {
    errors.subject = "Keep the subject within 180 characters.";
  }
  if (text === "" || [...text].length > 5000 || CONTROL_CHARS.test(text)) {
    errors.complaint_text = "Describe your complaint in at most 5000 characters.";
  }
  if (image && image.size > env.maxUploadBytes) {
    errors.image = `Attach an image of at most ${Math.floor(env.maxUploadBytes / 1_000_000)} MB.`;
  }
  const requestKey = raw.request_key === undefined || raw.request_key === "" ? undefined : requestKeySchema.safeParse(raw.request_key);
  if (requestKey && !requestKey.success) errors.request_key = "Invalid request retry identifier.";
  if (Object.keys(errors).length > 0) {
    throw validationFailed("Please correct the highlighted fields.", Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, [v]])));
  }

  const userIdRaw = raw.user_id === undefined || raw.user_id === null ? null : Number(raw.user_id);
  return {
    userId: userIdRaw !== null && Number.isInteger(userIdRaw) ? userIdRaw : null,
    category,
    subject: subjectRaw === "" ? null : subjectRaw,
    complaintText: text,
    requestKey: requestKey?.success ? requestKey.data : undefined,
    image,
  };
}

async function evidenceOf(image: File | null) {
  return image ? { bytes: new Uint8Array(await image.arrayBuffer()) } : null;
}

export async function createComplaint(c: Context<AppEnv>) {
  const user = c.get("user");
  const fields = await readComplaintFields(c);
  // A supplied user_id must be the caller's own: a resident files for
  // themselves, and an administrator uses the walk-in route.
  if (fields.userId !== null) assertCanAccessUser(user, fields.userId);

  const { complaint, replayed } = await complaints.createComplaint({
    actor: user,
    category: fields.category,
    subject: fields.subject,
    complaintText: fields.complaintText,
    requestKey: fields.requestKey,
    evidence: await evidenceOf(fields.image),
  });
  const body = { complaint: complaints.residentComplaint(complaint), replayed };
  return replayed
    ? ok(c, body, "This complaint was already submitted.")
    : created(c, body, "Your complaint was filed.");
}

export async function createWalkInComplaint(c: Context<AppEnv>) {
  const fields = await readComplaintFields(c);
  if (fields.userId === null) {
    throw badRequest("A walk-in complaint must identify the resident's account.");
  }

  const complaint = await complaints.createWalkInComplaint({
    actor: c.get("user"),
    userId: fields.userId,
    category: fields.category,
    subject: fields.subject,
    complaintText: fields.complaintText,
    evidence: await evidenceOf(fields.image),
  });
  return created(c, { complaint: complaints.adminComplaint(complaint) }, "Walk-in complaint recorded.");
}

const expectation = {
  expected_revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expected_status: z.enum(COMPLAINT_STATUSES).optional(),
};
const needsExpectation = (b: { expected_revision?: string; expected_status?: string }) =>
  b.expected_revision !== undefined || b.expected_status !== undefined;
const expectationMessage = { message: "Send expected_revision (or expected_status) from the complaint you reviewed.", path: ["expected_revision"] };

const respondSchema = z
  .object({
    id: z.coerce.number().int().positive(),
    response: z.string().trim().min(1).max(5000),
    ...expectation,
  })
  .refine(needsExpectation, expectationMessage);

export async function respond(c: Context<AppEnv>) {
  const body = await parseBody(c, respondSchema);
  const complaint = await complaints.respondToComplaint({
    actor: c.get("user"),
    complaintId: body.id,
    response: body.response,
    expected: { revision: body.expected_revision, status: body.expected_status },
  });
  return ok(c, { complaint: complaints.adminComplaint(complaint) }, "Response recorded.");
}

const statusSchema = z
  .object({
    id: z.coerce.number().int().positive(),
    status: z.enum(COMPLAINT_STATUSES),
    resolution: z.string().trim().max(5000).nullable().optional(),
    closure_reason: z.string().trim().max(32).nullable().optional(),
    ...expectation,
  })
  .refine(needsExpectation, expectationMessage);

export async function updateStatus(c: Context<AppEnv>) {
  const body = await parseBody(c, statusSchema);
  const result = await complaints.updateComplaintStatus({
    actor: c.get("user"),
    complaintId: body.id,
    nextStatus: body.status,
    expected: { revision: body.expected_revision, status: body.expected_status },
    resolution: body.resolution ?? null,
    closureReason: body.closure_reason ?? null,
  });
  return ok(
    c,
    { complaint: complaints.adminComplaint(result.complaint), replayed: result.replayed },
    "Complaint updated.",
  );
}

/** Attaches a photograph to a complaint that was already filed. */
export async function attachEvidence(c: Context<AppEnv>) {
  const complaintId = parseIdParam(c);
  const form = await c.req.formData();
  const file = form.get("image");
  if (!(file instanceof File) || file.size === 0) throw badRequest("Attach an image file.");
  if (file.size > env.maxUploadBytes) {
    throw badRequest(`Attach an image of at most ${Math.floor(env.maxUploadBytes / 1_000_000)} MB.`);
  }

  const user = c.get("user");
  const row = await complaints.attachComplaintEvidence({
    actor: user,
    complaintId,
    bytes: new Uint8Array(await file.arrayBuffer()),
  });
  const complaint = user.role === "admin" ? complaints.adminComplaint(row) : complaints.residentComplaint(row);
  return ok(c, { complaint }, "Evidence attached.");
}

/**
 * Streams a complaint's evidence image.
 *
 * Authorization is re-checked by loading the complaint as this caller, so a
 * guessed complaint id reveals nothing.
 */
export async function serveImage(c: Context<AppEnv>) {
  const complaint = await complaints.loadAuthorizedComplaint(parseIdParam(c), c.get("user"));
  if (!complaint.image) {
    return ok(c, { has_image: false }, "No image is attached to this complaint.");
  }

  const file = await storage.readObject(complaint.image, storage.NAMESPACES.complaintEvidence);
  return c.body(
    file.body as unknown as ArrayBuffer,
    200,
    storage.privateFileHeaders(file.contentType, file.sizeBytes),
  );
}

export function getCategories(c: Context<AppEnv>) {
  return ok(c, { categories: COMPLAINT_CATEGORIES }, "Complaint categories loaded.");
}

/** One of the caller's own complaints, for the resident's detail screen. */
export async function getMyComplaint(c: Context<AppEnv>) {
  const complaint = await complaints.getComplaintDetails(parseIdParam(c), c.get("user"));
  return ok(c, { complaint }, "Complaint loaded.");
}

// -- Reads -------------------------------------------------------------------

export async function getUserComplaints(c: Context<AppEnv>) {
  const user = c.get("user");
  const targetId = parseIdParam(c);
  assertCanAccessUser(user, targetId);
  const rows = await complaints.getResidentComplaints(targetId);
  return ok(c, { complaints: rows }, "Complaints loaded.");
}

export async function getMyComplaints(c: Context<AppEnv>) {
  const rows = await complaints.getResidentComplaints(c.get("user").id);
  return ok(c, { complaints: rows }, "Complaints loaded.");
}

const listQuerySchema = paginationSchema.extend({
  status: z.enum(COMPLAINT_STATUSES).optional(),
  category: z.string().trim().max(100).optional(),
  search: z.string().trim().max(120).optional(),
});

export async function getAllComplaints(c: Context<AppEnv>) {
  const query = parseQuery(c, listQuerySchema);
  const { limit, offset } = toLimitOffset(query);
  const result = await complaints.listComplaints({
    status: query.status,
    category: query.category,
    search: query.search,
    limit,
    offset,
  });
  return ok(c, result, "Complaints loaded.");
}

export async function getComplaint(c: Context<AppEnv>) {
  const complaint = await complaints.getComplaintDetails(parseIdParam(c), c.get("user"));
  return ok(c, { complaint }, "Complaint loaded.");
}

export async function getStatistics(c: Context<AppEnv>) {
  if (c.get("user").role !== "admin") throw forbidden("Administrator access required.");
  return ok(c, await complaints.getComplaintStatistics(), "Complaint statistics loaded.");
}

export async function getResidentComplaints(c: Context<AppEnv>) {
  const result = await residentService.getResidentServiceHistory(parseIdParam(c), "complaints");
  return ok(c, result, "Resident complaints loaded.");
}
