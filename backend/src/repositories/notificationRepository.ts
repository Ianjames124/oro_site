/**
 * Notification data access: in-app notices, delivery logs, the scheduled queue
 * and administrator alert read-state.
 */
import { pool, type Queryable } from "../database/pool.ts";
import { queryable } from "../database/transaction.ts";
import { randomToken, sha256Hex } from "../utils/crypto.ts";
import type {
  AnnouncementRow,
  NotificationLogRow,
  ScheduledNotificationRow,
  UserNotificationRow,
} from "../types/models.ts";

// -- In-app notifications -----------------------------------------------------

export async function insertUserNotification(
  client: Queryable,
  userId: number,
  title: string,
  message: string,
): Promise<void> {
  await client.query("INSERT INTO user_notifications (user_id, title, message) VALUES ($1, $2, $3)", [
    userId,
    title,
    message,
  ]);
}

const NOTICE_COLUMNS = "id::text AS id, user_id, title, message, created_at, read_at";

export async function listUserNotifications(
  userId: number,
  opts: { limit?: number; offset?: number; unreadOnly?: boolean } = {},
): Promise<UserNotificationRow[]> {
  const { rows } = await pool.query<UserNotificationRow>(
    `SELECT ${NOTICE_COLUMNS}
       FROM user_notifications
      WHERE user_id = $1 AND (NOT $4::boolean OR read_at IS NULL)
      ORDER BY created_at DESC, id DESC
      LIMIT $2 OFFSET $3`,
    [userId, opts.limit ?? 50, opts.offset ?? 0, opts.unreadOnly ?? false],
  );
  return rows;
}

/** Totals for one resident: everything, and what is still unread. */
export async function countUserNotifications(userId: number): Promise<{ total: number; unread: number }> {
  const { rows } = await pool.query<{ total: string; unread: string }>(
    `SELECT count(*)::text AS total, count(*) FILTER (WHERE read_at IS NULL)::text AS unread
       FROM user_notifications WHERE user_id = $1`,
    [userId],
  );
  return { total: Number(rows[0].total), unread: Number(rows[0].unread) };
}

export async function findUserNotification(userId: number, id: number): Promise<UserNotificationRow | null> {
  const { rows } = await pool.query<UserNotificationRow>(
    `SELECT ${NOTICE_COLUMNS} FROM user_notifications WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/** Marks one notice read. Scoped by owner, so another resident's id changes nothing. */
export async function markUserNotificationRead(userId: number, id: number): Promise<UserNotificationRow | null> {
  const { rows } = await pool.query<UserNotificationRow>(
    `UPDATE user_notifications SET read_at = coalesce(read_at, now())
      WHERE id = $1 AND user_id = $2
      RETURNING ${NOTICE_COLUMNS}`,
    [id, userId],
  );
  return rows[0] ?? null;
}

export async function markAllUserNotificationsRead(userId: number): Promise<number> {
  const result = await pool.query(
    "UPDATE user_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL",
    [userId],
  );
  return result.rowCount ?? 0;
}

// -- Delivery logs ------------------------------------------------------------

/**
 * A send that has not been settled after this long was interrupted (the server
 * stopped between sending and recording the answer). It is well above the longest
 * mail timeout the configuration accepts (10 minutes), so a send that is merely
 * slow is not mistaken for one.
 */
export const INTERRUPTED_AFTER_MINUTES = 15;
const INTERRUPTED_CUTOFF = `now() - interval '${INTERRUPTED_AFTER_MINUTES} minutes'`;
export const INTERRUPTED_RESPONSE = "interrupted: the server stopped before the outcome was recorded";

/** What is known about a delivery. 'unknown': the message may or may not have been sent. */
export type DeliveryState = "accepted" | "rejected" | "unknown" | "dispatching";

/**
 * The delivery state of a log row `n`. A row still 'dispatching' past the cutoff
 * reads as 'unknown' at once, even if no delivery loop has run since to settle it.
 * Null when an older row recorded none.
 */
const LOG_DELIVERY_STATE = `CASE
  WHEN n.status = 'success' THEN 'accepted'
  WHEN n.payload_json->>'state' = 'dispatching' AND n.created_at < ${INTERRUPTED_CUTOFF} THEN 'unknown'
  WHEN n.payload_json->>'state' IN ('dispatching', 'rejected', 'unknown') THEN n.payload_json->>'state'
END`;

export async function recordNotificationLog(
  client: Queryable,
  input: {
    userId: number | null;
    retryOfId?: number | null;
    type: "email" | "sms";
    recipient: string;
    message: string;
    status: "success" | "failed";
    providerResponse: string | null;
    payload: Record<string, unknown> | null;
    templateType: string | null;
    retryCount?: number;
  },
): Promise<NotificationLogRow> {
  const { rows } = await client.query<NotificationLogRow>(
    `INSERT INTO notification_logs
       (user_id, retry_of_id, type, recipient, message, status, provider_response,
        payload_json, template_type, retry_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     RETURNING *`,
    [
      input.userId,
      input.retryOfId ?? null,
      input.type,
      input.recipient,
      input.message,
      input.status,
      input.providerResponse,
      input.payload ? JSON.stringify(input.payload) : null,
      input.templateType,
      input.retryCount ?? 0,
    ],
  );
  return rows[0];
}

export type NotificationLogView = NotificationLogRow & {
  delivery_state: DeliveryState | null;
  user_name: string | null;
  user_email: string | null;
  chain_child_count: number;
};

export async function listNotificationLogs(filters: {
  /** success, failed, or uncertain (the part of 'failed' whose outcome is not known). */
  status?: string;
  type?: string;
  templateType?: string;
  /** A calendar day, Asia/Manila (YYYY-MM-DD). */
  date?: string;
  search?: string;
  limit: number;
  offset: number;
}): Promise<{ items: NotificationLogView[]; total: number }> {
  const params = [
    filters.status ?? null,
    filters.type ?? null,
    filters.templateType ?? null,
    filters.date ?? null,
    filters.search ? `%${filters.search}%` : null,
  ];
  const where = `WHERE ($1::text IS NULL OR n.status = $1 OR ($1 = 'uncertain' AND ${LOG_DELIVERY_STATE} = 'unknown'))
                   AND ($2::text IS NULL OR n.type = $2)
                   AND ($3::text IS NULL OR n.template_type = $3)
                   AND ($4::date IS NULL OR (n.created_at AT TIME ZONE 'Asia/Manila')::date = $4::date)
                   AND ($5::text IS NULL OR n.recipient ILIKE $5 OR n.message ILIKE $5
                        OR n.template_type ILIKE $5 OR u.name ILIKE $5)`;

  const totalResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM notification_logs n LEFT JOIN users u ON u.id = n.user_id ${where}`,
    params,
  );
  const { rows } = await pool.query<NotificationLogView>(
    `SELECT n.*, ${LOG_DELIVERY_STATE} AS delivery_state, u.name AS user_name, u.email AS user_email,
            (SELECT count(*)::int FROM notification_logs c WHERE c.retry_of_id = n.id) AS chain_child_count
       FROM notification_logs n LEFT JOIN users u ON u.id = n.user_id
       ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT $6 OFFSET $7`,
    [...params, filters.limit, filters.offset],
  );
  return { items: rows, total: Number(totalResult.rows[0].total) };
}

export type NotificationLogDetail = NotificationLogRow & { delivery_state: DeliveryState | null };

/** The original delivery and every retry of it, oldest first. */
export async function findRetryChain(id: number): Promise<{ root_id: number; timeline: NotificationLogDetail[] } | null> {
  const { rows } = await pool.query<NotificationLogDetail & { root_id: number }>(
    `WITH RECURSIVE up AS (
       SELECT id, retry_of_id FROM notification_logs WHERE id = $1
       UNION ALL
       SELECT p.id, p.retry_of_id FROM notification_logs p JOIN up ON up.retry_of_id = p.id
     ), root AS (SELECT id FROM up WHERE retry_of_id IS NULL LIMIT 1),
     chain AS (
       SELECT l.* FROM notification_logs l WHERE l.id = (SELECT id FROM root)
       UNION ALL
       SELECT l.* FROM notification_logs l JOIN chain ON l.retry_of_id = chain.id
     )
     SELECT n.*, ${LOG_DELIVERY_STATE} AS delivery_state, (SELECT id FROM root) AS root_id FROM chain n ORDER BY n.id`,
    [id],
  );
  if (rows.length === 0) return null;
  return { root_id: rows[0].root_id, timeline: rows };
}

export async function findNotificationLog(id: number, client?: Queryable): Promise<NotificationLogDetail | null> {
  const { rows } = await queryable(client).query<NotificationLogDetail>(
    `SELECT n.*, ${LOG_DELIVERY_STATE} AS delivery_state FROM notification_logs n WHERE n.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function findNotificationLogForUpdate(
  client: Queryable,
  id: number,
): Promise<NotificationLogDetail | null> {
  const { rows } = await client.query<NotificationLogDetail>(
    `SELECT n.*, ${LOG_DELIVERY_STATE} AS delivery_state FROM notification_logs n WHERE n.id = $1 FOR UPDATE`,
    [id],
  );
  return rows[0] ?? null;
}

/** Stops the same failed log being retried twice concurrently. */
export async function retryAlreadyRecorded(client: Queryable, logId: number): Promise<boolean> {
  const { rows } = await client.query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM notification_logs WHERE retry_of_id = $1) AS exists",
    [logId],
  );
  return rows[0].exists;
}

/** The subject and body of the queued message a log entry, or any retry of it, came from. */
export async function findQueuedMessage(client: Queryable, logId: number): Promise<Record<string, unknown> | null> {
  const { rows } = await client.query<{ payload_json: Record<string, unknown> }>(
    `WITH RECURSIVE up AS (
       SELECT id, retry_of_id, payload_json FROM notification_logs WHERE id = $1
       UNION ALL
       SELECT p.id, p.retry_of_id, p.payload_json FROM notification_logs p JOIN up ON up.retry_of_id = p.id
     )
     SELECT s.payload_json FROM up JOIN scheduled_notifications s ON s.id::text = up.payload_json->>'schedule_id' LIMIT 1`,
    [logId],
  );
  return rows[0]?.payload_json ?? null;
}

/** Records how a retry ended on the log row written before it was sent. */
export async function settleRetryLog(
  client: Queryable,
  logId: number,
  state: "accepted" | "rejected" | "unknown",
  providerResponse: string | null,
): Promise<NotificationLogDetail> {
  const { rows } = await client.query<NotificationLogDetail>(
    `UPDATE notification_logs n
        SET status = $2, provider_response = $3,
            payload_json = coalesce(payload_json, '{}'::jsonb) || jsonb_build_object('state', $4::text)
      WHERE n.id = $1
      RETURNING n.*, $4::text AS delivery_state`,
    [logId, state === "accepted" ? "success" : "failed", providerResponse, state],
  );
  return rows[0];
}

export async function notificationSummary(days: number) {
  const { rows } = await pool.query<{
    total: string; email: string; sms: string; success: string; failed: string; uncertain: string; today: string;
  }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE type = 'email')::text AS email,
            count(*) FILTER (WHERE type = 'sms')::text AS sms,
            count(*) FILTER (WHERE status = 'success')::text AS success,
            count(*) FILTER (WHERE status = 'failed')::text AS failed,
            count(*) FILTER (WHERE ${LOG_DELIVERY_STATE} = 'unknown')::text AS uncertain,
            count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Manila')::date
                                  = (now() AT TIME ZONE 'Asia/Manila')::date)::text AS today
       FROM notification_logs n`,
  );
  const trend = await pool.query<{ date: string; count: string }>(
    `SELECT to_char(d, 'YYYY-MM-DD') AS date,
            (SELECT count(*) FROM notification_logs n
              WHERE (n.created_at AT TIME ZONE 'Asia/Manila')::date = d)::text AS count
       FROM generate_series(
              (now() AT TIME ZONE 'Asia/Manila')::date - ($1::int - 1),
              (now() AT TIME ZONE 'Asia/Manila')::date, interval '1 day') AS g(d)
      ORDER BY d`,
    [days],
  );
  const r = rows[0];
  const total = Number(r.total);
  const successful = Number(r.success);
  const percent = total === 0 ? 0 : Math.round((successful / total) * 1000) / 10;
  return {
    total_notifications: total,
    total_email: Number(r.email),
    total_sms: Number(r.sms),
    successful,
    failed: Number(r.failed),
    /** Included in `failed`: whether these were delivered is not known. */
    uncertain: Number(r.uncertain),
    today_count: Number(r.today),
    delivery_success_percent: percent,
    success_rate_percent: percent,
    daily_trend: trend.rows.map((t) => ({ date: t.date, count: Number(t.count) })),
  };
}

export async function notificationStatistics(days: number): Promise<{
  total: number;
  success: number;
  failed: number;
  by_template: { template_type: string | null; total: number; failed: number }[];
}> {
  const totals = await pool.query<{ total: string; success: string; failed: string }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE status = 'success')::text AS success,
            count(*) FILTER (WHERE status = 'failed')::text  AS failed
       FROM notification_logs
      WHERE created_at >= now() - make_interval(days => $1)`,
    [days],
  );
  const byTemplate = await pool.query<{ template_type: string | null; total: string; failed: string }>(
    `SELECT template_type,
            count(*)::text AS total,
            count(*) FILTER (WHERE status = 'failed')::text AS failed
       FROM notification_logs
      WHERE created_at >= now() - make_interval(days => $1)
      GROUP BY template_type
      ORDER BY count(*) DESC`,
    [days],
  );
  return {
    total: Number(totals.rows[0].total),
    success: Number(totals.rows[0].success),
    failed: Number(totals.rows[0].failed),
    by_template: byTemplate.rows.map((r) => ({
      template_type: r.template_type,
      total: Number(r.total),
      failed: Number(r.failed),
    })),
  };
}

// -- Scheduled queue ------------------------------------------------------------

const DISPATCH_STARTED = "coalesce(d.started_at_utc, d.updated_at_utc)";

export async function insertScheduledNotification(
  client: Queryable,
  input: {
    userId: number | null;
    type: "email" | "sms";
    recipient: string;
    payload: Record<string, unknown>;
    templateType: string | null;
    scheduledFor: Date;
  },
): Promise<ScheduledNotificationRow> {
  const { rows } = await client.query<ScheduledNotificationRow>(
    `INSERT INTO scheduled_notifications
       (user_id, type, recipient, payload_json, template_type, scheduled_for, status)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'pending')
     RETURNING *`,
    [input.userId, input.type, input.recipient, JSON.stringify(input.payload), input.templateType, input.scheduledFor],
  );
  return rows[0];
}

export async function listScheduledNotifications(filters: {
  status?: string;
  limit: number;
  offset: number;
}): Promise<{ items: (ScheduledNotificationRow & { delivery_state: DeliveryState | null })[]; total: number }> {
  const params = [filters.status ?? null];
  const where = `WHERE ($1::text IS NULL OR status = $1)`;
  const totalResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM scheduled_notifications ${where}`,
    params,
  );
  const { rows } = await pool.query<ScheduledNotificationRow & { delivery_state: DeliveryState | null }>(
    `SELECT s.*, CASE
              WHEN d.state = 'dispatching' AND ${DISPATCH_STARTED} < ${INTERRUPTED_CUTOFF} THEN 'unknown'
              WHEN d.state IN ('dispatching', 'accepted', 'rejected', 'unknown') THEN d.state
            END AS delivery_state
       FROM (SELECT * FROM scheduled_notifications ${where} ORDER BY scheduled_for DESC, id DESC LIMIT $2 OFFSET $3) s
       LEFT JOIN scheduled_email_dispatches d ON d.schedule_id = s.id
      ORDER BY s.scheduled_for DESC, s.id DESC`,
    [...params, filters.limit, filters.offset],
  );
  return { items: rows, total: Number(totalResult.rows[0].total) };
}

/**
 * Claims one due notification for delivery.
 *
 * FOR UPDATE SKIP LOCKED lets several workers drain the queue at once without
 * two of them claiming the same row, which is what would cause a duplicate
 * send. The dispatch ledger row is created in the same transaction. The claim
 * token names this attempt: only its holder may settle it.
 */
export async function claimDueNotification(
  client: Queryable,
  requestedBy: number,
): Promise<(ScheduledNotificationRow & { claim_token: string }) | null> {
  const { rows } = await client.query<ScheduledNotificationRow>(
    `SELECT s.*
       FROM scheduled_notifications s
       LEFT JOIN scheduled_email_dispatches d ON d.schedule_id = s.id
      WHERE s.status = 'pending'
        AND s.scheduled_for <= now()
        AND (d.schedule_id IS NULL OR d.state = 'pending')
      ORDER BY s.scheduled_for
      LIMIT 1
      FOR UPDATE OF s SKIP LOCKED`,
    [],
  );
  const row = rows[0];
  if (!row) return null;
  const claimToken = sha256Hex(`claim:${row.id}:${randomToken()}`);

  await client.query(
    `INSERT INTO scheduled_email_dispatches
       (schedule_id, requested_by, request_key, request_sha256, payload_sha256,
        due_at_utc, state, claim_token, started_at_utc, updated_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, 'dispatching', $7, now(), now())
     ON CONFLICT (schedule_id) DO UPDATE
        SET state = 'dispatching', claim_token = EXCLUDED.claim_token,
            started_at_utc = now(), updated_at_utc = now()`,
    [
      row.id,
      requestedBy,
      sha256Hex(`schedule:${row.id}`),
      sha256Hex(`request:${row.id}`),
      sha256Hex(JSON.stringify(row.payload_json)),
      row.scheduled_for,
      claimToken,
    ],
  );
  return { ...row, claim_token: claimToken };
}

/**
 * Marks the outcome of a dispatch attempt, for the holder of its claim only.
 *
 * 'settled'   the attempt was still open; the caller records its log entry.
 * 'corrected' the attempt had meanwhile been declared interrupted (this worker was
 *             paused for a long time); the entry written then now carries the real
 *             outcome, so no second one is needed.
 * 'ignored'   the claim is not the caller's.
 */
export async function settleDispatch(
  client: Queryable,
  scheduleId: number,
  claimToken: string,
  state: "accepted" | "rejected" | "unknown",
  providerResponse: string | null,
): Promise<"settled" | "corrected" | "ignored"> {
  const { rows } = await client.query<{ state: string }>(
    `SELECT state FROM scheduled_email_dispatches
      WHERE schedule_id = $1 AND claim_token = $2 AND state IN ('dispatching', 'unknown')
      FOR UPDATE`,
    [scheduleId, claimToken],
  );
  if (!rows[0]) return "ignored";
  await client.query(
    `UPDATE scheduled_email_dispatches
        SET state = $2::text, updated_at_utc = now(),
            completed_at_utc = CASE WHEN $2::text = 'accepted' THEN now() ELSE completed_at_utc END
      WHERE schedule_id = $1`,
    [scheduleId, state],
  );
  await client.query("UPDATE scheduled_notifications SET status = $2 WHERE id = $1", [
    scheduleId,
    state === "accepted" ? "sent" : "failed",
  ]);
  if (rows[0].state === "dispatching") return "settled";
  await client.query(
    `UPDATE notification_logs
        SET status = $2, provider_response = $3,
            payload_json = payload_json || jsonb_build_object('state', $4::text)
      WHERE payload_json->>'schedule_id' = $1::int::text AND retry_of_id IS NULL`,
    [scheduleId, state === "accepted" ? "success" : "failed", providerResponse, state],
  );
  return "corrected";
}

/**
 * Closes sends that were interrupted: started long ago and never settled. Whether
 * they went out cannot be known, so they become 'unknown' and are never put back
 * in the queue. SKIP LOCKED lets several workers do this at once.
 */
export async function closeInterruptedDispatches(client: Queryable): Promise<ScheduledNotificationRow[]> {
  const { rows } = await client.query<ScheduledNotificationRow>(
    `WITH stuck AS (
       SELECT d.schedule_id FROM scheduled_email_dispatches d
        WHERE d.state = 'dispatching' AND ${DISPATCH_STARTED} < ${INTERRUPTED_CUTOFF}
        ORDER BY d.schedule_id LIMIT 100
        FOR UPDATE SKIP LOCKED
     ), closed AS (
       UPDATE scheduled_email_dispatches d SET state = 'unknown', updated_at_utc = now()
         FROM stuck WHERE d.schedule_id = stuck.schedule_id
       RETURNING d.schedule_id
     )
     UPDATE scheduled_notifications s SET status = 'failed'
       FROM closed WHERE s.id = closed.schedule_id
     RETURNING s.*`,
  );
  return rows;
}

/** The same for retries, whose log row is written before they are sent. */
export async function closeInterruptedRetries(client: Queryable): Promise<number> {
  const result = await client.query(
    `UPDATE notification_logs n
        SET provider_response = $1, payload_json = payload_json || '{"state":"unknown"}'::jsonb
      WHERE n.status = 'failed' AND n.payload_json->>'state' = 'dispatching' AND n.created_at < ${INTERRUPTED_CUTOFF}`,
    [INTERRUPTED_RESPONSE],
  );
  return result.rowCount ?? 0;
}

// -- Announcements ---------------------------------------------------------------

export async function listActiveAnnouncements(limit = 50): Promise<AnnouncementRow[]> {
  const { rows } = await pool.query<AnnouncementRow>(
    `SELECT * FROM announcements WHERE is_active = true ORDER BY updated_at DESC, id DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function listAllAnnouncements(limit = 200): Promise<AnnouncementRow[]> {
  const { rows } = await pool.query<AnnouncementRow>(
    "SELECT * FROM announcements ORDER BY updated_at DESC, id DESC LIMIT $1",
    [limit],
  );
  return rows;
}

export async function findAnnouncement(id: number): Promise<AnnouncementRow | null> {
  const { rows } = await pool.query<AnnouncementRow>("SELECT * FROM announcements WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function createAnnouncement(
  client: Queryable,
  title: string,
  message: string,
  isActive: boolean,
): Promise<AnnouncementRow> {
  const { rows } = await client.query<AnnouncementRow>(
    "INSERT INTO announcements (title, message, is_active) VALUES ($1, $2, $3) RETURNING *",
    [title, message, isActive],
  );
  return rows[0];
}

export async function updateAnnouncement(
  client: Queryable,
  id: number,
  input: { title?: string; message?: string; isActive?: boolean },
): Promise<AnnouncementRow | null> {
  const { rows } = await client.query<AnnouncementRow>(
    `UPDATE announcements
        SET title = coalesce($2, title),
            message = coalesce($3, message),
            is_active = coalesce($4, is_active)
      WHERE id = $1
      RETURNING *`,
    [id, input.title ?? null, input.message ?? null, input.isActive ?? null],
  );
  return rows[0] ?? null;
}

// -- Administrator alerts ----------------------------------------------------------

export async function markAlertRead(
  client: Queryable,
  adminId: number,
  sourceType: string,
  sourceId: number,
): Promise<void> {
  await client.query(
    `INSERT INTO admin_alert_reads (admin_id, source_type, source_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (admin_id, source_type, source_id) DO UPDATE SET read_at = now()`,
    [adminId, sourceType, sourceId],
  );
}

export type AdminAlert = {
  source_type: string;
  source_id: number;
  title: string;
  detail: string;
  created_at: Date;
  read: boolean;
};

/**
 * The administrator alert feed: new work for staff across the four queues, with this
 * administrator's read-state applied. Verified residents' appointments, document requests
 * and complaints need no approval, so these are things to see and process, not to decide.
 */
export async function listAdminAlerts(adminId: number, limit = 100): Promise<AdminAlert[]> {
  const { rows } = await pool.query<AdminAlert>(
    `WITH alerts AS (
       SELECT 'appointment' AS source_type, a.id AS source_id,
              'New appointment confirmed' AS title,
              concat_ws(' ', u.name, '-', a.appointment_date::text) AS detail,
              a.created_at
         FROM appointments a JOIN users u ON u.id = a.user_id
        WHERE a.status IN ('approved', 'pending')
          AND a.appointment_date >= (now() AT TIME ZONE 'Asia/Manila')::date
       UNION ALL
       SELECT 'document', d.id,
              'New document request to process',
              concat_ws(' ', coalesce(u.name, 'Walk-in'), '-', d.document_type),
              d.created_at
         FROM document_requests d LEFT JOIN users u ON u.id = d.user_id
        WHERE d.status IN ('in_progress', 'approved', 'pending')
       UNION ALL
       SELECT 'complaint', c.id,
              'New complaint received',
              concat_ws(' ', u.name, '-', c.category),
              c.created_at
         FROM complaints c JOIN users u ON u.id = c.user_id
        WHERE c.status IN ('received', 'pending')
       UNION ALL
       SELECT 'verification', v.id,
              'Registration awaiting verification',
              coalesce(u.name, 'Applicant'),
              v.created_at
         FROM face_verification_logs v LEFT JOIN users u ON u.id = v.user_id
        WHERE v.verification_status IN ('pending', 'under_review')
     )
     SELECT alerts.source_type, alerts.source_id, alerts.title, alerts.detail, alerts.created_at,
            (r.admin_id IS NOT NULL) AS read
       FROM alerts
       LEFT JOIN admin_alert_reads r
         ON r.admin_id = $1 AND r.source_type = alerts.source_type AND r.source_id = alerts.source_id
      ORDER BY alerts.created_at DESC
      LIMIT $2`,
    [adminId, limit],
  );
  return rows;
}
