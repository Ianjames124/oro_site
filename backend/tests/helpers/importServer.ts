/**
 * The backend with a stand-in for its database, for the tests of the administrator's masterlist import over HTTP.
 * Everything is in memory. It imitates a transaction, its undoing and the table lock; it does not prove that
 * PostgreSQL does the same.
 */
import { randomBytes } from "node:crypto";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/not_a_database";
process.env.APP_SECRET = randomBytes(32).toString("hex");
process.env.MAIL_PROVIDER = "none";
process.env.IMPORT_MAX_FILE_MB = "1";
process.env.IMPORT_MAX_SESSIONS = "2";
const { pool } = await import("../../src/database/pool.ts");
const { env } = await import("../../src/config/env.ts");
export const { app } = await import("../../src/app.ts");
const { issueSessionToken } = await import("../../src/services/sessionService.ts");
export const sessions = await import("../../src/services/importFile/sessions.ts");

export const ADMIN = 1, OTHER_ADMIN = 2, THIRD_ADMIN = 3, RESIDENT = 9;
type Row = Record<string, any>;
const account = (id: number) => ({ id, name: `Person ${id}`, email: `p${id}@example.invalid`, role: id === RESIDENT ? "resident" : "admin", verification_status: "verified", auth_version: 0, verification_updated_at: null });

const state = {
  residents: [] as Row[], audits: [] as Row[], statements: [] as string[],
  /** Called before a statement is carried out. It may throw. */
  before: null as null | ((sql: string) => unknown),
  /** The database commits, but its answer never arrives. */
  loseCommit: false,
};
export const db = state;
export const logged: string[] = [];
export function reset(residents: Row[] = []) {
  Object.assign(state, { residents, audits: [], statements: [], before: null, loseCommit: false });
  logged.length = 0;
  for (const user of [ADMIN, OTHER_ADMIN, THIRD_ADMIN]) sessions.closeSession(user);
}
let nextId = 100;
export const onRecord = (values: Row): Row => ({ id: nextId++, user_id: null, middle_name: null, suffix: null, birthdate: null, resident_code: null, address: "1 A St", house_no: null, purok: "1", masterlist_status: "active", record_source: "admin_entry", ...values });

let table: Promise<void> = Promise.resolve();
function connection(inTransaction: boolean) {
  let undo: (() => void)[] = [];
  let release: (() => void) | null = null;
  let readOnly = false;
  const end = () => { undo = []; readOnly = false; release?.(); release = null; };
  const write = (rows: Row[], row: Row) => {
    if (readOnly) throw Object.assign(new Error("read-only transaction"), { code: "25006" });
    rows.push(row);
    undo.push(() => rows.splice(rows.indexOf(row), 1));
  };
  async function query(input: unknown, values: any[] = []): Promise<{ rows: Row[]; rowCount: number }> {
    const sql = (typeof input === "string" ? input : (input as { text: string }).text).replace(/\s+/g, " ").trim();
    await new Promise((done) => setImmediate(done));
    state.statements.push(sql);
    await state.before?.(sql);
    let rows: Row[] = [];
    if (sql === "ROLLBACK") { for (const step of undo.reverse()) step(); end(); }
    else if (sql === "COMMIT") { end(); if (state.loseCommit) throw Object.assign(new Error("connection lost"), { code: "08006" }); }
    else if (sql === "SET TRANSACTION READ ONLY") readOnly = true;
    else if (sql.startsWith("LOCK TABLE residents")) { const earlier = table; table = new Promise((done) => { release = done; }); await earlier; }
    else if (sql.startsWith("INSERT INTO residents")) for (const values_ of JSON.parse(values[0]) as Row[]) { const row = onRecord(values_); write(state.residents, row); rows.push({ id: row.id }); }
    else if (sql.startsWith("INSERT INTO admin_action_audit_logs")) write(state.audits, { action: values[0], actor: values[1], metadata: JSON.parse(values[3]), created_at: new Date() });
    // The history. That PostgreSQL searches in the same way is not shown here.
    else if (sql.includes("FROM admin_action_audit_logs") && sql.includes("strpos")) {
      const found = state.audits.filter(({ metadata }) => !values[0] || JSON.stringify(metadata).toLowerCase().includes(values[0].toLowerCase()));
      rows = sql.includes("count(*)") ? [{ total: String(found.length) }] : found.slice(values[4], values[4] + values[3]).map((entry, index) => ({ ...entry, id: String(index + 1), actor_name: `Person ${entry.actor}` }));
    }
    else if (sql.includes("FROM admin_action_audit_logs")) rows = state.audits.filter(({ action, metadata }) => action === "masterlist_imported" && metadata.reference === values[0]).map((entry) => ({ ...entry, actor_name: `Person ${entry.actor}` }));
    else if (sql.includes("FROM residents")) rows = state.residents.map((row) => ({ ...row }));
    else if (/from users/i.test(sql)) rows = [account(Number(values[0]))];
    else if (inTransaction && /^(insert|update|delete)/i.test(sql)) throw new Error(`The stand-in does not know: ${sql.slice(0, 80)}`);
    return { rows, rowCount: rows.length };
  }
  return { query, release() {}, on() {}, off() {} };
}
Object.assign(pool, { query: connection(false).query, connect: async () => connection(true) });
for (const name of ["log", "info", "warn", "error"] as const) console[name] = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); };

const BASE = "/admin/masterlist-import";
const SEED = `${env.csrfCookieName}=${randomBytes(32).toString("hex")}`;
const csrfToken = async (): Promise<string> => ((await (await app.request("/csrf-token", { headers: { Cookie: SEED } })).json()) as any).data.csrf_token;
async function request(user: number | null, method: string, path: string, body: unknown, csrf: boolean) {
  const headers: Record<string, string> = {};
  const cookies = user === null ? [] : [`${env.sessionCookieName}=${issueSessionToken(user, 0, 600, "full", user === RESIDENT ? "resident" : "admin")}`];
  if (method !== "GET" && csrf) {
    cookies.push(SEED);
    headers["X-CSRF-Token"] = await csrfToken();
  }
  headers.Cookie = cookies.join("; ");
  if (body !== undefined && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
  return app.request(path, { method, headers, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) });
}
async function send(...what: Parameters<typeof request>) {
  const response = await request(...what);
  return { status: response.status, body: (await response.json()) as any, headers: response.headers };
}
export const call = (user: number | null, method: string, path: string, body?: unknown, csrf = true) => send(user, method, BASE + path, body, csrf);
/** For the files, which are not JSON. */
export const download = async (user: number | null, method: string, path: string, body?: unknown) => {
  const response = await request(user, method, BASE + path, body, true);
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
};
export const signOut = (user: number) => send(user, "POST", "/logout", undefined, true);
export const form = (bytes: Uint8Array | string, name = "residents.xlsx", separator?: string) => { const data = new FormData(); if (separator) data.append("separator", separator); data.append("file", new File([bytes as BlobPart], name)); return data; };
