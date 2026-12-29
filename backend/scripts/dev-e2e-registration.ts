// End-to-end registration / verification / approval scenarios, run in-process against the
// DISPOSABLE, marked Neon test branch ONLY. Nothing is emailed (NODE_ENV=test routes OTP mail to an
// in-memory sink, .invalid addresses only). All rows it creates are clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=50 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-registration.ts
import { randomBytes } from "node:crypto";
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

// Refuses production, the clean development branch, the archive and any unmarked branch: the SERVER must report a
// non-registry endpoint and carry the disposable marker (scripts/lib/targetGuard.ts). Runs before the pool is opened.
await assertDisposableTestTarget();
if (process.env.NODE_ENV !== "test") throw new Error("NODE_ENV=test is required (routes OTP mail to the in-memory sink).");
if (process.env.MAIL_PROVIDER !== "none") throw new Error("MAIL_PROVIDER=none is required (no real email may be sent).");

const { pool } = await import("../src/database/pool.ts");
const { createApp } = await import("../src/app.ts");
const { setAuthTestMailSink } = await import("../src/services/authMail.ts");
const { hashPassword } = await import("../src/utils/crypto.ts");

const PNG = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const mail = new Map<string, string>();
setAuthTestMailSink(async (m: { to: string; text?: string }) => {
  mail.set(m.to, m.text!.match(/\b[0-9]{6}\b/)![0]);
  return { state: "accepted", providerResponse: "isolated_test_sink" };
});

const results: { n: number; scenario: string; pass: boolean; detail: string }[] = [];
function check(n: number, scenario: string, pass: boolean, detail: string) {
  results.push({ n, scenario, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  [${n}] ${scenario} — ${detail}`);
}

const app = createApp();
function client() {
  const jar = new Map<string, string>(), peer = randomBytes(16).toString("hex");
  let csrf = "";
  async function call(path: string, body?: unknown, form?: FormData) {
    const headers: Record<string, string> = { Origin: "http://localhost:5173", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
    let init: RequestInit = { method: "GET", headers };
    if (form) { headers["X-CSRF-Token"] = csrf; init = { method: "POST", headers, body: form }; }
    else if (body !== undefined) { headers["Content-Type"] = "application/json"; headers["X-CSRF-Token"] = csrf; init = { method: "POST", headers, body: JSON.stringify(body) }; }
    const res = await app.request(path, init, { trustedPeer: peer });
    for (const c of res.headers.getSetCookie()) {
      const p = c.split(";", 1)[0], i = p.indexOf("="), v = p.slice(i + 1);
      if (v) jar.set(p.slice(0, i), v); else jar.delete(p.slice(0, i));
    }
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("json") ? await res.json().catch(() => null) : { bytes: (await res.arrayBuffer()).byteLength, type };
    if (path === "/csrf-token" && res.ok) csrf = (data as any).data.csrf_token;
    return { status: res.status, data: data as any };
  }
  return { call, boot: () => call("/csrf-token"), hasSession: () => jar.has("oroconnect_session") };
}

const password = "Synthetic-" + randomBytes(6).toString("hex") + "-Pw1!";
const stamp = Date.now().toString(36);
const addr = (label: string) => `${label}-${stamp}@oroconnect-dev.example.invalid`;

// -- synthetic admin ---------------------------------------------------------------
const adminEmail = addr("e2e-admin");
await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ('Synthetic E2E Admin',$1,'09170000010',$2,'admin','verified')`, [adminEmail, await hashPassword(password)]);
async function login(c: ReturnType<typeof client>, email: string, pw = password, adminOtp = false) {
  await c.boot();
  const r = await c.call("/login", { email, password: pw });
  if (adminOtp && r.data?.data?.challenge_id) {
    return c.call("/admin/auth/verify-otp", { challenge_id: r.data.data.challenge_id, otp: mail.get(email) });
  }
  return r;
}
const admin = client();
const adminLogin = await login(admin, adminEmail, password, true);
check(0, "Synthetic admin signs in (password + OTP)", adminLogin.status === 200 && admin.hasSession(), `status ${adminLogin.status}`);

// -- synthetic masterlist (official records, clearly labelled) --------------------------
async function masterRecord(first: string, middle: string | null, last: string, dob: string) {
  const ex = await pool.query(`SELECT id FROM residents WHERE first_name=$1 AND last_name=$2 AND record_source='admin_entry' AND coalesce(birthdate::text,'')=$3 LIMIT 1`, [first, last, dob]);
  if (ex.rows[0]) return ex.rows[0].id as number;
  return (await pool.query(`INSERT INTO residents(first_name,middle_name,last_name,birthdate,gender,address,purok,masterlist_status,record_source,verification_status)
    VALUES ($1,$2,$3,$4,'Female','SYNTHETIC masterlist record','Purok Test','active','admin_entry','pending') RETURNING id`, [first, middle, last, dob])).rows[0].id as number;
}
const tag = "SyntheticE2E" + stamp;                       // unique per run, so every run is independent
const m1 = await masterRecord(`${tag}Ana`, "Q", "Matchone", "1991-02-03");
const twinA = await masterRecord(`${tag}Twin`, null, "Duplicate", "1990-01-01");
const twinB = await masterRecord(`${tag}Twin`, null, "Duplicate", "1992-02-02");
const m4 = await masterRecord(`${tag}Dob`, null, "Birthcheck", "1985-05-05");

// -- registration helper (mirrors the mobile flow: OTP request -> verify -> multipart) --
type Reg = { email: string; first: string; middle?: string; last: string; birthdate?: string; idType?: string; omit?: string[]; badFile?: boolean; noId?: boolean };
async function register(c: ReturnType<typeof client>, r: Reg) {
  await c.boot();
  const issue = await c.call("/register/email-otp/request", { email: r.email });
  const b = issue.data?.data;
  if (issue.status !== 200 || !b?.registration_challenge_id) return { stage: "otp-request", res: issue };
  const bind = { registration_challenge_id: String(b.registration_challenge_id), registration_attempt_id: b.registration_attempt_id };
  const ver = await c.call("/register/email-otp/verify", { email: r.email, otp: mail.get(r.email), ...bind });
  if (ver.status !== 200) return { stage: "otp-verify", res: ver };
  const f = new FormData();
  const fields: Record<string, string> = {
    name: [r.first, r.middle, r.last].filter(Boolean).join(" "), first_name: r.first, middle_name: r.middle ?? "", last_name: r.last, suffix: "",
    email: r.email, phone_number: "09171234567", password, id_type: r.idType ?? "national_id", id_number: "SYN-0001",
    birthdate: r.birthdate ?? "", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address, Oro Site", purok: "Purok Test", ...bind,
  };
  for (const k of r.omit ?? []) delete fields[k];
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  if (!r.noId) f.append("government_id", new File([r.badFile ? new TextEncoder().encode("not an image at all") : PNG], "id.png", { type: "image/png" }));
  f.append("selfie", new File([PNG], "selfie.png", { type: "image/png" }));
  return { stage: "register", res: await c.call("/register", undefined, f) };
}
const userRow = async (email: string) => (await pool.query(`SELECT id, verification_status FROM users WHERE email=$1`, [email])).rows[0];
const logFor = async (userId: number) => (await pool.query(`SELECT id, verification_status, masterlist_match_status, matched_resident_id, government_id_type, government_id_path IS NOT NULL AS has_id, selfie_path IS NOT NULL AS has_selfie FROM face_verification_logs WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [userId])).rows[0];
const residentOf = async (userId: number) => (await pool.query(`SELECT id, record_source, verification_status, first_name FROM residents WHERE user_id=$1`, [userId])).rows[0];

async function adminDecision(path: "approve" | "reject", logId: number, extra: Record<string, unknown> = {}, status = "pending") {
  const begin = await admin.call("/face/review/begin", { verification_log_id: logId });
  const cur = begin.status === 200 ? "under_review" : status;
  return admin.call(`/face/review/${path}`, { verification_log_id: logId, expected_status: cur, ...extra });
}

// ===== 1. Valid masterlist match: submit -> pending + restricted -> staff reviews evidence -> auto-link ============
const e1 = addr("match"), r1c = client();
const s1 = await register(r1c, { email: e1, first: `${tag}Ana`, middle: "Q", last: "Matchone", birthdate: "1991-02-03" });
const u1 = await userRow(e1), l1 = u1 ? await logFor(u1.id) : null;
check(1, "Registration with multipart ID evidence is accepted", s1.res.status === 201 && u1?.verification_status === "pending" && l1?.has_id && l1?.has_selfie,
  `status ${s1.res.status}, account ${u1?.verification_status}, evidence stored ${l1?.has_id}/${l1?.has_selfie}`);
check(1, "Exact masterlist name is classified possible_match (not approved)", l1?.masterlist_match_status === "possible_match" && l1?.matched_resident_id === m1 && l1?.verification_status === "pending",
  `match=${l1?.masterlist_match_status}, log=${l1?.verification_status}, resident link ${(await residentOf(u1.id)) ? "EXISTS (wrong)" : "none yet"}`);
// pending account behaviour
const p1 = client(); const pl = await login(p1, e1);
check(9, "Pending account can sign in only to a status view", pl.data?.data?.status_only === true || pl.status === 403, `login ${pl.status} status_only=${pl.data?.data?.status_only}`);
const ps = await p1.call("/registration/status");
check(9, "Pending account sees its registration status", ps.status === 200 && ps.data?.data?.registration_status === "pending", `${ps.status} ${ps.data?.data?.registration_status}`);
const svc = await p1.call("/documents/my-requests");
check(9, "Pending account is denied resident services", svc.status === 403 || svc.status === 401, `GET /documents/my-requests -> ${svc.status}`);
// admin sees it
// Searching by the applicant's email keeps this check independent of how many other pending cases exist.
const q = await admin.call(`/face/queue?status=pending&q=${encodeURIComponent(e1)}&page_size=100`);
const row = q.data?.data?.items?.find((x: any) => x.id === l1?.id);
check(10, "Admin queue lists the new registration with submitted name + match", q.status === 200 && !!row, `queue ${q.status}, found=${!!row}, keys=${row ? Object.keys(row).slice(0, 12).join(",") : "-"}`);
const d1 = await admin.call(`/face/detail/${l1?.id}`);
console.log("   detail keys:", Object.keys(d1.data?.data ?? {}).join(","));
check(10, "Case detail shows applicant name/email, submission, masterlist candidate and the ID type", d1.status === 200 && !!d1.data?.data?.verification?.user_name && d1.data.data.verification.user_email === e1 && !!d1.data.data.submission?.submitted_name && d1.data.data.candidates?.length === 1 && d1.data.data.verification.government_id_type === "national_id",
  `name=${d1.data?.data?.verification?.user_name}, candidates=${d1.data?.data?.candidates?.length}, id=${d1.data?.data?.verification?.government_id_type}`);
const qs = await admin.call(`/face/queue?q=${encodeURIComponent(e1)}&page_size=10`);
check(10, "Queue search by email finds the case and returns user_name/user_email", qs.status === 200 && qs.data?.data?.items?.length === 1 && qs.data.data.items[0].user_email === e1, `status ${qs.status}, hits=${qs.data?.data?.items?.length}`);
const qall = await admin.call("/face/queue?status=all&page_size=100");
check(10, "Queue status=all lists decided and open cases", qall.status === 200 && qall.data?.data?.total >= (q.data?.data?.total ?? 0), `all=${qall.data?.data?.total}, pending=${q.data?.data?.total}`);
const img = await admin.call(`/face/id-image/${l1?.id}`);
check(4, "Staff can view the stored ID evidence", img.status === 200 && String(img.data?.type).startsWith("image/"), `${img.status} ${img.data?.type} ${img.data?.bytes} bytes`);
const a1x = await adminDecision("approve", l1.id, {});
check(5, "Staff approval without choosing who it is is refused, even with one matching record", a1x.status === 422 && (await userRow(e1)).verification_status === "pending" && !(await residentOf(u1.id)), `approve -> ${a1x.status}`);
const found = await admin.call(`/face/review/records?verification_log_id=${l1.id}&search=${encodeURIComponent(`${tag}ANA matchone`)}`);
check(5, "The record search of the approval window finds the record and says that the name is the same", found.status === 200 && found.data?.data?.records?.some((r: any) => r.id === m1 && r.match === "same" && r.cannot_link_reason === null), `status ${found.status}, hits=${found.data?.data?.records?.length}`);
const notAdmin = await p1.call(`/face/review/records?verification_log_id=${l1.id}&search=a`);
check(5, "An applicant cannot search the masterlist", [401, 403].includes(notAdmin.status), `status ${notAdmin.status}`);
const a1 = await admin.call("/face/review/approve", { verification_log_id: l1.id, expected_status: "under_review", resident_id: m1 });
const u1b = await userRow(e1), res1 = await residentOf(u1.id), l1b = await logFor(u1.id);
check(5, "Staff approval links the record that staff chose", a1.status === 200 && u1b.verification_status === "verified" && res1?.id === m1 && l1b.masterlist_match_status === "administrator_confirmed",
  `approve ${a1.status}, account=${u1b.verification_status}, linked resident=${res1?.id}(expected ${m1}), match=${l1b.masterlist_match_status}`);
const p1b = client(); const pl2 = await login(p1b, e1);
const svc2 = await p1b.call("/documents/my-requests");
check(8, "Approved resident signs in with full access", pl2.status === 200 && svc2.status === 200, `login ${pl2.status}, resident service ${svc2.status}`);
const note = await pool.query(`SELECT count(*)::int n FROM user_notifications WHERE user_id=$1`, [u1.id]);
check(10, "Resident is notified of the decision (database)", note.rows[0].n >= 1, `${note.rows[0].n} notification(s)`);

// ===== 2/3. Not on masterlist -> pending staff approval -> staff approves as non-masterlist resident ================
const e2 = addr("nomatch");
const s2 = await register(client(), { email: e2, first: `${tag}Nobody`, last: "Notlisted", birthdate: "1999-09-09" });
const u2 = await userRow(e2), l2 = await logFor(u2.id);
check(2, "Resident not on the masterlist is queued for staff approval", s2.res.status === 201 && u2.verification_status === "pending" && l2.masterlist_match_status === "no_match",
  `account ${u2.verification_status}, match=${l2.masterlist_match_status}`);
const a2a = await adminDecision("approve", l2.id, {});
check(3, "Approval without choosing a record or non-masterlist option is refused", a2a.status === 422 && (await userRow(e2)).verification_status === "pending", `approve -> ${a2a.status}`);
const a2 = await admin.call("/face/review/approve", { verification_log_id: l2.id, expected_status: "under_review", create_resident: true });
const res2 = await residentOf(u2.id);
check(3, "Staff approves as a non-masterlist resident", a2.status === 200 && (await userRow(e2)).verification_status === "verified" && res2?.record_source === "registration",
  `approve ${a2.status}, resident source=${res2?.record_source}`);
const official = await pool.query(`SELECT count(*)::int n FROM residents WHERE id=$1 AND record_source IN ('admin_entry','existing_system')`, [res2?.id]);
check(3, "The new record does not count as an official masterlist record", official.rows[0].n === 0, `official rows=${official.rows[0].n}`);

// ===== 4. Staff rejection with a reason ================================================================
const e4 = addr("reject");
await register(client(), { email: e4, first: `${tag}Rej`, last: "Rejected", birthdate: "2000-01-01" });
const u4 = await userRow(e4), l4 = await logFor(u4.id);
const noReason = await admin.call("/face/review/reject", { verification_log_id: l4.id, expected_status: "pending", reason: "" });
check(4, "Rejection without a reason is refused", noReason.status === 422, `status ${noReason.status}`);
const rj = await adminDecision("reject", l4.id, { reason: "ID photo is unreadable. Please retake." });
const rc = client(); await login(rc, e4);
const rs = await rc.call("/registration/status");
check(4, "Rejection is recorded and the resident sees the reason", rj.status === 200 && (await userRow(e4)).verification_status === "rejected" && /unreadable/.test(rs.data?.data?.message ?? ""),
  `reject ${rj.status}, account=${(await userRow(e4)).verification_status}, resident message="${rs.data?.data?.message}"`);
const rsvc = await rc.call("/documents/my-requests");
check(9, "Rejected account stays blocked from resident services", rsvc.status === 403 || rsvc.status === 401, `status ${rsvc.status}`);

// ===== 5. Unsupported ID document ======================================================================
const e5 = addr("badtype");
const s5 = await register(client(), { email: e5, first: `${tag}Pass`, last: "Port", idType: "passport", birthdate: "1990-01-01" });
check(5, "Unsupported ID type (passport) is rejected, no account created", s5.res.status === 422 && !(await userRow(e5)), `status ${s5.res.status}, user exists=${!!(await userRow(e5))}`);
const s5b = await register(client(), { email: addr("fakeimg"), first: `${tag}Fake`, last: "Image", badFile: true, birthdate: "1990-01-01" });
check(5, "A non-image upload is rejected, no account created", s5b.res.status === 400 || s5b.res.status === 422, `status ${s5b.res.status}, user exists=${!!(await userRow(addr("fakeimg")))}`);

// ===== 6. Duplicate registration ======================================================================
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'`);
const s6 = await register(client(), { email: e1, first: `${tag}Ana`, middle: "Q", last: "Matchone", birthdate: "1991-02-03" });
const dupUsers = await pool.query(`SELECT count(*)::int n FROM users WHERE email=$1`, [e1]);
const dupLogs = await pool.query(`SELECT count(*)::int n FROM face_verification_logs WHERE user_id=$1`, [u1.id]);
check(6, "Registering the same email again is refused", [409, 422].includes(s6.res.status) && dupUsers.rows[0].n === 1 && dupLogs.rows[0].n === 1, `stage ${s6.stage}, status ${s6.res.status}, accounts=${dupUsers.rows[0].n}, cases=${dupLogs.rows[0].n}`);
const e6 = addr("samename");
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'`);
await register(client(), { email: e6, first: `${tag}Ana`, middle: "Q", last: "Matchone", birthdate: "1991-02-03" });
const u6 = await userRow(e6), l6 = u6 ? await logFor(u6.id) : null;
check(6, "A second applicant with an already-linked masterlist name is flagged, never auto-linked", l6?.masterlist_match_status === "already_linked" && l6?.matched_resident_id === null, `match=${l6?.masterlist_match_status}`);
const a6 = await adminDecision("approve", l6.id, {});
check(6, "Approval cannot silently create a duplicate association", a6.status === 422 && (await residentOf(u6.id)) === undefined, `approve -> ${a6.status}, resident link=${(await residentOf(u6.id)) ? "EXISTS (wrong)" : "none"}`);
const a6b = await admin.call("/face/review/approve", { verification_log_id: l6.id, expected_status: "under_review", resident_id: m1 });
check(6, "Staff cannot link a masterlist record that already belongs to another account", a6b.status === 409 || a6b.status === 422, `approve with taken record -> ${a6b.status}`);
const a6c = await admin.call("/face/review/approve", { verification_log_id: l6.id, expected_status: "under_review", create_resident: true });
check(6, "“Not on the masterlist” is refused while a record with the same name was not compared", a6c.status === 409 && a6c.data?.data?.records_to_compare?.includes(m1) && !(await residentOf(u6.id)), `approve -> ${a6c.status}`);
const a6d = await admin.call("/face/review/approve", { verification_log_id: l6.id, expected_status: "under_review", create_resident: true, other_people: a6c.data?.data?.records_to_compare ?? [] });
check(6, "…and accepted once staff confirmed that every one of them is another person", a6d.status === 200 && (await residentOf(u6.id))?.record_source === "registration" && (await residentOf(u1.id))?.id === m1, `approve -> ${a6d.status}`);

// ===== 7. Missing / invalid registration information ===================================================
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'`);
const invalid: [string, Reg][] = [
  ["missing first name", { email: addr("v1"), first: "x", last: "Y", omit: ["first_name"] }],
  ["missing last name", { email: addr("v2"), first: "x", last: "Y", omit: ["last_name"] }],
  ["missing ID type", { email: addr("v3"), first: "x", last: "Y", omit: ["id_type"] }],
  ["impossible birthdate", { email: addr("v4"), first: "x", last: "Y", birthdate: "2020-02-31" }],
  ["future birthdate", { email: addr("v5"), first: "x", last: "Y", birthdate: "2999-01-01" }],
  ["missing ID image", { email: addr("v6"), first: "x", last: "Y", noId: true }],
  ["missing password", { email: addr("v7"), first: "x", last: "Y", omit: ["password"] }],
];
for (const [label, r] of invalid) {
  const out = await register(client(), r);
  check(7, `Invalid registration refused: ${label}`, out.res.status === 422 && !(await userRow(r.email)), `status ${out.res.status}, account created=${!!(await userRow(r.email))}`);
}

// ===== Ambiguous masterlist + birthdate conflict ========================================================
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'`);
const e8 = addr("twin");
await register(client(), { email: e8, first: `${tag}Twin`, last: "Duplicate", birthdate: "1990-01-01" });
const u8 = await userRow(e8), l8 = await logFor(u8.id);
check(5, "Two masterlist records with the same name are classified ambiguous", l8.masterlist_match_status === "ambiguous_match" && l8.matched_resident_id === null, `match=${l8.masterlist_match_status}`);
const a8 = await adminDecision("approve", l8.id, {});
check(5, "Ambiguous match is never auto-linked: staff must choose", a8.status === 422 && (await userRow(e8)).verification_status === "pending", `approve -> ${a8.status}`);
const a8b = await admin.call("/face/review/approve", { verification_log_id: l8.id, expected_status: "under_review", resident_id: twinA });
check(5, "Staff picks the right record explicitly and the account is approved", a8b.status === 200 && (await residentOf(u8.id))?.id === twinA, `approve ${a8b.status}, linked=${(await residentOf(u8.id))?.id} (expected ${twinA})`);

const e9 = addr("dob");
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours'`);
await register(client(), { email: e9, first: `${tag}Dob`, last: "Birthcheck", birthdate: "1970-07-07" });
const u9 = await userRow(e9), l9 = await logFor(u9.id);
check(5, "Name matches but birthdate differs: flagged for staff, not auto-linked", l9.masterlist_match_status === "conflicting_identity" && l9.matched_resident_id === null, `match=${l9.masterlist_match_status}`);
const a9 = await adminDecision("approve", l9.id, {});
check(5, "Approval of a birthdate conflict needs an explicit staff choice", a9.status === 422 && (await userRow(e9)).verification_status === "pending", `approve -> ${a9.status}`);
const a9b = await admin.call("/face/review/approve", { verification_log_id: l9.id, expected_status: "under_review", resident_id: m4 });
check(5, "Choosing the record with another birthdate is refused until staff confirm that they compared it", a9b.status === 422 && !(await residentOf(u9.id)), `approve -> ${a9b.status}`);
const a9c = await admin.call("/face/review/approve", { verification_log_id: l9.id, expected_status: "under_review", resident_id: m4, differences_confirmed: true });
const dob9 = (await pool.query(`SELECT birthdate::text AS d FROM residents WHERE id=$1`, [m4])).rows[0].d;
check(5, "…and approving it does not change the official birthdate", a9c.status === 200 && (await residentOf(u9.id))?.id === m4 && dob9 === "1985-05-05", `approve -> ${a9c.status}, birthdate ${dob9}`);

// ===== Admin-side view of results ==================================================================
const all = await admin.call("/face/queue?page_size=100");
check(10, "Queue shows decided cases with updated statuses", all.status === 200, `queue total=${all.data?.data?.total}`);
const resList = await admin.call("/residents?page_size=100");
const syn = (resList.data?.data?.residents ?? []).filter((r: any) => String(r.first_name).startsWith(tag));
check(10, "Admin resident list shows linked/verified residents from this run", resList.status === 200 && syn.length >= 3, `${syn.length} synthetic residents listed`);

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
process.exit(failed.length ? 1 : 0);
