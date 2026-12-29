import { pool, type Queryable } from "../database/pool.ts";
import { toPublicUser } from "../repositories/userRepository.ts";
import type { UserRow } from "../types/models.ts";
import { findByIdForUpdate } from "../repositories/userRepository.ts";
import { forbidden } from "../errors/AppError.ts";
import type { AuthenticatedUser } from "../types/models.ts";

export type ServiceCapabilities = {
  document_requests: boolean; appointments: boolean; complaints: boolean;
  identity_assurance: "full" | "name_only" | "restricted" | "unavailable";
};
export function capabilitiesFor(status: string, role: string, assurance: ServiceCapabilities["identity_assurance"]): ServiceCapabilities {
  const allowed = role === "resident" && status === "verified";
  return { document_requests: allowed && assurance === "full", appointments: allowed && assurance === "full",
    complaints: allowed && (assurance === "full" || assurance === "name_only"),
    identity_assurance: allowed ? assurance : "restricted" };
}
/** Use the latest terminal decision. An older approval cannot override a rejection. */
export async function accountCapabilities(row: Pick<UserRow, "id" | "role" | "verification_status">, client: Queryable = pool) {
  if (row.role !== "resident" || row.verification_status !== "verified") return capabilitiesFor(row.verification_status, row.role, "restricted");
  const { rows } = await client.query<{ verification_status: string; reviewed_by: number | null; reviewed_at: Date | null }>(
    `SELECT verification_status, reviewed_by, reviewed_at FROM face_verification_logs
      WHERE user_id = $1 AND verification_status IN ('verified','manually_approved','auto_approved','failed','manually_rejected')
      ORDER BY COALESCE(reviewed_at,created_at) DESC, id DESC LIMIT 1`, [row.id]);
  const latest = rows[0];
  const assurance = latest && ["verified", "manually_approved"].includes(latest.verification_status) && latest.reviewed_by && latest.reviewed_at
    ? "full" : latest?.verification_status === "auto_approved" ? "name_only" : "unavailable";
  return capabilitiesFor(row.verification_status, row.role, assurance);
}
export async function publicAccount(row: UserRow) {
  return { ...toPublicUser(row), service_capabilities: await accountCapabilities(row) };
}

/** Locks the authority row until the service write commits. */
export async function assertServiceAuthority(client: Queryable, actor: AuthenticatedUser, capability: "document_requests" | "appointments" | "complaints") {
  const row = await findByIdForUpdate(actor.id, client);
  if (!row || row.auth_version !== actor.authVersion || !(await accountCapabilities(row, client))[capability])
    throw forbidden("Your account is not permitted to use this service.");
}
