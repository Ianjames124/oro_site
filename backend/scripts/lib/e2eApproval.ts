// Shared by scripts/dev-e2e-approval-*.ts: a made-up phone, a made-up administrator and what the database says.
// DISPOSABLE, marked Neon test branch only; load scripts/lib/isolatedTest.ts first.
import { randomBytes } from "node:crypto";
import { refusedRequests, testStorage } from "./isolatedTest.ts";
import { assertDisposableTestTarget } from "./targetGuard.ts";

await assertDisposableTestTarget();
export const { pool } = await import("../../src/database/pool.ts");
export const { withTransaction } = await import("../../src/database/transaction.ts");
export const codes = await import("../../src/services/verificationCodeService.ts");
const { createApp } = await import("../../src/app.ts");
const { setAuthTestMailSink } = await import("../../src/services/authMail.ts");
const { hashPassword } = await import("../../src/utils/crypto.ts");
export { refusedRequests, testStorage };

const mail = new Map<string, string>();
setAuthTestMailSink(async (m) => {
  mail.set(m.to, m.text!.match(/\b[0-9]{6}\b/)![0]);
  return { state: "accepted", providerResponse: "isolated_test_sink" };
});

let passed = 0, failed = 0;
export function check(area: string, expected: string, ok: boolean, actual: string) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  [${area}] ${expected} | actual: ${actual}`);
}
export async function finish(): Promise<never> {
  check("isolation", "nothing tried to leave this computer", refusedRequests.length === 0, `${refusedRequests.length} web requests`);
  console.log(`\n${passed} passed, ${failed} failed`);
  await pool.end();
  process.exit(failed ? 1 : 0);
}

/** Letters only, new for every run, so a run never meets the people of an earlier one. */
export const tag = "K" + [...randomBytes(9)].map((b, i) => (i % 2 ? "bdgklmnprst"[b % 11] : "aeiou"[b % 5])).join("");
export const addr = (label: string) => `${label}-${tag.toLowerCase()}@oroconnect-test.example.invalid`;
const password = "Synthetic-" + randomBytes(6).toString("hex") + "-Pw1!";
export const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

export const localApp = createApp();
const app = localApp;
export type Send = (path: string, init: RequestInit) => Promise<Response>;
export type Answer = { status: number; data: any; message: string };
/** One browser or phone. `peer` is its internet connection as the server sees it. `send` can use a real local server instead. */
export function client(peer = randomBytes(16).toString("hex"), send: Send = async (path, init) => app.request(path, init, { trustedPeer: peer })) {
  const jar = new Map<string, string>();
  let csrf = "";
  async function call(path: string, body?: unknown, form?: FormData, extra: Record<string, string> = {}): Promise<Answer> {
    const headers: Record<string, string> = { Origin: "http://localhost:5173", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...extra };
    let init: RequestInit = { method: "GET", headers };
    if (form) { headers["X-CSRF-Token"] = csrf; init = { method: "POST", headers, body: form }; }
    else if (body !== undefined) { Object.assign(headers, { "Content-Type": "application/json", "X-CSRF-Token": csrf }); init = { method: "POST", headers, body: JSON.stringify(body) }; }
    const res = await send(path, init);
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";", 1)[0], at = pair.indexOf("="), value = pair.slice(at + 1);
      if (value) jar.set(pair.slice(0, at), value); else jar.delete(pair.slice(0, at));
    }
    const json = (res.headers.get("content-type") ?? "").includes("json") ? await res.json().catch(() => null) as any : (await res.arrayBuffer(), null);
    if (path === "/csrf-token" && res.ok) csrf = json.data.csrf_token;
    return { status: res.status, data: json?.data ?? null, message: json?.message ?? "" };
  }
  return { call, boot: (extra?: Record<string, string>) => call("/csrf-token", undefined, undefined, extra) };
}
export type Browser = ReturnType<typeof client>;

export type Person = { first: string; middle?: string; last: string; suffix?: string; birthdate?: string };
export type Registration = Person & { email: string; code?: string; peer?: string; send?: Send; headers?: () => Record<string, string>; noId?: boolean; unverified?: boolean; extra?: Record<string, string> };
/** Everything before the last button, so that several people can press it at the same moment. */
export async function prepare(r: Registration) {
  const c = client(r.peer, r.send), head = () => r.headers?.() ?? {};
  await c.boot(head());
  const issued = await c.call("/register/email-otp/request", { email: r.email }, undefined, head());
  if (issued.status !== 200) throw new Error(`email code: ${issued.status} ${issued.message}`);
  const bind = { registration_challenge_id: String(issued.data.registration_challenge_id), registration_attempt_id: issued.data.registration_attempt_id };
  if (!r.unverified) await c.call("/register/email-otp/verify", { email: r.email, otp: mail.get(r.email), ...bind }, undefined, head());
  return (over: Partial<Registration> = {}) => {
    const p = { ...r, ...over }, form = new FormData();
    const fields: Record<string, string> = {
      name: [p.first, p.middle, p.last, p.suffix].filter(Boolean).join(" "), first_name: p.first, middle_name: p.middle ?? "", last_name: p.last, suffix: p.suffix ?? "",
      email: p.email, phone_number: "09171234567", password, id_type: "national_id", id_number: "MADE-UP-1", birthdate: p.birthdate ?? "", gender: "Female", house_no: "1",
      address: "Made-up address, Oro Site", purok: "Purok 9", ...bind, ...(p.code === undefined ? {} : { verification_code: p.code }), ...p.extra,
    };
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    if (!p.noId) form.append("government_id", new File([PNG], "id.png", { type: "image/png" }));
    return c.call("/register", undefined, form, head());
  };
}
export const register = async (r: Registration) => (await prepare(r))();

export async function signIn(email: string, c = client()) {
  await c.boot();
  const answer = await c.call("/login", { email, password });
  if (answer.data?.challenge_id) return { c, answer: await c.call("/admin/auth/verify-otp", { challenge_id: answer.data.challenge_id, otp: mail.get(email) }) };
  return { c, answer };
}
export async function makeAdmin(label: string) {
  const { rows } = await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status) VALUES ($1,$2,'09170000014',$3,'admin','verified') RETURNING id`, [`Made-up ${label}`, addr(label), await hashPassword(password)]);
  const { c, answer } = await signIn(addr(label));
  if (answer.status !== 200) throw new Error("The made-up administrator could not sign in.");
  return { id: rows[0].id as number, call: c.call };
}
export type Admin = Awaited<ReturnType<typeof makeAdmin>>;

export async function record(p: Person, over: { status?: string; source?: string; userId?: number; code?: string } = {}) {
  const { rows } = await pool.query(`INSERT INTO residents(first_name,middle_name,last_name,suffix,birthdate,address,purok,masterlist_status,record_source,user_id,resident_code)
    VALUES ($1,$2,$3,$4,$5,'Made-up masterlist record','Purok 9',$6,$7,$8,$9) RETURNING id`, [p.first, p.middle ?? null, p.last, p.suffix ?? null, p.birthdate ?? null, over.status ?? "active", over.source ?? "admin_entry", over.userId ?? null, over.code ?? null]);
  return rows[0].id as number;
}
/** Issues a code through the administrator's own endpoint. */
export async function issue(admin: Admin, residentId: number) {
  const answer = await admin.call(`/admin/residents/${residentId}/verification-code`, { id_checked_in_person: true, birthdate_warning_acknowledged: true });
  if (answer.status !== 201) throw new Error(`issue: ${answer.status} ${answer.message}`);
  return answer.data.code as string;
}
/** A code row the endpoints would not make: expired, or for a record that may have none. */
export async function plantCode(residentId: number, issuer: number, expired = false) {
  const code = codes.generateCode();
  await pool.query(`INSERT INTO resident_verification_codes(resident_id,code_hash,issued_by,id_checked_in_person,issued_at,expires_at) VALUES ($1,$2,$3,true,now()-interval '20 days',now()+$4::interval)`, [residentId, codes.hashCode(code), issuer, expired ? "-1 day" : "5 days"]);
  return code;
}
export const residentRow = async (id: number) => (await pool.query(`SELECT *, birthdate::text AS birthdate FROM residents WHERE id = $1`, [id])).rows[0];
export const codeState = async (code: string) => {
  const { rows: [row] } = await pool.query(`SELECT used_at, used_by_user_id, revoked_at, expires_at <= now() AS expired FROM resident_verification_codes WHERE code_hash = $1`, [codes.hashCode(codes.normalizeCode(code)!)]);
  return !row ? { state: "none", by: null } : { state: row.used_at ? "used" : row.revoked_at ? "cancelled" : row.expired ? "expired" : "unused", by: row.used_by_user_id as number | null };
};

/** What the account really is: status, record, case, reason, notices, and what the services answer after signing in. */
export async function outcome(email: string) {
  const { rows: [user] } = await pool.query(`SELECT id, verification_status FROM users WHERE email = $1`, [email.toLowerCase()]);
  if (!user) return { exists: false as const, id: 0, status: "no account", residentId: null, log: null, reason: "", notices: [] as string[], emails: [] as string[], open: false, services: "", signIn: 0 };
  const one = async (sql: string) => (await pool.query(sql, [user.id])).rows;
  const [linked] = await one("SELECT id FROM residents WHERE user_id = $1");
  const [log] = await one("SELECT * FROM face_verification_logs WHERE user_id = $1 ORDER BY id DESC LIMIT 1");
  const [why] = await one("SELECT metadata_json->>'reason' AS reason FROM admin_action_audit_logs WHERE action_type = 'verification_code_not_applied' AND actor_user_id = $1");
  const { c, answer } = await signIn(email);
  const services = [];
  for (const path of ["/documents/my-requests", "/appointment/officials", "/complaint/mine"]) services.push((await c.call(path)).status);
  return { exists: true as const, id: user.id as number, status: user.verification_status as string, residentId: (linked?.id ?? null) as number | null, log, reason: (why?.reason ?? "") as string,
    notices: (await one("SELECT title FROM user_notifications WHERE user_id = $1 ORDER BY id")).map((r) => r.title as string),
    emails: (await one("SELECT template_type FROM scheduled_notifications WHERE user_id = $1 ORDER BY id")).map((r) => r.template_type as string),
    open: answer.status === 200 && services.every((s) => s === 200), services: services.join("/"), signIn: answer.status };
}
export type Outcome = Awaited<ReturnType<typeof outcome>>;
const shown = (o: Outcome, code?: { state: string }) => `account ${o.status}, record ${o.residentId ?? "none"}, code ${code?.state ?? "-"}, services ${o.services}${o.reason ? `, staff see: ${o.reason}` : ""}`;

export async function expectApproved(area: string, what: string, answer: Answer, email: string, residentId: number, code: string) {
  const o = await outcome(email), state = await codeState(code);
  check(area, `${what}: approved, linked to its own record, code used up, services open`, answer.status === 201 && answer.data?.auto_approved === true && o.status === "verified" && o.residentId === residentId
    && o.log?.verification_status === "verified" && o.log.matched_resident_id === residentId && state.state === "used" && state.by === o.id && o.open
    && o.notices.includes("Identity verification approved") && o.emails.includes("verification_approved"), `${answer.status}, ${shown(o, state)}`);
  return o;
}
/** Not approved: the account waits, belongs to no record, the code is as it was, and every service is closed. */
export async function expectPending(area: string, what: string, answer: Answer, email: string, options: { code?: string; state?: string; reason?: string } = {}) {
  const o = await outcome(email), state = options.code ? await codeState(options.code) : undefined;
  const leaks = /masterlist|birthdate|namesake|expired|already used|cancel|record/i.test(answer.message);
  check(area, `${what}: waits for staff, no record, services closed`, answer.status === 201 && answer.data?.auto_approved === false && o.status === "pending" && o.residentId === null && !o.open
    && o.services.split("/").every((s) => s === "401" || s === "403") && !o.notices.includes("Identity verification approved") && !o.emails.includes("verification_approved")
    && (state === undefined || state.state === (options.state ?? "unused")) && (options.reason === undefined || o.reason === options.reason) && !leaks, `${answer.status}, ${shown(o, state)}${leaks ? ", THE ANSWER TELLS TOO MUCH" : ""}`);
  return o;
}
/** Lets time pass for the general registration limits only. The limits on barangay codes stay as they are. */
export const ageGeneralLimits = () => pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours' WHERE scope IN ('register:complete','registration:issue','registration:verify','login')`);
/** Looks at everything this run left behind. */
export async function checkWhole() {
  const odd = (await pool.query(`SELECT
    (SELECT count(*) FROM (SELECT user_id FROM residents WHERE user_id IS NOT NULL GROUP BY user_id HAVING count(*) > 1) d)::int AS two_records,
    (SELECT count(*) FROM resident_verification_codes c JOIN residents r ON r.id = c.resident_id WHERE c.used_at IS NOT NULL AND r.user_id IS DISTINCT FROM c.used_by_user_id)::int AS used_not_linked,
    (SELECT count(*) FROM users u WHERE u.email LIKE '%-' || $1 || '@%' AND u.role = 'resident' AND u.verification_status = 'verified' AND NOT EXISTS (SELECT 1 FROM residents r WHERE r.user_id = u.id) AND u.password <> 'x')::int AS approved_without_record,
    (SELECT count(*) FROM users u JOIN residents r ON r.user_id = u.id WHERE u.email LIKE '%-' || $1 || '@%' AND u.verification_status = 'pending')::int AS linked_not_approved`, [tag.toLowerCase()])).rows[0];
  check("everything", "no half-finished approval anywhere", Object.values(odd).every((n) => n === 0), JSON.stringify(odd));
}
/** Runs independent pieces of work a few at a time: the test database is far away and the pool is small. */
export async function together<T>(work: (() => Promise<T>)[], atOnce = 4): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < work.length; i += atOnce) results.push(...await Promise.all(work.slice(i, i + atOnce).map((run) => run())));
  return results;
}
