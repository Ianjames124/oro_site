/**
 * Notifications, announcements, OCR, dashboards, activity logs and the
 * resident's own profile — the routes that do not belong to one service
 * domain.
 */
import type { Context } from "hono";
import { notFound, validationFailed } from "../../errors/AppError.ts";
import { assertCanAccessUser, type AppEnv } from "../../middleware/auth.ts";
import {
  emailSchema,
  paginationSchema,
  parseBody,
  parseIdParam,
  parseQuery,
  toLimitOffset,
  z,
} from "../../middleware/validate.ts";
import * as notificationRepo from "../../repositories/notificationRepository.ts";
import * as analytics from "../../services/analyticsService.ts";
import * as announcements from "../../services/announcementService.ts";
import * as notifications from "../../services/notificationService.ts";
import * as ocr from "../../services/ocrService.ts";
import { MAX_READ_TEXT, READ_SOURCES } from "../../services/idReader.ts";
import { SUPPORTED_ID_TYPES } from "../../config/constants.ts";
import * as profiles from "../../services/profileService.ts";
import * as storage from "../../services/storageService.ts";
import { created, legacyPagination, ok } from "../respond.ts";
import * as activity from "../../services/activityLogService.ts";
import { env } from "../../config/env.ts";
import { badRequest } from "../../errors/AppError.ts";

const daysSchema = z.object({ days: z.coerce.number().int().min(1).max(365).optional() });

// -- Profile ---------------------------------------------------------------------

export async function getOwnProfile(c: Context<AppEnv>) {
  return ok(c, await profiles.getProfile(c.get("user")), "Profile loaded.");
}

export async function updateOwnProfile(c: Context<AppEnv>) {
  const body = await parseBody(
    c,
    z.object({
      name: z.string().trim().max(120).optional(),
      phone_number: z.string().trim().max(40).optional(),
    }),
  );
  const result = await profiles.updateProfile({ actor: c.get("user"), payload: body });
  return ok(c, result, "Profile updated.");
}

export async function uploadPhoto(c: Context<AppEnv>) {
  const form = await c.req.formData();
  const file = form.get("photo") ?? form.get("image");
  if (!(file instanceof File) || file.size === 0) throw badRequest("Attach a photo.");
  if (file.size > env.maxUploadBytes) {
    throw badRequest(`Attach a photo of at most ${Math.floor(env.maxUploadBytes / 1_000_000)} MB.`);
  }

  const result = await profiles.setProfilePhoto({
    actor: c.get("user"),
    bytes: new Uint8Array(await file.arrayBuffer()),
  });
  return ok(c, result, "Profile photo updated.");
}

export async function removePhoto(c: Context<AppEnv>) {
  return ok(c, await profiles.removeProfilePhoto(c.get("user")), "Profile photo removed.");
}

/**
 * Streams a profile photo.
 *
 * A resident reads their own; an administrator may read any, because the photo
 * is part of the record they review.
 */
export async function servePhoto(c: Context<AppEnv>) {
  const user = c.get("user");
  const requested = parseQuery(c, z.object({ user_id: z.coerce.number().int().positive().optional() }));
  const targetId = requested.user_id ?? user.id;
  if (targetId !== user.id) assertCanAccessUser(user, targetId);

  const file = await profiles.readProfilePhoto(targetId);
  return c.body(
    file.body as unknown as ArrayBuffer,
    200,
    storage.privateFileHeaders(file.contentType, file.sizeBytes),
  );
}

// -- Notifications ------------------------------------------------------------------

export async function listNotifications(c: Context<AppEnv>) {
  // The dashboard page asks for `limit`; other callers use `page_size`. Both are honoured.
  const query = parseQuery(
    c,
    z.object({
      page: z.coerce.number().int().min(1).default(1),
      page_size: z.coerce.number().int().min(1).max(100).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      status: z.enum(["success", "failed", "pending", "uncertain"]).optional(),
      type: z.enum(["email", "sms", "in_app"]).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      search: z.string().trim().max(120).optional(),
    }),
  );
  const pageSize = query.limit ?? query.page_size ?? 20;
  const logs = await notificationRepo.listNotificationLogs({
    status: query.status,
    type: query.type,
    date: query.date,
    search: query.search || undefined,
    limit: pageSize,
    offset: (query.page - 1) * pageSize,
  });
  return ok(
    c,
    {
      notifications: logs.items,
      pagination: legacyPagination(query.page, pageSize, logs.total),
    },
    "Notifications loaded.",
  );
}

// -- A resident's own notifications ---------------------------------------------------

const myListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(50),
  unread: z.enum(["true", "false"]).optional(),
});

export async function myNotifications(c: Context<AppEnv>) {
  const query = parseQuery(c, myListSchema);
  const result = await notifications.getUserNotifications(c.get("user").id, {
    page: query.page,
    limit: query.limit,
    unreadOnly: query.unread === "true",
  });
  return ok(c, result, "Notifications loaded.");
}

export async function myUnreadCount(c: Context<AppEnv>) {
  const result = await notifications.getUserNotifications(c.get("user").id, { limit: 1 });
  return ok(c, { unread_count: result.unread_count }, "Unread count loaded.");
}

export async function myNotification(c: Context<AppEnv>) {
  const notification = await notifications.getUserNotification(c.get("user").id, parseIdParam(c));
  return ok(c, { notification }, "Notification loaded.");
}

export async function markMyNotificationRead(c: Context<AppEnv>) {
  const result = await notifications.markUserNotificationRead(c.get("user").id, parseIdParam(c));
  return ok(c, result, "Notification marked as read.");
}

export async function markAllMyNotificationsRead(c: Context<AppEnv>) {
  return ok(c, await notifications.markAllUserNotificationsRead(c.get("user").id), "All notifications marked as read.");
}

export async function notificationAnalytics(c: Context<AppEnv>) {
  const query = parseQuery(c, daysSchema);
  return ok(
    c,
    { analytics: await analytics.getNotificationStatistics(query.days ?? 30) },
    "Notification analytics loaded.",
  );
}

export async function recentNotifications(c: Context<AppEnv>) {
  const logs = await notificationRepo.listNotificationLogs({ limit: 10, offset: 0 });
  return ok(c, { notifications: logs.items, total: logs.total }, "Recent notifications loaded.");
}

export async function scheduledNotifications(c: Context<AppEnv>) {
  const query = parseQuery(
    c,
    z.object({ status: z.enum(["pending", "sent", "failed", "cancelled"]).optional() }),
  );
  const rows = await notificationRepo.listScheduledNotifications({
    status: query.status,
    limit: 200,
    offset: 0,
  });
  return ok(
    c,
    { notifications: rows.items, total: rows.total, capabilities: notifications.scheduledCapabilities() },
    "Scheduled notifications loaded.",
  );
}

export async function notificationDetail(c: Context<AppEnv>) {
  const id = parseIdParam(c);
  const row = await notificationRepo.findNotificationLog(id);
  if (!row) throw notFound("Notification log entry not found.");
  // The log entry plus its whole retry chain, which is what the detail dialog draws.
  const chain = await notificationRepo.findRetryChain(id);
  return ok(
    c,
    { notification: row, root_id: chain?.root_id ?? row.id, timeline: chain?.timeline ?? [row] },
    "Notification loaded.",
  );
}

// The dashboard sends `notification_id`; `notification_log_id` is the original name. Either works.
const retrySchema = z
  .object({
    notification_id: z.coerce.number().int().positive().optional(),
    notification_log_id: z.coerce.number().int().positive().optional(),
    /** The administrator has checked an uncertain delivery and wants it sent again. */
    confirm_uncertain: z.boolean().optional(),
  })
  .refine((b) => b.notification_id !== undefined || b.notification_log_id !== undefined, {
    message: "Choose the notification to retry.",
    path: ["notification_id"],
  });

export async function retryNotification(c: Context<AppEnv>) {
  const body = await parseBody(c, retrySchema);
  const result = await notifications.retryFailedNotification(
    c.get("user"),
    (body.notification_id ?? body.notification_log_id) as number,
    body.confirm_uncertain === true,
  );
  // The result reports what the provider actually said; a retry that was not
  // accepted is recorded as failed, not as sent.
  return ok(
    c,
    { notification: result },
    result.status === "success"
      ? "The notification was delivered."
      : result.payload_json?.state === "unknown"
        ? "It is not known whether the retry was delivered. Check before sending it again."
        : "The retry was not accepted.",
  );
}

// The dashboard form sends message/scheduled_for; the API's own names are body/send_at.
// The time must carry an explicit offset (the dashboard converts local time to UTC first).
const scheduleSchema = z
  .object({
    user_id: z.coerce.number().int().positive().nullable().optional(),
    type: z.enum(["email", "sms"]).default("email"),
    recipient: z.string().trim().max(255),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(10_000).optional(),
    message: z.string().trim().min(1).max(10_000).optional(),
    send_at: z.string().datetime({ offset: true }).optional(),
    scheduled_for: z.string().datetime({ offset: true }).optional(),
    template_type: z.string().trim().max(60).optional(),
  })
  .refine((b) => b.body !== undefined || b.message !== undefined, { message: "Enter the message.", path: ["body"] })
  .refine((b) => b.send_at !== undefined || b.scheduled_for !== undefined, {
    message: "Choose when to send it, with a time zone (for example 2026-12-31T09:00:00+08:00).",
    path: ["send_at"],
  });

export async function scheduleNotification(c: Context<AppEnv>) {
  const body = await parseBody(c, scheduleSchema);
  if (body.type !== "email") {
    throw validationFailed("Only email can be scheduled. SMS is not supported.", { type: ["Only email is supported."] });
  }
  const recipient = emailSchema.safeParse(body.recipient);
  if (!recipient.success) throw validationFailed("Enter a valid recipient email address.", { recipient: ["Invalid email address."] });
  const scheduled = await notifications.scheduleNotification({
    actor: c.get("user"),
    userId: body.user_id ?? null,
    recipient: recipient.data,
    subject: body.subject,
    body: (body.body ?? body.message) as string,
    sendAt: new Date((body.send_at ?? body.scheduled_for) as string),
    templateType: body.template_type,
  });
  return created(c, { scheduled_notification: scheduled }, "Notification scheduled.");
}

// -- Administrator alerts -------------------------------------------------------------

/** Where each kind of alert leads in the dashboard (the bell only follows this fixed list). */
const ALERT_DESTINATIONS: Record<string, string> = {
  appointment: "/appointments",
  document: "/documents",
  complaint: "/complaints",
  verification: "/verification-queue",
};

const cut = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

export async function listAlerts(c: Context<AppEnv>) {
  // The bell shows the latest 30; the unread count and snapshot cover every open alert.
  const view = await notifications.getAdminAlertFeed(c.get("user").id, 30);
  return ok(
    c,
    {
      alerts: view.alerts.map((a) => ({
        type: a.source_type,
        id: a.source_id,
        destination: ALERT_DESTINATIONS[a.source_type],
        title: cut(a.title, 100),
        message: cut(a.detail ?? "", 200),
        created_at: new Date(a.created_at).toISOString(),
        age_seconds: Math.max(0, Math.floor((Date.now() - new Date(a.created_at).getTime()) / 1000)),
        read: a.read,
      })),
      unread_count: view.unread_count,
      snapshot: view.snapshot,
    },
    "Alerts loaded.",
  );
}

const alertKind = z.enum(["appointment", "document", "complaint", "verification"]);
// One alert ({type,id}; the older {source_type,source_id} also works) or all of them ({all,snapshot}).
const alertReadSchema = z.union([
  z.object({ all: z.literal(true), snapshot: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ type: alertKind, id: z.coerce.number().int().positive() }),
  z.object({ source_type: alertKind, source_id: z.coerce.number().int().positive() }),
]);

export async function markAlertRead(c: Context<AppEnv>) {
  const body = await parseBody(c, alertReadSchema);
  const adminId = c.get("user").id;
  if ("all" in body) {
    const marked = await notifications.markAllAdminAlertsRead(adminId, body.snapshot);
    return ok(c, { read: true, marked }, "All alerts marked as read.");
  }
  const type = "type" in body ? body.type : body.source_type;
  const id = "id" in body ? body.id : body.source_id;
  await notifications.markAdminAlertAsRead(adminId, type, id);
  return ok(c, { read: true }, "Alert marked as read.");
}

// -- Announcements -----------------------------------------------------------------------

export async function listPublishedAnnouncements(c: Context<AppEnv>) {
  return ok(c, await announcements.listPublishedAnnouncements(), "Announcements loaded.");
}

export async function listAllAnnouncements(c: Context<AppEnv>) {
  return ok(c, await announcements.listAllAnnouncements(), "Announcements loaded.");
}

const announcementSchema = z.object({
  title: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(5000),
});

export async function createAnnouncement(c: Context<AppEnv>) {
  const body = await parseBody(c, announcementSchema);
  const announcement = await announcements.createAnnouncement({
    actor: c.get("user"),
    payload: body,
  });
  return created(c, { announcement }, "Announcement published.");
}

export async function updateAnnouncement(c: Context<AppEnv>) {
  const body = await parseBody(
    c,
    announcementSchema.extend({ id: z.coerce.number().int().positive() }),
  );
  const announcement = await announcements.updateAnnouncement({
    actor: c.get("user"),
    announcementId: body.id,
    payload: body,
  });
  return ok(c, { announcement }, "Announcement updated.");
}

export async function updateAnnouncementStatus(c: Context<AppEnv>) {
  const body = await parseBody(
    c,
    z.object({ id: z.coerce.number().int().positive(), is_active: z.boolean() }),
  );
  const announcement = await announcements.setAnnouncementStatus({
    actor: c.get("user"),
    announcementId: body.id,
    isActive: body.is_active,
  });
  return ok(
    c,
    { announcement },
    body.is_active ? "Announcement published." : "Announcement withdrawn.",
  );
}

// -- OCR -------------------------------------------------------------------------------------

const ID_TYPE_FIELD = "id_type";

/**
 * Reads an uploaded ID photo.
 *
 * The response keeps the legacy OCR envelope, including
 * `document_validation.authenticity_verified`, which is always false: this
 * system reads text, it does not authenticate documents.
 */
async function runExtraction(c: Context<AppEnv>, userId: number | null, subjectKey: string) {
  const form = await c.req.formData();
  const image = form.get("image");
  const idType = String(form.get(ID_TYPE_FIELD) ?? "").trim();
  if (!(image instanceof File) || image.size === 0) throw badRequest("Attach a photo of your ID.");

  const result = await ocr.extractIdentityDocument({
    bytes: new Uint8Array(await image.arrayBuffer()),
    idType,
    userId,
    subjectKey,
  });

  return c.json(
    {
      success: result.success,
      message: result.message,
      data: result.data,
      confidence: result.confidence,
      raw_text: result.raw_text,
      processing_time_ms: result.processing_time_ms,
      document_validation: result.document_validation,
    },
    result.success ? 200 : 422,
  );
}

export async function extractId(c: Context<AppEnv>) {
  const user = c.get("user");
  return runExtraction(c, user.id, `user:${user.id}`);
}

/**
 * The registration path, used before an account exists.
 *
 * It never accepts an account id: a guest cannot attribute an extraction to
 * somebody else's account. The rate limit is keyed on the caller's network
 * address instead.
 */
export async function registerExtractId(c: Context<AppEnv>) {
  // Resolved by the server adapter (config/clientAddress.ts); a forwarded header here would be the caller's own claim.
  return runExtraction(c, null, `guest:${c.env?.trustedPeer ?? "unattributed"}`);
}

const readIdSchema = z
  .object({
    id_type: z.enum(SUPPORTED_ID_TYPES, { message: "Choose a National ID, driver's licence or postal ID." }),
    source: z.enum(READ_SOURCES),
    text: z.string().min(1).max(MAX_READ_TEXT, "Too many words were found in this photo. Take a photo of the ID only."),
  })
  .strict();

/**
 * Fields from what the phone read on the ID: its QR code, or the words on it.
 *
 * Open to guests, because registration happens before an account exists. It
 * looks nothing up and answers only from the text it was given.
 */
export async function readId(c: Context<AppEnv>) {
  const body = await parseBody(c, readIdSchema);
  const reading = await ocr.readIdText(body, `guest:${c.env?.trustedPeer ?? "unattributed"}`);
  return ok(c, { reading }, "Details were read from the ID. Check every one before continuing.");
}

export async function ocrAnalytics(c: Context<AppEnv>) {
  const query = parseQuery(c, daysSchema);
  return ok(c, await ocr.getOcrAnalytics(query.days ?? 30), "OCR analytics loaded.");
}

export async function ocrRecent(c: Context<AppEnv>) {
  const recent = await ocr.getRecentOcrLogs(50);
  return ok(c, { scans: recent.logs }, "Recent OCR records loaded.");
}

export async function ocrDetail(c: Context<AppEnv>) {
  return ok(c, await ocr.getOcrLogDetail(parseIdParam(c)), "OCR record loaded.");
}

// -- Dashboards and reports ----------------------------------------------------------------

export async function dashboard(c: Context<AppEnv>) {
  return ok(c, await analytics.getDashboardStatistics(), "Dashboard statistics loaded.");
}

export async function appointmentStatistics(c: Context<AppEnv>) {
  const query = parseQuery(c, daysSchema);
  return ok(
    c,
    await analytics.getAppointmentStatistics(query.days ?? 30),
    "Appointment statistics loaded.",
  );
}

export async function documentStatistics(c: Context<AppEnv>) {
  const query = parseQuery(c, daysSchema);
  return ok(
    c,
    await analytics.getDocumentStatistics(query.days ?? 30),
    "Document statistics loaded.",
  );
}

export async function financialStatistics(c: Context<AppEnv>) {
  const query = parseQuery(c, daysSchema);
  return ok(
    c,
    await analytics.getFinancialStatistics(query.days ?? 30),
    "Financial statistics loaded.",
  );
}

export async function systemReport(c: Context<AppEnv>) {
  const query = parseQuery(
    c,
    z.object({
      period: z.enum(["daily", "weekly", "monthly", "yearly"]).optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    }),
  );
  return ok(
    c,
    await analytics.generateSystemReport({
      period: query.period ?? "monthly",
      from: query.from,
      to: query.to,
    }),
    "Report generated.",
  );
}

// -- Activity log ---------------------------------------------------------------------------

export async function activityLogs(c: Context<AppEnv>) {
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date.");
  const query = parseQuery(
    c,
    z.object({
      page: z.coerce.number().int().min(1).default(1),
      // The admin screen sends `limit`; `page_size` is the API-wide spelling.
      limit: z.coerce.number().int().min(1).max(100).optional(),
      page_size: z.coerce.number().int().min(1).max(100).optional(),
      search: z.string().trim().max(120).optional(),
      actor_id: z.coerce.number().int().positive().optional(),
      actor_user_id: z.coerce.number().int().positive().optional(),
      action: z.string().trim().max(120).optional(),
      action_type: z.string().trim().max(120).optional(),
      module: z.enum([...activity.ACTIVITY_MODULES, "other"]).optional(),
      date_from: date.optional(),
      date_to: date.optional(),
    }),
  );
  const limit = query.limit ?? query.page_size ?? 20;
  const result = await activity.listActivity({
    search: query.search,
    actorId: query.actor_id ?? query.actor_user_id,
    action: query.action || query.action_type || undefined,
    module: query.module,
    dateFrom: query.date_from,
    dateTo: query.date_to,
    limit,
    offset: (query.page - 1) * limit,
  });
  return ok(
    c,
    {
      items: result.items,
      total: result.total,
      pagination: legacyPagination(query.page, limit, result.total),
    },
    "Activity log loaded.",
  );
}

export async function activityLogSummary(c: Context<AppEnv>) {
  return ok(c, { summary: await activity.activitySummary() }, "Activity summary loaded.");
}

export async function activityLogDetail(c: Context<AppEnv>) {
  const item = await activity.activityDetail(parseIdParam(c));
  if (!item) throw notFound("Activity log entry not found.");
  return ok(c, { item }, "Activity log entry loaded.");
}

export async function recentActivity(c: Context<AppEnv>) {
  return ok(c, { activity: await analytics.getRecentActivity(20) }, "Recent activity loaded.");
}
