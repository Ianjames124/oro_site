/**
 * Text messages.
 *
 * The same rule as for email (notificationService.ts): a message is *queued* inside the transaction that causes it and
 * sent afterwards by the worker. A rolled-back change therefore leaves no message, and a problem with SMS can never
 * undo or delay an approval, a booking, a request or a complaint. See docs/SMS.md.
 */
import { env } from "../config/env.ts";
import type { Queryable } from "../database/pool.ts";
import { withTransaction } from "../database/transaction.ts";
import { conflict, notFound, serviceUnavailable } from "../errors/AppError.ts";
import { philippineMobile } from "../middleware/validate.ts";
import { signalAfter } from "../realtime/events.ts";
import * as audit from "../repositories/auditRepository.ts";
import * as sms from "../repositories/smsRepository.ts";
import type { AuthenticatedUser } from "../types/models.ts";
import { randomToken, sha256Hex } from "../utils/crypto.ts";
import { smsText, type SmsDetails, type SmsType } from "./sms/messages.ts";
import { fetchAccount, fetchDelivery, sendViaSemaphore, type SmsAccount, type SmsOutcome } from "./sms/semaphoreTransport.ts";

/** Same-day reminders go out from this time on, Asia/Manila. */
export const REMINDER_TIME = "07:00";
/** Tries the worker makes by itself, and only after a refusal that will pass and certainly sent nothing. */
const AUTOMATIC_ATTEMPTS = 3;
const RETRY_AFTER_SECONDS = [60, 300];
/** All tries together, including those an administrator asks for. */
export const MAX_ATTEMPTS = 6;
const MESSAGES_PER_RUN = 20;
/** Semaphore allows 30 status questions a minute; at the default interval of 15 seconds this asks at most 20. */
const CHECKS_PER_RUN = 5;

// -- Queueing -------------------------------------------------------------------

export type SmsEvent<T extends SmsType> = {
  userId: number | null;
  type: T;
  relatedType: Exclude<sms.SmsRelatedType, "test">;
  relatedId: number;
  /** Tells two events of the same kind on one record apart. Leave out what can happen only once. */
  occurrence?: string;
  /** What the words of this kind of message need. */
  details: SmsDetails<T>;
};

/**
 * Queues the text message for something that happens in this transaction. Does nothing when SMS is off, when the person
 * has no account, or when the same event was queued before.
 *
 * It never fails the transaction: a database error would normally abort it, so the work is done behind a savepoint.
 */
export async function queueSms<T extends SmsType>(client: Queryable, event: SmsEvent<T>): Promise<void> {
  if (!env.sms.enabled || event.userId === null) return;
  try {
    await client.query("SAVEPOINT sms_queue");
    try {
      const person = await sms.findRecipient(client, event.userId);
      if (person) {
        const mobile = philippineMobile(person.phone_number);
        const refused = mobile === null ? "invalid_number: the account has no valid mobile number"
          : env.sms.onlyTo && !env.sms.onlyTo.has(mobile) ? "not_allowed: the number is not in SMS_ONLY_TO" : null;
        await sms.insertSms(client, {
          userId: event.userId, residentId: person.resident_id, recipient: mobile ?? person.phone_number.slice(0, 20),
          message: smsText(event.type, ...event.details),
          notificationType: event.type, relatedType: event.relatedType, relatedId: event.relatedId,
          idempotencyKey: `${event.relatedType}:${event.relatedId}:${event.type}${event.occurrence ? `:${event.occurrence}` : ""}`,
          status: refused === null ? "pending" : mobile === null ? "failed" : "cancelled", error: refused,
        });
      }
      await client.query("RELEASE SAVEPOINT sms_queue");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT sms_queue");
      throw err;
    }
  } catch (err) {
    console.error(`[sms] ${event.type} for ${event.relatedType} ${event.relatedId} was not queued:`, err instanceof Error ? err.message : err);
  }
}

/** Queues today's reminders. The unique key makes it one per appointment, also after a restart. */
async function queueReminders(at: Date | null): Promise<number> {
  const due = await sms.findDueReminders(REMINDER_TIME, at);
  for (const visit of due) {
    await withTransaction((client) => queueSms(client, {
      userId: visit.user_id, type: "appointment_reminder", relatedType: "appointment", relatedId: visit.id,
      details: [{ date: visit.appointment_date, time: visit.start_time }],
    }));
  }
  return due.length;
}

// -- Sending --------------------------------------------------------------------

export type SmsRun = { queued_reminders: number; accepted: number; failed: number; unknown: number; retrying: number; cancelled: number; interrupted: number; expired: number };
export type SmsRunOptions = {
  /** Only this message, without reminders or housekeeping. */
  onlyId?: string;
  max?: number;
  stopping?: () => boolean;
  /** Stand-ins for automated tests. */
  fetchImpl?: typeof fetch;
  at?: Date;
};

const settlement = (outcome: SmsOutcome, attempts: number): Parameters<typeof sms.settle>[2] => {
  if (outcome.state === "accepted") return { status: "accepted", providerMessageId: outcome.messageId };
  if (outcome.state === "unknown") return { status: "unknown", error: outcome.error };
  return outcome.retryable && attempts < AUTOMATIC_ATTEMPTS
    ? { status: "pending", error: outcome.error, retryInSeconds: RETRY_AFTER_SECONDS[attempts - 1] ?? 300 }
    : { status: "failed", error: outcome.error };
};

/** One run of the worker: closes what was interrupted, queues reminders, sends what is due, asks what arrived. */
export async function processSms(options: SmsRunOptions = {}): Promise<SmsRun> {
  const run: SmsRun = { queued_reminders: 0, accepted: 0, failed: 0, unknown: 0, retrying: 0, cancelled: 0, interrupted: 0, expired: 0 };
  if (!env.sms.enabled) return run;
  const at = options.at ?? null;

  if (options.onlyId === undefined) {
    run.interrupted = await sms.closeInterrupted();
    run.expired = await sms.expireOld();
    if (env.sms.sameDayReminder) run.queued_reminders = await queueReminders(at);
  }

  for (let sent = 0; sent < (options.max ?? MESSAGES_PER_RUN) && !options.stopping?.(); sent += 1) {
    const token = sha256Hex(`sms:${randomToken()}`);
    const message = await sms.claimDue(token, options.onlyId ?? null);
    if (!message) break;

    // The appointment may have been cancelled, or have started, since the reminder was queued.
    if (message.notification_type === "appointment_reminder" && !(message.related_id !== null && await sms.reminderStillApplies(message.related_id, at))) {
      await sms.settle(message.id, token, { status: "cancelled", error: "not_needed: the appointment is no longer upcoming" });
      run.cancelled += 1;
      continue;
    }

    // No transaction and no database connection is held while waiting for the provider.
    const outcome = await sendViaSemaphore({ to: message.recipient, text: message.message }, env.sms, options.fetchImpl);
    const result = settlement(outcome, message.attempt_count);
    await sms.settle(message.id, token, result);
    if (result.status === "pending") run.retrying += 1;
    else if (result.status !== "cancelled") run[result.status] += 1;
    if (outcome.state !== "accepted") console.warn(`[sms] message ${message.id}: ${result.status} (${outcome.error.split(":", 1)[0]})`);
    // When Semaphore cannot be reached or asks to slow down, the rest waits for the next run.
    if (outcome.state === "rejected" && outcome.retryable) break;
  }

  let checked = 0;
  if (options.onlyId === undefined && !options.stopping?.()) {
    for (const row of await sms.claimDeliveryChecks(CHECKS_PER_RUN)) {
      const state = await fetchDelivery(row.provider_message_id, env.sms, options.fetchImpl);
      if (state === "delivered" || state === "failed") {
        await sms.recordDelivery(row.id, row.provider_message_id, state);
        checked += 1;
      }
    }
  }
  if (checked > 0 || Object.values(run).some((count) => count > 0)) signalAfter({ to: "admins", topic: "messages" });
  return run;
}

// -- Worker state and account -----------------------------------------------------

const worker = { running: false, last_run_at: null as string | null, last_error: null as string | null };
export function setWorkerState(change: Partial<typeof worker>): void {
  Object.assign(worker, change);
}

/** Semaphore answers this question twice a minute at most, however many administrators have the page open. */
let account: { at: number; value: Promise<SmsAccount> } | null = null;
export function getSmsAccount(): Promise<SmsAccount> {
  if (!account || Date.now() - account.at > 60_000) account = { at: Date.now(), value: fetchAccount(env.sms) };
  return account.value;
}

export async function getSmsStatus() {
  return {
    enabled: env.sms.enabled,
    same_day_reminder: env.sms.sameDayReminder,
    only_to: env.sms.onlyTo?.size ?? null,
    /** The worker in this server process. */
    worker: { ...worker },
    account: env.sms.enabled ? await getSmsAccount() : null,
  };
}

// -- Administrators ---------------------------------------------------------------

/** "0917***4567" */
export const maskNumber = (number: string) => (number.length >= 8 ? `${number.slice(0, 4)}***${number.slice(-4)}` : "***");

export const canRetry = (row: Pick<sms.SmsRow, "status" | "attempt_count" | "related_type">) =>
  row.related_type !== "test" && (row.status === "failed" || row.status === "unknown") && row.attempt_count < MAX_ATTEMPTS;

/** What an administrator sees: no full number, no claim token, no internal key. */
export const presentSms = (row: sms.SmsRow & { user_name?: string | null }) => ({
  id: Number(row.id),
  recipient: maskNumber(row.recipient),
  user_name: row.user_name ?? null,
  message: row.message,
  notification_type: row.notification_type,
  related_type: row.related_type,
  related_id: row.related_id,
  status: row.status,
  provider_message_id: row.provider_message_id,
  attempt_count: row.attempt_count,
  scheduled_for: row.scheduled_for,
  sent_at: row.sent_at,
  delivered_at: row.delivered_at,
  error: row.error,
  created_at: row.created_at,
  can_retry: env.sms.enabled && canRetry(row),
});

/** Before the migration the table does not exist; that is a setup step, not a fault to hide. */
async function withTable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") throw serviceUnavailable("SMS is not set up in this database yet. Migration 013 has to be applied first.", err);
    throw err;
  }
}

export const listSms = (filters: Parameters<typeof sms.listSms>[0]) => withTable(async () => {
  const [page, totals] = await Promise.all([sms.listSms(filters), sms.countByStatus()]);
  return { messages: page.items.map(presentSms), total: page.total, totals };
});

/**
 * Puts a failed message back in the queue. The row is locked and changes state at once, so two clicks, or two
 * administrators, cannot send it twice. A message whose outcome is unknown may have arrived and is only sent again
 * when the administrator says so. The number is read again from the account, because a wrong one may be corrected.
 */
export const retrySms = (actor: AuthenticatedUser, id: number, confirmUncertain: boolean) => withTable(async () => {
  if (!env.sms.enabled) throw conflict("SMS is switched off, so nothing can be sent.");
  const row = await withTransaction(async (client) => {
    const message = await sms.findSmsForUpdate(client, String(id));
    if (!message) throw notFound("Text message not found.");
    if (message.status === "pending" || message.status === "processing") throw conflict("That message is already waiting to be sent.");
    if (message.status === "accepted" || message.status === "delivered") throw conflict("Semaphore already accepted that message.");
    if (message.attempt_count >= MAX_ATTEMPTS) throw conflict(`That message was already tried ${MAX_ATTEMPTS} times, which is the most allowed.`);
    if (!canRetry(message)) throw conflict("That message cannot be sent again.");
    if (message.status === "unknown" && !confirmUncertain) {
      throw conflict("This message may already have arrived. Ask the resident or check Semaphore before sending it again.", { uncertain_delivery: true });
    }
    if (message.notification_type === "appointment_reminder" && !(message.related_id !== null && await sms.reminderStillApplies(message.related_id, null))) {
      throw conflict("That appointment is no longer upcoming, so the reminder is not needed.");
    }
    const person = message.user_id === null ? null : await sms.findRecipient(client, message.user_id);
    const mobile = person && philippineMobile(person.phone_number);
    if (!mobile) throw conflict("The account has no valid mobile number. The resident can correct it in their profile.");
    if (env.sms.onlyTo && !env.sms.onlyTo.has(mobile)) throw conflict("This server may only send to the numbers in SMS_ONLY_TO.");

    await audit.recordAudit(client, "sms_retry_requested", actor.id, message.user_id, {
      sms_id: id, previous_status: message.status, ...(message.status === "unknown" ? { uncertain_delivery_confirmed: true } : {}),
    });
    return sms.requeue(client, message.id, mobile);
  });
  return presentSms(row);
});
