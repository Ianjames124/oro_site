/** The text message queue (sms_messages, migration 013). Every time is the database's own clock. */
import { pool, type Queryable } from "../database/pool.ts";

export type SmsStatus = "pending" | "processing" | "accepted" | "delivered" | "failed" | "unknown" | "cancelled";
export const SMS_STATUSES = ["pending", "processing", "accepted", "delivered", "failed", "unknown", "cancelled"] as const;
export type SmsRelatedType = "registration" | "appointment" | "document" | "complaint" | "test";

export type SmsRow = {
  /** bigint, so the driver returns text. */
  id: string;
  user_id: number | null;
  resident_id: number | null;
  recipient: string;
  message: string;
  notification_type: string;
  related_type: SmsRelatedType;
  related_id: number | null;
  idempotency_key: string;
  status: SmsStatus;
  provider_message_id: string | null;
  attempt_count: number;
  scheduled_for: Date;
  claim_token: string | null;
  claimed_at: Date | null;
  sent_at: Date | null;
  delivered_at: Date | null;
  checked_at: Date | null;
  error: string | null;
  created_at: Date;
};

/** A send still open after this long was cut off by a server stop. Far above the longest allowed provider timeout. */
export const INTERRUPTED_AFTER_MINUTES = 5;
/** A message that could not go out for this long is no longer news, and must not arrive in a burst later. */
export const EXPIRES_AFTER_HOURS = 24;

export async function tableExists(): Promise<boolean> {
  const { rows } = await pool.query<{ found: boolean }>("SELECT to_regclass('sms_messages') IS NOT NULL AS found");
  return rows[0].found;
}

export async function findRecipient(client: Queryable, userId: number): Promise<{ phone_number: string; resident_id: number | null } | null> {
  const { rows } = await client.query<{ phone_number: string; resident_id: number | null }>(
    "SELECT u.phone_number, r.id AS resident_id FROM users u LEFT JOIN residents r ON r.user_id = u.id WHERE u.id = $1", [userId]);
  return rows[0] ?? null;
}

/** Null when this event was queued before. */
export async function insertSms(client: Queryable, input: {
  userId: number | null; residentId: number | null; recipient: string; message: string; notificationType: string;
  relatedType: SmsRelatedType; relatedId: number | null; idempotencyKey: string; status: SmsStatus; error: string | null;
}): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO sms_messages (user_id, resident_id, recipient, message, notification_type, related_type, related_id, idempotency_key, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [input.userId, input.residentId, input.recipient, input.message, input.notificationType, input.relatedType, input.relatedId,
      input.idempotencyKey, input.status, input.error]);
  return rows[0]?.id ?? null;
}

/**
 * Claims one due message. The row is locked and marked in a single statement and SKIP LOCKED passes over a row that
 * another worker holds, so no two workers can ever hold the same message.
 */
export async function claimDue(claimToken: string, onlyId: string | null = null): Promise<SmsRow | null> {
  const { rows } = await pool.query<SmsRow>(
    `WITH due AS MATERIALIZED (
       SELECT id FROM sms_messages
        WHERE status = 'pending' AND scheduled_for <= now() AND ($2::bigint IS NULL OR id = $2)
        ORDER BY scheduled_for, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE sms_messages s
        SET status = 'processing', claim_token = $1, claimed_at = now(), attempt_count = s.attempt_count + 1, error = NULL
       FROM due WHERE s.id = due.id
     RETURNING s.*`, [claimToken, onlyId]);
  return rows[0] ?? null;
}

/**
 * Writes down how a send ended, for the holder of the claim only. A very slow answer may come after the send was
 * already declared interrupted; it then replaces the "unknown", unless somebody has sent the message again meanwhile.
 */
export async function settle(id: string, claimToken: string, to: {
  status: "accepted" | "failed" | "unknown" | "cancelled" | "pending"; providerMessageId?: string; error?: string; retryInSeconds?: number;
}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE sms_messages
        SET status = $3::text, provider_message_id = coalesce($4, provider_message_id), error = $5,
            sent_at = CASE WHEN $3::text = 'accepted' THEN now() ELSE sent_at END,
            scheduled_for = CASE WHEN $3::text = 'pending' THEN now() + make_interval(secs => $6) ELSE scheduled_for END,
            claim_token = CASE WHEN $3::text = 'pending' THEN NULL ELSE claim_token END
      WHERE id = $1 AND claim_token = $2 AND status IN ('processing', 'unknown')`,
    [id, claimToken, to.status, to.providerMessageId ?? null, to.error?.slice(0, 300) ?? null, to.retryInSeconds ?? 0]);
  return rowCount === 1;
}

/** Sends cut off by a server stop. Whether they went out cannot be known, so they are not queued again. */
export async function closeInterrupted(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE sms_messages SET status = 'unknown', error = 'interrupted: the server stopped before the outcome was recorded'
      WHERE status = 'processing' AND claimed_at < now() - make_interval(mins => $1)`, [INTERRUPTED_AFTER_MINUTES]);
  return rowCount ?? 0;
}

export async function expireOld(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE sms_messages SET status = 'failed', error = 'expired: it could not be sent in time'
      WHERE status = 'pending' AND scheduled_for < now() - make_interval(hours => $1)`, [EXPIRES_AFTER_HOURS]);
  return rowCount ?? 0;
}

// -- Reminders ----------------------------------------------------------------

export type DueReminder = { id: number; user_id: number; appointment_date: string; start_time: string };
const MANILA_NOW = "(coalesce($1::timestamptz, now()) AT TIME ZONE 'Asia/Manila')";
const STILL_TO_COME = `a.status = 'approved' AND a.appointment_date = ${MANILA_NOW}::date AND a.start_time > ${MANILA_NOW}::time`;

/**
 * Today's confirmed appointments that have not started and have no reminder yet, from `reminderTime` on. An
 * appointment booked after that time today is left out: its confirmation has only just been sent.
 */
export async function findDueReminders(reminderTime: string, at: Date | null): Promise<DueReminder[]> {
  const { rows } = await pool.query<DueReminder>(
    `SELECT a.id, a.user_id, a.appointment_date::text AS appointment_date, a.start_time::text AS start_time
       FROM appointments a
      WHERE ${STILL_TO_COME} AND ${MANILA_NOW}::time >= $2::time
        AND a.created_at < (a.appointment_date + $2::time) AT TIME ZONE 'Asia/Manila'
        AND NOT EXISTS (SELECT 1 FROM sms_messages s WHERE s.idempotency_key = 'appointment:' || a.id || ':appointment_reminder')
      ORDER BY a.start_time, a.id LIMIT 100`, [at, reminderTime]);
  return rows;
}

export async function reminderStillApplies(appointmentId: number, at: Date | null): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM appointments a WHERE ${STILL_TO_COME} AND a.id = $2`, [at, appointmentId]);
  return rows.length > 0;
}

// -- What became of accepted messages -------------------------------------------

/**
 * Accepted messages worth asking about, marked as asked in the same statement so two workers do not both ask. A new
 * message is asked about every minute, an older one less and less often, and none after two days.
 */
export async function claimDeliveryChecks(limit: number): Promise<{ id: string; provider_message_id: string }[]> {
  const { rows } = await pool.query<{ id: string; provider_message_id: string }>(
    `WITH due AS MATERIALIZED (
       SELECT id FROM sms_messages
        WHERE status = 'accepted' AND sent_at BETWEEN now() - interval '2 days' AND now() - interval '20 seconds'
          AND (checked_at IS NULL OR checked_at < now() - greatest(interval '1 minute', (now() - sent_at) / 4))
        ORDER BY checked_at NULLS FIRST, id LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     UPDATE sms_messages s SET checked_at = now() FROM due WHERE s.id = due.id RETURNING s.id, s.provider_message_id`, [limit]);
  return rows;
}

export async function recordDelivery(id: string, providerMessageId: string, state: "delivered" | "failed"): Promise<void> {
  await pool.query(
    `UPDATE sms_messages
        SET status = $3::text, delivered_at = CASE WHEN $3::text = 'delivered' THEN now() END,
            error = CASE WHEN $3::text = 'failed' THEN 'network_failed: the network rejected the message' END
      WHERE id = $1 AND provider_message_id = $2 AND status = 'accepted'`, [id, providerMessageId, state]);
}

// -- Administrators ---------------------------------------------------------------

export async function listSms(filters: { status?: string; type?: string; limit: number; offset: number }): Promise<{ items: (SmsRow & { user_name: string | null })[]; total: number }> {
  const where = "WHERE ($1::text IS NULL OR s.status = $1) AND ($2::text IS NULL OR s.related_type = $2)";
  const params = [filters.status ?? null, filters.type ?? null];
  const [count, page] = await Promise.all([
    pool.query<{ total: string }>(`SELECT count(*)::text AS total FROM sms_messages s ${where}`, params),
    pool.query<SmsRow & { user_name: string | null }>(
      `SELECT s.*, u.name AS user_name FROM sms_messages s LEFT JOIN users u ON u.id = s.user_id ${where}
        ORDER BY s.created_at DESC, s.id DESC LIMIT $3 OFFSET $4`, [...params, filters.limit, filters.offset]),
  ]);
  return { items: page.rows, total: Number(count.rows[0].total) };
}

export async function countByStatus(): Promise<Record<SmsStatus | "total", number>> {
  const { rows } = await pool.query<{ status: SmsStatus; total: string }>("SELECT status, count(*)::text AS total FROM sms_messages GROUP BY status");
  const counts = Object.fromEntries([...SMS_STATUSES, "total"].map((name) => [name, 0])) as Record<SmsStatus | "total", number>;
  for (const row of rows) {
    counts[row.status] = Number(row.total);
    counts.total += Number(row.total);
  }
  return counts;
}

export async function findSms(id: string, client: Queryable = pool): Promise<SmsRow | null> {
  const { rows } = await client.query<SmsRow>("SELECT * FROM sms_messages WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function findSmsForUpdate(client: Queryable, id: string): Promise<SmsRow | null> {
  const { rows } = await client.query<SmsRow>("SELECT * FROM sms_messages WHERE id = $1 FOR UPDATE", [id]);
  return rows[0] ?? null;
}

/** Puts the same row back in the queue, so the history stays with it and it can only be sent once per request. */
export async function requeue(client: Queryable, id: string, recipient: string): Promise<SmsRow> {
  const { rows } = await client.query<SmsRow>(
    `UPDATE sms_messages SET status = 'pending', recipient = $2, scheduled_for = now(), claim_token = NULL, claimed_at = NULL,
            provider_message_id = NULL, sent_at = NULL, checked_at = NULL, error = NULL
      WHERE id = $1 RETURNING *`, [id, recipient]);
  return rows[0];
}
