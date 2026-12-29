import type { Queryable } from "../database/pool.ts";

export type Purpose = "registration" | "admin" | "recovery";
export type Challenge = {
  id: string; email: string | null; email_key: string | null; user_id: number | null;
  otp_hash: string; owner_hash: string | null; attempt_hash: string | null;
  auth_version: string | null; expires_at: Date; attempts: number;
  verified_at: Date | null; consumed_at: Date | null;
  reset_token_hash: string | null; reset_expires_at: Date | null;
};
// Only these static identifiers enter SQL; request input is always parameterized.
const definitions = {
  registration: { table: "registration_email_otps", consumed: "consumed_at", lookup: "id", cast: "bigint",
    fields: "email, NULL::text AS email_key, NULL::int AS user_id, attempt_hash, NULL::bigint AS auth_version, verified_at, NULL::text AS reset_token_hash, NULL::timestamptz AS reset_expires_at" },
  admin: { table: "admin_login_otps", consumed: "used_at", lookup: "challenge_hash", cast: "text",
    fields: "NULL::text AS email, NULL::text AS email_key, user_id, NULL::text AS attempt_hash, auth_version, NULL::timestamptz AS verified_at, NULL::text AS reset_token_hash, NULL::timestamptz AS reset_expires_at" },
  recovery: { table: "password_reset_otps", consumed: "consumed_at", lookup: "id", cast: "text",
    fields: "NULL::text AS email, email_key, user_id, NULL::text AS attempt_hash, auth_version, verified_at, reset_token_hash, reset_expires_at" },
} as const;

export async function findChallenge(client: Queryable, purpose: Purpose, key: string, lock = true) {
  const d = definitions[purpose];
  const { rows } = await client.query<Challenge>(
    `SELECT id::text, otp_hash, owner_hash, expires_at, attempts, ${d.consumed} AS consumed_at, ${d.fields}
       FROM ${d.table} WHERE ${d.lookup} = $1::${d.cast} ${lock ? "FOR UPDATE" : ""}`, [key]);
  return rows[0] ?? null;
}
export async function incrementFailure(client: Queryable, purpose: Purpose, id: string) {
  await client.query(`UPDATE ${definitions[purpose].table} SET attempts = attempts + 1 WHERE id = $1`, [id]);
}
export async function consumeChallenge(client: Queryable, purpose: Purpose, id: string) {
  const d = definitions[purpose];
  const result = await client.query(`UPDATE ${d.table} SET ${d.consumed} = now()
    WHERE id = $1 AND ${d.consumed} IS NULL`, [id]);
  return result.rowCount === 1;
}
