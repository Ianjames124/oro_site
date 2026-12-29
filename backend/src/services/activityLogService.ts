/**
 * Administrator activity log, presented the way the admin Activity Logs screen
 * reads it (ORO-023).
 *
 * The audit table records only an action name, an actor, an optional target
 * account and a metadata blob. Everything else the screen shows is derived here
 * and is derived honestly: a module is the family an action name belongs to, a
 * description is the action name in words, and nothing is invented about what
 * happened beyond what was recorded.
 */
import { pool } from "../database/pool.ts";

export const ACTIVITY_MODULES = [
  "authentication",
  "residents",
  "verification",
  "documents",
  "appointments",
  "complaints",
  "announcements",
  "notifications",
  "system",
] as const;

/** Action-name prefixes that belong to each module. Anything else is "other". */
const MODULE_PREFIXES: Record<(typeof ACTIVITY_MODULES)[number], string[]> = {
  authentication: ["admin_login", "logout", "password_", "login", "otp_", "session_", "profile_"],
  residents: ["resident_", "enrichment_", "masterlist_"],
  verification: ["verification_", "registration_"],
  documents: ["document_"],
  appointments: ["appointment_"],
  complaints: ["complaint_"],
  announcements: ["announcement_"],
  notifications: ["notification_"],
  system: ["system_", "migration_", "settings_"],
};

export function moduleOf(actionType: string): string {
  for (const module of ACTIVITY_MODULES) {
    if (MODULE_PREFIXES[module].some((p) => actionType.startsWith(p))) return module;
  }
  return "other";
}

const likePattern = (prefix: string) => `${prefix.replace(/[\\%_]/g, "\\$&")}%`;

/** LIKE patterns for a module filter; null when the module name is unknown. */
function modulePatterns(module: string): { patterns: string[]; negate: boolean } | null {
  if (module === "other") {
    return { patterns: Object.values(MODULE_PREFIXES).flat().map(likePattern), negate: true };
  }
  if ((ACTIVITY_MODULES as readonly string[]).includes(module)) {
    return {
      patterns: MODULE_PREFIXES[module as (typeof ACTIVITY_MODULES)[number]].map(likePattern),
      negate: false,
    };
  }
  return null;
}

const SECRET_KEY = /hash|token|secret|password|otp|key|path|sha|cookie|authorization/i;

/** Primitive, non-secret metadata only; nested values and anything key-like are dropped. */
export function safeMetadata(raw: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= 12) break;
    if (SECRET_KEY.test(key)) continue;
    if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && value.length <= 200) out[key] = value;
  }
  return out;
}

function describe(actionType: string): string {
  const words = actionType.replaceAll("_", " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

type ActivityRow = {
  id: string;
  action_type: string;
  actor_user_id: number;
  target_user_id: number | null;
  metadata_json: unknown;
  created_at: Date;
  actor_name: string | null;
  actor_role: string | null;
};

function present(row: ActivityRow) {
  return {
    id: Number(row.id),
    action: row.action_type,
    module: moduleOf(row.action_type),
    description: describe(row.action_type),
    result: /denied|refused|blocked|forbidden/.test(row.action_type) ? "denied" : "recorded",
    actor: { id: row.actor_user_id, name: row.actor_name, role: row.actor_role },
    target: row.target_user_id ? { type: "account", id: row.target_user_id } : null,
    metadata: safeMetadata(row.metadata_json),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export type ActivityFilters = {
  search?: string;
  actorId?: number;
  action?: string;
  module?: string;
  dateFrom?: string;
  dateTo?: string;
  limit: number;
  offset: number;
};

const SELECT = `SELECT a.id::text AS id, a.action_type, a.actor_user_id, a.target_user_id,
                       a.metadata_json, a.created_at, u.name AS actor_name, u.role AS actor_role
                  FROM admin_action_audit_logs a
                  LEFT JOIN users u ON u.id = a.actor_user_id`;

export async function listActivity(filters: ActivityFilters) {
  const mod = filters.module ? modulePatterns(filters.module) : null;
  const search = filters.search?.trim() ? filters.search.trim().toLowerCase() : null;
  const params = [
    search, // $1
    filters.actorId ?? null, // $2
    filters.action ?? null, // $3
    mod?.patterns ?? null, // $4
    mod?.negate ?? false, // $5
    filters.dateFrom ?? null, // $6
    filters.dateTo ?? null, // $7
  ];
  // Dates are calendar days in the barangay's time zone; "to" is inclusive.
  const where = `WHERE ($1::text IS NULL
                        OR position(replace($1, ' ', '_') in lower(a.action_type)) > 0
                        OR position($1 in lower(coalesce(u.name, ''))) > 0
                        OR a.id::text = $1 OR a.target_user_id::text = $1)
                   AND ($2::int IS NULL OR a.actor_user_id = $2)
                   AND ($3::text IS NULL OR a.action_type = $3)
                   AND ($4::text[] IS NULL OR (a.action_type LIKE ANY($4::text[])) <> $5::boolean)
                   AND ($6::date IS NULL OR a.created_at >= ($6::date)::timestamp AT TIME ZONE 'Asia/Manila')
                   AND ($7::date IS NULL OR a.created_at < (($7::date + 1))::timestamp AT TIME ZONE 'Asia/Manila')`;

  const total = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total
       FROM admin_action_audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id ${where}`,
    params,
  );
  const { rows } = await pool.query<ActivityRow>(
    `${SELECT} ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT $8 OFFSET $9`,
    [...params, filters.limit, filters.offset],
  );
  return { items: rows.map(present), total: Number(total.rows[0].total) };
}

export async function activityDetail(id: number) {
  const { rows } = await pool.query<ActivityRow>(`${SELECT} WHERE a.id = $1::bigint`, [id]);
  return rows[0] ? present(rows[0]) : null;
}

/** Whole-history counts, with "today" and "last 7 days" on the Manila calendar. */
export async function activitySummary() {
  const { rows } = await pool.query<{ total: string; today: string; week: string }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (
              WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila'
            )::text AS today,
            count(*) FILTER (WHERE created_at >= now() - interval '7 days')::text AS week
       FROM admin_action_audit_logs`,
  );
  const r = rows[0];
  return { total: Number(r.total), today: Number(r.today), last_seven_days: Number(r.week) };
}
