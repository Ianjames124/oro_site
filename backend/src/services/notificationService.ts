/**
 * Notifications.
 *
 * Coordination rule between the database and the mail provider: an in-app
 * notice is written inside the same transaction as the change it announces, and
 * an email is *queued* in that transaction, never sent from it. Sending happens
 * afterwards, through the queue, so a rolled-back transaction can never leave a
 * resident with an email about something that did not happen — and a provider
 * outage can never roll back the resident's appointment.
 */
import { pool } from "../database/pool.ts";
import type { Queryable } from "../database/pool.ts";
import { signal } from "../realtime/events.ts";
import { withTransaction } from "../database/transaction.ts";
import { conflict, notFound, validationFailed } from "../errors/AppError.ts";
import * as notifications from "../repositories/notificationRepository.ts";
import * as users from "../repositories/userRepository.ts";
import * as audit from "../repositories/auditRepository.ts";
import type { AuthenticatedUser, NotificationLogRow, ScheduledNotificationRow } from "../types/models.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { plainEmail, sendEmail } from "./mailService.ts";

/**
 * Sends, and always comes back with an outcome. An unexpected error may have come
 * after the provider took the message, so it counts as unknown, not as a refusal.
 */
async function deliver(to: string, subject: string, body: string): Promise<Awaited<ReturnType<typeof sendEmail>>> {
  try {
    return await sendEmail({ to, ...plainEmail(subject, body) });
  } catch (err) {
    const reason = err instanceof Error ? err.name : "unknown_error";
    console.error(`[notifications] delivery outcome unknown (${reason})`);
    return { state: "unknown", providerResponse: `unexpected_error: ${reason}` };
  }
}

/** Writes an in-app notice. Call inside the transaction that caused it. */
export async function notifyUser(
  client: Queryable,
  userId: number,
  title: string,
  message: string,
): Promise<void> {
  await notifications.insertUserNotification(client, userId, title, message);
  await signal(client, { to: "user", user: userId, topic: "notices" });
}

/**
 * Queues an email for delivery. Also inside the causing transaction: the row is
 * the outbox entry, and nothing is sent until it commits.
 */
export async function queueEmail(
  client: Queryable,
  input: {
    userId: number | null;
    recipient: string;
    subject: string;
    body: string;
    templateType: string;
    sendAt?: Date;
  },
): Promise<ScheduledNotificationRow> {
  return notifications.insertScheduledNotification(client, {
    userId: input.userId,
    type: "email",
    recipient: input.recipient,
    payload: { subject: input.subject, body: input.body },
    templateType: input.templateType,
    scheduledFor: input.sendAt ?? new Date(),
  });
}

/** Writes the in-app notice and queues the matching email together. */
export async function notifyAndEmail(
  client: Queryable,
  input: { userId: number; recipient: string; title: string; message: string; templateType: string },
): Promise<void> {
  await notifyUser(client, input.userId, input.title, input.message);
  await queueEmail(client, {
    userId: input.userId,
    recipient: input.recipient,
    subject: input.title,
    body: input.message,
    templateType: input.templateType,
  });
}

/** A resident's notices, newest first, with the unread total for their badge. */
export async function getUserNotifications(
  userId: number,
  opts: { page?: number; limit?: number; unreadOnly?: boolean } = {},
) {
  const limit = opts.limit ?? 50;
  const page = opts.page ?? 1;
  const [rows, counts] = await Promise.all([
    notifications.listUserNotifications(userId, { limit, offset: (page - 1) * limit, unreadOnly: opts.unreadOnly }),
    notifications.countUserNotifications(userId),
  ]);
  const total = opts.unreadOnly ? counts.unread : counts.total;
  return {
    notifications: rows.map(residentNotice),
    unread_count: counts.unread,
    pagination: { page, limit, total, pages: total > 0 ? Math.ceil(total / limit) : 1 },
  };
}

function residentNotice(row: import("../types/models.ts").UserNotificationRow) {
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    created_at: row.created_at,
    read: row.read_at !== null,
    read_at: row.read_at,
  };
}

export async function getUserNotification(userId: number, id: number) {
  const row = await notifications.findUserNotification(userId, id);
  // The same answer for "not yours" and "does not exist": ids reveal nothing.
  if (!row) throw notFound("Notification not found.");
  return residentNotice(row);
}

export async function markUserNotificationRead(userId: number, id: number) {
  const row = await notifications.markUserNotificationRead(userId, id);
  if (!row) throw notFound("Notification not found.");
  return { notification: residentNotice(row), unread_count: (await notifications.countUserNotifications(userId)).unread };
}

export async function markAllUserNotificationsRead(userId: number) {
  const updated = await notifications.markAllUserNotificationsRead(userId);
  return { updated, unread_count: (await notifications.countUserNotifications(userId)).unread };
}

// -- Scheduled delivery ---------------------------------------------------------------

let dispatcherActive = false;
/** Set by the process that runs the delivery loop, so the admin page can report it honestly. */
export function setDispatcherActive(active: boolean): void {
  dispatcherActive = active;
}
export function scheduledCapabilities() {
  return {
    dispatch_available: dispatcherActive,
    record_creation_supported: true,
    edit_supported: false,
    cancel_supported: false,
  };
}

/**
 * Sends one immediate email and records the attempt.
 *
 * Used for time-critical messages such as a login OTP, where queueing would
 * make the code arrive too late to be useful. The log records the real
 * provider outcome, including `unknown`.
 */
export async function sendEmailNotification(input: {
  userId: number | null;
  recipient: string;
  subject: string;
  body: string;
  templateType: string;
}): Promise<{ delivered: boolean; outcome: string }> {
  const outcome = await sendEmail({ to: input.recipient, ...plainEmail(input.subject, input.body) });

  await notifications.recordNotificationLog(pool, {
    userId: input.userId,
    type: "email",
    recipient: input.recipient,
    message: input.subject,
    // Only a provider acceptance counts as success. 'unknown' is recorded as
    // failed-with-evidence so it is visible for review rather than assumed sent.
    status: outcome.state === "accepted" ? "success" : "failed",
    providerResponse: outcome.providerResponse,
    payload: { subject: input.subject, state: outcome.state },
    templateType: input.templateType,
  });

  return { delivered: outcome.state === "accepted", outcome: outcome.state };
}

/**
 * Closes deliveries that a server stop left half done. Whether those messages went
 * out cannot be known, so they are recorded as unknown for an administrator to
 * check. Nothing is sent again from here.
 */
export async function closeInterruptedDeliveries(): Promise<number> {
  return withTransaction(async (client) => {
    const interrupted = await notifications.closeInterruptedDispatches(client);
    for (const row of interrupted) {
      const subject = row.payload_json.subject;
      await notifications.recordNotificationLog(client, {
        userId: row.user_id,
        type: row.type,
        recipient: row.recipient,
        message: typeof subject === "string" ? subject : "OroConnect notification",
        status: "failed",
        providerResponse: notifications.INTERRUPTED_RESPONSE,
        payload: { schedule_id: row.id, state: "unknown" },
        templateType: row.template_type,
      });
    }
    return interrupted.length + (await notifications.closeInterruptedRetries(client));
  });
}

/**
 * Drains the due scheduled notifications, after closing any interrupted ones.
 *
 * Each message is claimed in its own transaction with FOR UPDATE SKIP LOCKED,
 * so concurrent workers never claim the same row and a message is sent at most
 * once per claim. Called by scripts/process-notifications.ts, which a scheduled
 * Neon Function Trigger or an external cron invokes.
 */
export async function processScheduledNotifications(
  actorUserId: number,
  maxMessages = 50,
): Promise<{ processed: number; accepted: number; failed: number; unknown: number; interrupted: number }> {
  const summary = { processed: 0, accepted: 0, failed: 0, unknown: 0, interrupted: await closeInterruptedDeliveries() };
  if (summary.interrupted > 0) {
    console.warn(`[notifications] ${summary.interrupted} interrupted delivery(ies) recorded as uncertain; not sent again`);
  }

  for (let i = 0; i < maxMessages; i += 1) {
    // Claim.
    const claimed = await withTransaction(async (client) =>
      notifications.claimDueNotification(client, actorUserId),
    );
    if (!claimed) break;

    summary.processed += 1;

    const payload = claimed.payload_json as { subject?: string; body?: string };
    const subject = typeof payload.subject === "string" ? payload.subject : "OroConnect notification";
    const body = typeof payload.body === "string" ? payload.body : "";

    // Deliver outside any transaction: an external call must not hold a
    // database connection or a lock while it waits on the network.
    const outcome =
      claimed.type === "email"
        ? await deliver(claimed.recipient, subject, body)
        : // SMS is deliberately not implemented. The legacy columns exist, but
          // no provider is approved, so such a row is recorded as rejected
          // rather than silently dropped or reported as delivered.
          ({ state: "rejected", providerResponse: "sms_not_implemented" } as const);

    // Settle.
    await withTransaction(async (client) => {
      const settled = await notifications.settleDispatch(
        client,
        claimed.id,
        claimed.claim_token,
        outcome.state,
        outcome.providerResponse,
      );
      if (settled !== "settled") return;
      await notifications.recordNotificationLog(client, {
        userId: claimed.user_id,
        type: claimed.type,
        recipient: claimed.recipient,
        message: subject,
        status: outcome.state === "accepted" ? "success" : "failed",
        providerResponse: outcome.providerResponse,
        payload: { schedule_id: claimed.id, state: outcome.state },
        templateType: claimed.template_type,
      });
    });

    if (outcome.state === "accepted") summary.accepted += 1;
    else if (outcome.state === "unknown") summary.unknown += 1;
    else summary.failed += 1;
  }

  return summary;
}

/**
 * Retries a failed delivery.
 *
 * Refuses when the original succeeded, when its retry budget is spent, or when
 * a retry already exists. The retry is written down before it is sent, in the
 * transaction that holds the lock on the original, so two requests at once cannot
 * both send, and a server stop in between leaves a trace instead of a second copy.
 *
 * A message whose outcome is unknown may have arrived. It is only sent again when
 * the administrator says so explicitly (`confirmUncertain`).
 */
export async function retryFailedNotification(
  actor: AuthenticatedUser,
  logId: number,
  confirmUncertain = false,
): Promise<NotificationLogRow> {
  const { retry, subject, body } = await withTransaction(async (client) => {
    const original = await notifications.findNotificationLogForUpdate(client, logId);
    if (!original) throw notFound("Notification log entry not found.");
    if (original.delivery_state === "dispatching") {
      throw conflict("That notification is still being sent. Check its status again in a few minutes.");
    }
    if (original.status === "success") throw conflict("That notification was already delivered.");
    if (original.retry_count >= original.max_retries) {
      throw conflict(`That notification has already used all ${original.max_retries} retries.`, {
        retry_exhausted: true,
      });
    }
    if (await notifications.retryAlreadyRecorded(client, logId)) {
      throw conflict("A retry for that notification has already been recorded.");
    }
    if (original.type !== "email") throw validationFailed("Only email notifications can be retried.");
    const uncertain = original.delivery_state === "unknown";
    if (uncertain && !confirmUncertain) {
      throw conflict(
        "This email may already have been delivered. Check with the recipient or the email provider before sending it again.",
        { uncertain_delivery: true },
      );
    }

    await audit.recordAudit(client, "notification_retry_requested", actor.id, original.user_id, {
      notification_log_id: logId,
      recipient: original.recipient,
      ...(uncertain ? { uncertain_delivery_confirmed: true } : {}),
    });

    const payload = ((await notifications.findQueuedMessage(client, logId)) ?? original.payload_json ?? {}) as {
      subject?: string;
      body?: string;
    };
    const subject = typeof payload.subject === "string" ? payload.subject : original.message;
    const retry = await notifications.recordNotificationLog(client, {
      userId: original.user_id,
      retryOfId: original.id,
      type: "email",
      recipient: original.recipient,
      message: subject,
      // Not a success until the provider says so.
      status: "failed",
      providerResponse: null,
      payload: { retry_of: original.id, state: "dispatching" },
      templateType: original.template_type,
      retryCount: original.retry_count + 1,
    });
    return { retry, subject, body: typeof payload.body === "string" ? payload.body : original.message };
  });

  const outcome = await deliver(retry.recipient, subject, body);
  return withTransaction((client) =>
    notifications.settleRetryLog(client, retry.id, outcome.state, outcome.providerResponse),
  );
}

/** Schedules an email for later delivery, on an administrator's instruction. */
export async function scheduleNotification(input: {
  actor: AuthenticatedUser;
  userId: number | null;
  recipient: string;
  subject: string;
  body: string;
  sendAt: Date;
  templateType?: string;
}): Promise<ScheduledNotificationRow> {
  if (input.sendAt.getTime() < Date.now() - 60_000) {
    throw validationFailed("Choose a send time that is not in the past.");
  }
  // A scheduled message to an account must reach that account's own address.
  if (input.userId !== null) {
    const user = await users.findById(input.userId);
    if (!user) throw notFound("That account no longer exists.");
    if (user.email.toLowerCase() !== input.recipient.toLowerCase()) {
      throw validationFailed("The recipient must match the selected account's email address.");
    }
  }

  return withTransaction(async (client) => {
    const scheduled = await queueEmail(client, {
      userId: input.userId,
      recipient: input.recipient,
      subject: input.subject,
      body: input.body,
      templateType: input.templateType ?? "admin_scheduled",
      sendAt: input.sendAt,
    });
    await audit.recordAudit(client, "notification_scheduled", input.actor.id, input.userId, {
      scheduled_notification_id: scheduled.id,
      scheduled_for: input.sendAt.toISOString(),
    });
    return scheduled;
  });
}

export function getAdminAlerts(adminId: number, limit = 100) {
  return notifications.listAdminAlerts(adminId, limit);
}

/** The newest `limit` alerts, plus the unread total and a fingerprint of the unread set. */
export async function getAdminAlertFeed(adminId: number, limit: number) {
  const all = await notifications.listAdminAlerts(adminId, 1000);
  const unread = all.filter((a) => !a.read);
  return { alerts: all.slice(0, limit), unread_count: unread.length, snapshot: alertSnapshot(unread) };
}

function alertSnapshot(unread: { source_type: string; source_id: number }[]): string {
  return sha256Hex(unread.map((a) => `${a.source_type}:${a.source_id}`).sort().join("|"));
}

/**
 * Marks every open alert read, but only if the set is still the one the
 * administrator was looking at, so an alert that arrived meanwhile is not
 * silently acknowledged.
 */
export async function markAllAdminAlertsRead(adminId: number, snapshot: string): Promise<number> {
  const unread = (await notifications.listAdminAlerts(adminId, 1000)).filter((a) => !a.read);
  if (alertSnapshot(unread) !== snapshot) {
    throw conflict("New alerts arrived since you opened the list. Refresh and try again.");
  }
  await withTransaction(async (client) => {
    for (const a of unread) await notifications.markAlertRead(client, adminId, a.source_type, a.source_id);
  });
  return unread.length;
}

export async function markAdminAlertAsRead(
  adminId: number,
  sourceType: string,
  sourceId: number,
): Promise<void> {
  await withTransaction((client) => notifications.markAlertRead(client, adminId, sourceType, sourceId));
}
