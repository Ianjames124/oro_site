// Shared safety guard for every script that WRITES to a database.
//
// Two kinds of script, two guards:
//
//   assertDisposableTestTarget()  - automated tests. They create synthetic residents, documents and codes, and
//       immutability triggers make those rows permanent, so a test may run only against a DISPOSABLE Neon branch:
//         1. NODE_ENV=test,
//         2. the server itself reports (current_setting('neon.endpoint_id' / 'neon.project_id')) the project
//            and an endpoint that is NOT in the registry of known real branches,
//         3. that server-reported endpoint is the one DATABASE_URL names (the URL cannot lie about where it went),
//         4. NEON_BRANCH_ID is not any known real branch (production, clean development, archive, phase 3, backup), and
//         5. the database carries the disposable marker (a database comment set on the throw-away branch only).
//       Production, the clean development branch, the archive and the backup never carry the marker, so they are
//       refused even if DATABASE_URL, NEON_BRANCH_ID and NODE_ENV are all set "correctly" by mistake.
//
//   assertMaintenanceTarget()     - administration scripts (create admin, import masterlist, apply a migration...).
//       The server-reported endpoint must be a known branch whose role the script allows, and NEON_BRANCH_ID must be
//       that branch's real id. Production additionally needs an explicit, dated, per-operation approval:
//         OROCONNECT_APPROVED_PRODUCTION_OPERATION=<operation>:<YYYY-MM-DD in Manila>
//       so a stale shell variable cannot approve tomorrow's change.
//
// Nothing here prints a connection string or any secret; messages name branches by role only.

import pg from "pg";

export const PROJECT_ID = "green-boat-24535524";
export const DISPOSABLE_MARKER = "OROCONNECT_DISPOSABLE_TEST_BRANCH";
export const PRODUCTION_APPROVAL_VAR = "OROCONNECT_APPROVED_PRODUCTION_OPERATION";

export type Role = "production" | "development" | "development-archive" | "phase3" | "backup";

/** Every real branch in the project. A disposable test branch is, by definition, not in this list. */
export const REGISTRY: readonly { role: Role; branch: string; endpoint: string | null }[] = [
  { role: "production", branch: "br-snowy-heart-biqm6x34", endpoint: "ep-patient-bonus-bit1z6o9" },
  { role: "development", branch: "br-red-cake-bi5pzjxl", endpoint: "ep-shiny-shape-bifvljyu" },
  { role: "development-archive", branch: "br-purple-fire-bijj2qwq", endpoint: "ep-ancient-glitter-bi0cdcx7" },
  { role: "phase3", branch: "br-lingering-forest-bine2jnz", endpoint: "ep-wild-tooth-bigscpcg" },
  { role: "backup", branch: "br-empty-rice-bizcugqv", endpoint: null },
];

export type Identity = {
  /** From the server: current_setting('neon.endpoint_id', true). */
  serverEndpoint: string | null | undefined;
  /** From the server: current_setting('neon.project_id', true). */
  serverProject: string | null | undefined;
  /** From the server: comment on the connected database. */
  marker: string | null | undefined;
};

export type Verdict = { ok: true; role?: Role } | { ok: false; reason: string };

/** Endpoint id named by a connection string (pooler suffix removed), or null if it cannot be parsed. */
export function urlEndpoint(databaseUrl: string | undefined): string | null {
  try {
    const first = new URL(databaseUrl ?? "").host.split(".")[0] ?? "";
    return first.replace(/-pooler$/, "") || null;
  } catch {
    return null;
  }
}

/** Every connection variable must name the same endpoint: a script may use any of them, so none may stray. */
function strayConnectionVariable(env: Record<string, string | undefined>): string | null {
  const main = urlEndpoint(env.DATABASE_URL);
  for (const name of ["DATABASE_URL_POOLED", "DATABASE_URL_UNPOOLED", "DIRECT_DATABASE_URL"]) {
    if (env[name] && urlEndpoint(env[name]) !== main) return name;
  }
  return null;
}

const byEndpoint = (ep: string | null | undefined) => REGISTRY.find((r) => r.endpoint !== null && r.endpoint === ep);

/** Checks that can be made BEFORE connecting, so a known real target is refused without touching it. */
export function preflightTestTarget(env: { DATABASE_URL?: string; NODE_ENV?: string; NEON_BRANCH_ID?: string; [k: string]: string | undefined }): Verdict {
  if (env.NODE_ENV !== "test") return { ok: false, reason: "NODE_ENV=test is required" };
  const ep = urlEndpoint(env.DATABASE_URL);
  if (!ep) return { ok: false, reason: "DATABASE_URL is missing or invalid" };
  const stray = strayConnectionVariable(env);
  if (stray) return { ok: false, reason: `${stray} names a different endpoint from DATABASE_URL` };
  const known = byEndpoint(ep);
  if (known) return { ok: false, reason: `DATABASE_URL points at the ${known.role.toUpperCase()} branch` };
  if (!env.NEON_BRANCH_ID) return { ok: false, reason: "NEON_BRANCH_ID is not set" };
  const knownBranch = REGISTRY.find((r) => r.branch === env.NEON_BRANCH_ID);
  if (knownBranch) return { ok: false, reason: `NEON_BRANCH_ID is the ${knownBranch.role.toUpperCase()} branch` };
  return { ok: true };
}

/** Full test-target decision from the environment plus what the server reports about itself. */
export function evaluateTestTarget(
  env: { DATABASE_URL?: string; NODE_ENV?: string; NEON_BRANCH_ID?: string; [k: string]: string | undefined },
  id: Identity,
): Verdict {
  const pre = preflightTestTarget(env);
  if (!pre.ok) return pre;
  if (id.serverProject !== PROJECT_ID) return { ok: false, reason: "the server does not report the OroConnect project" };
  if (!id.serverEndpoint) return { ok: false, reason: "the server did not report which endpoint it is" };
  const real = byEndpoint(id.serverEndpoint);
  if (real) return { ok: false, reason: `the server is the ${real.role.toUpperCase()} branch` };
  if (id.serverEndpoint !== urlEndpoint(env.DATABASE_URL)) {
    return { ok: false, reason: "the connected server is not the endpoint DATABASE_URL names" };
  }
  if (id.marker !== DISPOSABLE_MARKER) return { ok: false, reason: "the database is not marked as a disposable test branch" };
  return { ok: true };
}

export type MaintenanceRequest = {
  operation: string;
  allow: readonly ("development" | "production")[];
  /** Manila calendar date, YYYY-MM-DD. Injectable for tests. */
  today?: string;
};

export function manilaDate(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
}

export function evaluateMaintenanceTarget(
  env: { DATABASE_URL?: string; NEON_BRANCH_ID?: string; [k: string]: string | undefined },
  id: Identity,
  req: MaintenanceRequest,
): Verdict {
  const ep = urlEndpoint(env.DATABASE_URL);
  if (!ep) return { ok: false, reason: "DATABASE_URL is missing or invalid" };
  const stray = strayConnectionVariable(env);
  if (stray) return { ok: false, reason: `${stray} names a different endpoint from DATABASE_URL` };
  if (id.serverProject !== PROJECT_ID) return { ok: false, reason: "the server does not report the OroConnect project" };
  if (!id.serverEndpoint) return { ok: false, reason: "the server did not report which endpoint it is" };
  const real = byEndpoint(id.serverEndpoint);
  if (!real) return { ok: false, reason: "the connected server is not a known OroConnect branch" };
  if (id.serverEndpoint !== ep) return { ok: false, reason: "the connected server is not the endpoint DATABASE_URL names" };
  if (env.NEON_BRANCH_ID !== real.branch) {
    return { ok: false, reason: `NEON_BRANCH_ID does not match the connected ${real.role} branch` };
  }
  if (real.role !== "development" && real.role !== "production") {
    return { ok: false, reason: `the ${real.role} branch is not a valid target for this script` };
  }
  if (!req.allow.includes(real.role)) {
    return { ok: false, reason: `this script may not run against the ${real.role.toUpperCase()} branch` };
  }
  if (real.role === "production") {
    const expected = `${req.operation}:${req.today ?? manilaDate()}`;
    if (env[PRODUCTION_APPROVAL_VAR] !== expected) {
      return { ok: false, reason: `production needs ${PRODUCTION_APPROVAL_VAR}=${expected} (explicit, per-operation, dated today)` };
    }
  }
  return { ok: true, role: real.role };
}

/** Opens a short-lived connection with the script's own DATABASE_URL and asks the SERVER who it is. */
export async function readServerIdentity(databaseUrl: string): Promise<Identity> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const r = await client.query(
      `SELECT current_setting('neon.endpoint_id', true) AS endpoint,
              current_setting('neon.project_id', true) AS project,
              shobj_description(d.oid, 'pg_database') AS marker
         FROM pg_database d WHERE d.datname = current_database()`,
    );
    const row = r.rows[0] ?? {};
    return { serverEndpoint: row.endpoint || null, serverProject: row.project || null, marker: row.marker ?? null };
  } finally {
    await client.end();
  }
}

/** Automated tests: refuse unless the target is a marked disposable branch. Call before using the pool. */
export async function assertDisposableTestTarget(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const pre = preflightTestTarget(env);
  if (!pre.ok) throw new Error(`REFUSED: automated tests run only on a disposable test branch (${pre.reason}).`);
  const verdict = evaluateTestTarget(env, await readServerIdentity(env.DATABASE_URL as string));
  if (!verdict.ok) throw new Error(`REFUSED: automated tests run only on a disposable test branch (${verdict.reason}).`);
}

/** Administration scripts: refuse unless the target is a known branch this script is allowed to change. */
export async function assertMaintenanceTarget(req: MaintenanceRequest, env: NodeJS.ProcessEnv = process.env): Promise<Role> {
  if (!urlEndpoint(env.DATABASE_URL)) throw new Error("REFUSED: DATABASE_URL is missing or invalid.");
  const verdict = evaluateMaintenanceTarget(env, await readServerIdentity(env.DATABASE_URL as string), req);
  if (!verdict.ok) throw new Error(`REFUSED: ${req.operation} was not run (${verdict.reason}).`);
  return verdict.role as Role;
}
