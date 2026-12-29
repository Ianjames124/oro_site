// End-to-end scenarios for Option B (barangay-issued one-time verification codes), run in-process against the
// DISPOSABLE, marked Neon test branch ONLY. Nothing is emailed (NODE_ENV=test routes mail to an in-memory sink,
// MAIL_PROVIDER=none, .invalid addresses). Every row it creates is clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=200 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-verification-codes.ts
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
const codes = await import("../src/services/verificationCodeService.ts");
const { accountCapabilities } = await import("../src/services/authorizationService.ts");

const PNG = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const mail = new Map<string, string>();
setAuthTestMailSink(async (m: { to: string; text?: string }) => {
  mail.set(m.to, m.text!.match(/\b[0-9]{6}\b/)![0]);
  return { state: "accepted", providerResponse: "isolated_test_sink" };
});

let failures = 0, total = 0;
function check(n: number, scenario: string, pass: boolean, detail: string) {
  total++; if (!pass) failures++;
  console.log(`${pass ? "PASS" : "FAIL"}  [${n}] ${scenario} - ${detail}`);
}

const app = createApp();
const allResponses: string[] = [];          // every response body, scanned at the end for leaked codes
function client(peer = randomBytes(16).toString("hex")) {
  const jar = new Map<string, string>();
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
    const text = type.includes("json") ? await res.text() : "";
    if (text) allResponses.push(path + " " + text);
    const data = text ? JSON.parse(text) : { type };
    if (path === "/csrf-token" && res.ok) csrf = data.data.csrf_token;
    return { status: res.status, data: data as any, headers: res.headers };
  }
  return { call, boot: () => call("/csrf-token"), hasSession: () => jar.has("oroconnect_session") };
}

const password = "Synthetic-" + randomBytes(6).toString("hex") + "-Pw1!";
const stamp = Date.now().toString(36);
const tag = "SyntheticCode" + stamp;
const addr = (label: string) => `${label}-${stamp}@oroconnect-dev.example.invalid`;

async function makeUser(label: string, role: "admin" | "resident", status = "verified") {
  const email = addr(label);
  const row = await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
    VALUES ($1,$2,'09170000011',$3,$4,$5) RETURNING id`, [`Synthetic ${label}`, email, await hashPassword(password), role, status]);
  return { email, id: row.rows[0].id as number };
}
async function login(c: ReturnType<typeof client>, email: string, adminOtp = false) {
  await c.boot();
  const r = await c.call("/login", { email, password });
  if (adminOtp && r.data?.data?.challenge_id) return c.call("/admin/auth/verify-otp", { challenge_id: r.data.data.challenge_id, otp: mail.get(email) });
  return r;
}

const adminUser = await makeUser("code-admin", "admin");
const admin = client();
const al = await login(admin, adminUser.email, true);
check(0, "Synthetic admin signs in (password + OTP)", al.status === 200 && admin.hasSession(), `status ${al.status}`);
const otherAdminUser = await makeUser("code-admin2", "admin");
const admin2 = client();
await login(admin2, otherAdminUser.email, true);
const residentUser = await makeUser("code-plain-resident", "resident");
const plainResident = client();
await login(plainResident, residentUser.email);

async function masterRecord(first: string, last: string, dob: string | null, over: { status?: string; source?: string } = {}) {
  return (await pool.query(`INSERT INTO residents(first_name,middle_name,last_name,birthdate,gender,address,purok,masterlist_status,record_source,verification_status)
    VALUES ($1,NULL,$2,$3,'Female','SYNTHETIC masterlist record','Purok Test',$4,$5,'pending') RETURNING id`,
    [first, last, dob, over.status ?? "active", over.source ?? "admin_entry"])).rows[0].id as number;
}

// Registration split in two so concurrent submissions can be fired together.
type Reg = { email: string; first: string; last: string; birthdate?: string; code?: string; peer?: string };
async function prepare(r: Reg) {
  const c = client(r.peer);
  await c.boot();
  const issue = await c.call("/register/email-otp/request", { email: r.email });
  const b = issue.data?.data;
  const bind = { registration_challenge_id: String(b.registration_challenge_id), registration_attempt_id: b.registration_attempt_id };
  await c.call("/register/email-otp/verify", { email: r.email, otp: mail.get(r.email), ...bind });
  return { c, r, bind };
}
async function submit(p: Awaited<ReturnType<typeof prepare>>) {
  const { r, bind } = p;
  const f = new FormData();
  const fields: Record<string, string> = {
    name: `${r.first} ${r.last}`, first_name: r.first, middle_name: "", last_name: r.last, suffix: "",
    email: r.email, phone_number: "09171234567", password, id_type: "national_id", id_number: "SYN-0001",
    birthdate: r.birthdate ?? "", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address, Oro Site", purok: "Purok Test", ...bind,
  };
  if (r.code !== undefined) fields.verification_code = r.code;
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append("government_id", new File([PNG], "id.png", { type: "image/png" }));
  f.append("selfie", new File([PNG], "selfie.png", { type: "image/png" }));
  return p.c.call("/register", undefined, f);
}
const register = async (r: Reg) => submit(await prepare(r));
const userRow = async (email: string) => (await pool.query(`SELECT id, verification_status FROM users WHERE email=$1`, [email])).rows[0];
const logFor = async (userId: number) => (await pool.query(`SELECT * FROM face_verification_logs WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [userId])).rows[0];
const residentRow = async (id: number) => (await pool.query(`SELECT id, user_id, verification_status FROM residents WHERE id=$1`, [id])).rows[0];
const codeRows = async (residentId: number) => (await pool.query(`SELECT * FROM resident_verification_codes WHERE resident_id=$1 ORDER BY id`, [residentId])).rows;
const notApplied = async (userId: number) => (await pool.query(`SELECT metadata_json->>'reason' AS reason FROM admin_action_audit_logs WHERE action_type='verification_code_not_applied' AND actor_user_id=$1`, [userId])).rows.map(r => r.reason);
const issue = (c: ReturnType<typeof client>, residentId: number, extra: Record<string, unknown> = {}) =>
  c.call(`/admin/residents/${residentId}/verification-code`, { id_checked_in_person: true, ...extra });
const issuedCodes: string[] = [];
async function issueOk(residentId: number, extra: Record<string, unknown> = {}) {
  const r = await issue(admin, residentId, extra);
  if (r.status === 201) issuedCodes.push(r.data.data.code);
  return r;
}

// ===== 1. Administrator-only, attestation required ================================================
const rA = await masterRecord(`${tag}Ana`, "Matchone", "1991-02-03");
const deny1 = await issue(plainResident, rA);
check(1, "A resident cannot issue a code", deny1.status === 403, `status ${deny1.status}`);
const deny2 = await client().call(`/admin/residents/${rA}/verification-code`, { id_checked_in_person: true });
check(1, "An anonymous caller cannot issue a code", [401, 403].includes(deny2.status), `status ${deny2.status}`);
const noAtt = await admin.call(`/admin/residents/${rA}/verification-code`, {});
const falseAtt = await issue(admin, rA, { id_checked_in_person: false });
check(2, "Issuing requires the in-person ID confirmation", noAtt.status === 422 && falseAtt.status === 422 && (await codeRows(rA)).length === 0, `missing ${noAtt.status}, false ${falseAtt.status}, rows ${(await codeRows(rA)).length}`);

// ===== 3. Eligibility of the record =================================================================
const rInactive = await masterRecord(`${tag}Inactive`, "Gone", "1980-01-01", { status: "inactive" });
const rUnofficial = await masterRecord(`${tag}Unofficial`, "Registered", "1980-01-01", { source: "registration" });
const rLinked = await masterRecord(`${tag}Linked`, "Already", "1980-01-01");
await pool.query(`UPDATE residents SET user_id=$1 WHERE id=$2`, [residentUser.id, rLinked]);
const e3 = [await issue(admin, rInactive), await issue(admin, rUnofficial), await issue(admin, rLinked), await issue(admin, 999999999)];
check(3, "No code for an inactive, non-official or already-linked record, or an unknown one", e3.map(r => r.status).join() === "409,409,409,404", `statuses ${e3.map(r => r.status).join()}`);

// ===== 4. Issue: shown once, stored hashed ========================================================
const i1 = await issueOk(rA);
const code1 = i1.data?.data?.code as string;
const rows1 = await codeRows(rA);
const days = (new Date(i1.data.data.expires_at).getTime() - Date.now()) / 86_400_000;
check(4, "Issuing returns the code once, in the readable format, expiring in 14 days", i1.status === 201 && /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{2}$/.test(code1) && days > 13.9 && days <= 14.01 && i1.headers.get("cache-control")?.includes("no-store") === true,
  `status ${i1.status}, format ok=${/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{2}$/.test(code1 ?? "")}, days=${days.toFixed(2)}, cache=${i1.headers.get("cache-control")}`);
check(4, "Only a keyed hash is stored; the attestation and issuer are recorded", rows1.length === 1 && rows1[0].code_hash !== code1 && !rows1[0].code_hash.includes(code1.replace(/-/g, "")) && rows1[0].issued_by === adminUser.id && rows1[0].id_checked_in_person === true,
  `rows ${rows1.length}, hash ${String(rows1[0]?.code_hash).slice(0, 8)}..., issuer ok=${rows1[0]?.issued_by === adminUser.id}`);
const st = await admin.call(`/admin/residents/${rA}/verification-code`);
check(4, "Status endpoint reports 'active' and never the code", st.status === 200 && st.data.data.status.state === "active" && !JSON.stringify(st.data).includes(code1.replace(/-/g, "")) && !JSON.stringify(st.data).includes(code1), `state ${st.data?.data?.status?.state}`);
const dup = await issue(admin, rA);
check(4, "A second active code is refused unless it replaces the first", dup.status === 409 && (await codeRows(rA)).length === 1, `status ${dup.status}`);

// ===== 5. Valid code + matching record: approved atomically ======================================
const e5 = addr("approved");
const s5 = await register({ email: e5, first: `${tag}Ana`, last: "Matchone", birthdate: "1991-02-03", code: code1.toLowerCase().replace(/-/g, " ") });
const u5 = await userRow(e5), l5 = u5 ? await logFor(u5.id) : null, rr = await residentRow(rA), cr = (await codeRows(rA))[0];
check(5, "Registration with a valid code is approved immediately (typed in lower case, spaces for dashes)", s5.status === 201 && s5.data.data.auto_approved === true && u5?.verification_status === "verified",
  `status ${s5.status}, auto_approved=${s5.data?.data?.auto_approved}, account=${u5?.verification_status}`);
check(5, "The masterlist record is linked to the new account", rr.user_id === u5?.id && rr.verification_status === "verified", `resident.user_id=${rr.user_id}, account ${u5?.id}`);
check(5, "The code is consumed (used_at, used_by) and cannot be reused", cr.used_at && cr.used_by_user_id === u5.id, `used_at set=${!!cr.used_at}, used_by=${cr.used_by_user_id}`);
check(5, "The case is 'verified', reviewed by the issuing administrator", l5.verification_status === "verified" && l5.reviewed_by === adminUser.id && !!l5.reviewed_at && l5.matched_resident_id === rA && l5.masterlist_match_status === "verification_code_matched",
  `log=${l5.verification_status}, reviewed_by=${l5.reviewed_by}, match=${l5.masterlist_match_status}`);
const caps = await accountCapabilities({ id: u5.id, role: "resident", verification_status: "verified" });
check(5, "Full assurance: appointments, document requests and complaints are all available", caps.appointments && caps.document_requests && caps.complaints, JSON.stringify(caps));
const sess = client(); const lg = await login(sess, e5);
const svc = [await sess.call("/documents/my-requests"), await sess.call("/complaint/mine"), await sess.call("/appointment/officials")];
check(5, "The resident signs in with a full session and reaches the services", lg.status === 200 && svc.every(r => r.status === 200), `login ${lg.status}, services ${svc.map(r => r.status).join()}`);
const notes5 = (await pool.query(`SELECT title FROM user_notifications WHERE user_id=$1 ORDER BY id`, [u5.id])).rows.map(r => r.title);
const mailQ = (await pool.query(`SELECT template_type, recipient FROM scheduled_notifications WHERE user_id=$1`, [u5.id])).rows;
check(5, "Registration-received and approval notices exist; the approval email is queued", notes5.includes("Registration received") && notes5.includes("Identity verification approved") && mailQ.some(m => m.template_type === "verification_approved" && m.recipient === e5), `notices=${notes5.join("|")}, queued=${mailQ.map(m => m.template_type).join()}`);
const aud5 = (await pool.query(`SELECT action_type, metadata_json FROM admin_action_audit_logs WHERE action_type='verification_auto_approved_by_code' AND target_user_id=$1`, [u5.id])).rows;
check(5, "The automatic approval is audited with the code id and issuer, not the code", aud5.length === 1 && aud5[0].metadata_json.issued_by === adminUser.id && aud5[0].metadata_json.resident_id === rA, `audit rows ${aud5.length}`);
const stUsed = await admin.call(`/admin/residents/${rA}/verification-code`);
check(5, "Status now reads 'used' and no further code can be issued (record linked)", stUsed.data?.data?.status?.state === "used" && stUsed.data?.data?.can_issue === false, `state ${stUsed.data?.data?.status?.state}, can_issue ${stUsed.data?.data?.can_issue}`);

// ===== 6. Reused code ===========================================================================
const e6 = addr("reuse");
const s6 = await register({ email: e6, first: `${tag}Ana`, last: "Matchone", birthdate: "1991-02-03", code: code1 });
const u6 = await userRow(e6);
check(6, "A used code does not approve a second registration (it stays pending)", s6.status === 201 && s6.data.data.auto_approved === false && u6?.verification_status === "pending" && (await notApplied(u6.id)).includes("code_already_used"), `status ${s6.status}, account=${u6?.verification_status}, reasons=${(await notApplied(u6.id)).join()}`);
check(6, "…and the record stays linked to the first account only", (await residentRow(rA)).user_id === u5.id, `user_id=${(await residentRow(rA)).user_id}`);

// ===== 7. Wrong code / no code -> pending, never blocked ======================================
const rB = await masterRecord(`${tag}Bea`, "Wrongcode", "1992-03-04");
await issueOk(rB);
const e7 = addr("wrong"), e7b = addr("nocode");
const s7 = await register({ email: e7, first: `${tag}Bea`, last: "Wrongcode", birthdate: "1992-03-04", code: "ZZZZ-ZZZZ-ZZ" });
const s7b = await register({ email: e7b, first: `${tag}Bea`, last: "Wrongcode", birthdate: "1992-03-04" });
const u7 = await userRow(e7), u7b = await userRow(e7b);
check(7, "A wrong code does not block registration; the account waits for staff", s7.status === 201 && u7?.verification_status === "pending" && s7.data.data.auto_approved === false && (await notApplied(u7.id)).includes("unknown_code"), `status ${s7.status}, account=${u7?.verification_status}`);
check(7, "Registration without a code is unchanged (pending, manual approval)", s7b.status === 201 && u7b?.verification_status === "pending" && s7b.data.data.auto_approved === false, `status ${s7b.status}, account=${u7b?.verification_status}`);
check(7, "Neither response reveals why a code failed", !/unknown|invalid code|expired|revoked/i.test(JSON.stringify(s7.data)), JSON.stringify(s7.data.message));
check(7, "The wrong-code attempt did not consume the real code", (await codeRows(rB))[0].used_at === null, "code unused");
const l7 = await logFor(u7b.id);
const am = await adminDecisionApprove(l7.id, rB);
async function adminDecisionApprove(logId: number, residentId: number) {
  await admin.call("/face/review/begin", { verification_log_id: logId });
  return admin.call("/face/review/approve", { verification_log_id: logId, expected_status: "under_review", resident_id: residentId });
}
check(7, "Manual staff approval of a registration without a code still works", am.status === 200 && (await userRow(e7b)).verification_status === "verified" && (await residentRow(rB)).user_id === u7b.id, `approve ${am.status}`);
const afterManual = await register({ email: addr("late"), first: `${tag}Bea`, last: "Wrongcode", birthdate: "1992-03-04", code: issuedCodes[issuedCodes.length - 1] });
check(7, "…and the issued code is useless once its record is linked", afterManual.data.data.auto_approved === false, `auto_approved=${afterManual.data?.data?.auto_approved}`);

// ===== 8. Expired code ===========================================================================
const rC = await masterRecord(`${tag}Cara`, "Expired", "1993-04-05");
const expiredPlain = codes.generateCode();
await pool.query(`INSERT INTO resident_verification_codes(resident_id,code_hash,issued_by,id_checked_in_person,issued_at,expires_at) VALUES ($1,$2,$3,true, now()-interval '20 days', now()-interval '6 days')`, [rC, codes.hashCode(expiredPlain), adminUser.id]);
issuedCodes.push(expiredPlain);
const e8 = addr("expired");
const s8 = await register({ email: e8, first: `${tag}Cara`, last: "Expired", birthdate: "1993-04-05", code: expiredPlain });
const u8 = await userRow(e8);
check(8, "An expired code does not approve", s8.status === 201 && u8?.verification_status === "pending" && (await notApplied(u8.id)).includes("code_expired"), `account=${u8?.verification_status}, reasons=${(await notApplied(u8.id)).join()}`);
const stExp = await admin.call(`/admin/residents/${rC}/verification-code`);
check(8, "Status reads 'expired'", stExp.data?.data?.status?.state === "expired", `state ${stExp.data?.data?.status?.state}`);
const reissue = await issueOk(rC);
check(8, "An expired code is replaced by issuing a new one (no replace flag needed)", reissue.status === 201 && (await codeRows(rC)).filter(r => !r.revoked_at && !r.used_at).length === 1, `status ${reissue.status}`);

// ===== 9. Revoked and replaced ===============================================================
const rD = await masterRecord(`${tag}Dina`, "Revoked", "1994-05-06");
const iD = await issueOk(rD);
const rev = await admin.call(`/admin/residents/${rD}/verification-code/revoke`, { reason: "issued in error (synthetic)" });
const e9 = addr("revoked");
const s9 = await register({ email: e9, first: `${tag}Dina`, last: "Revoked", birthdate: "1994-05-06", code: iD.data.data.code });
const u9 = await userRow(e9);
check(9, "A revoked code does not approve", rev.status === 200 && s9.status === 201 && u9?.verification_status === "pending" && (await notApplied(u9.id)).includes("code_revoked"), `revoke ${rev.status}, account=${u9?.verification_status}`);
const revAgain = await admin.call(`/admin/residents/${rD}/verification-code/revoke`, {});
check(9, "Revoking when no code is active is refused", revAgain.status === 409, `status ${revAgain.status}`);
const rE = await masterRecord(`${tag}Eli`, "Replaced", "1995-06-07");
const first = await issueOk(rE);
const second = await issueOk(rE, { replace: true });
const rowsE = await codeRows(rE);
check(9, "Replacing revokes the old code and issues a new one", second.status === 201 && rowsE.length === 2 && rowsE[0].revoked_at && !rowsE[1].revoked_at && first.data.data.code !== second.data.data.code, `rows ${rowsE.length}, old revoked=${!!rowsE[0]?.revoked_at}`);
const sOld = await register({ email: addr("oldcode"), first: `${tag}Eli`, last: "Replaced", birthdate: "1995-06-07", code: first.data.data.code });
check(9, "The replaced code no longer works", sOld.data.data.auto_approved === false, `auto_approved=${sOld.data?.data?.auto_approved}`);
const sNew = await register({ email: addr("newcode"), first: `${tag}Eli`, last: "Replaced", birthdate: "1995-06-07", code: second.data.data.code });
check(9, "The replacement code works", sNew.data.data.auto_approved === true, `auto_approved=${sNew.data?.data?.auto_approved}`);
const revoked = await pool.query(`UPDATE resident_verification_codes SET code_hash='x' WHERE resident_id=$1`, [rE]).then(() => "changed", (e) => String(e.message));
const del = await pool.query(`DELETE FROM resident_verification_codes WHERE resident_id=$1`, [rE]).then(() => "deleted", (e) => String(e.message));
check(9, "Issued codes are immutable and undeletable in the database", /VERIFICATION_CODE_IMMUTABLE/.test(revoked) && /VERIFICATION_CODE_IMMUTABLE/.test(del), `${revoked} | ${del}`);

// ===== 10. Code for A, details of B ===============================================================
const rF = await masterRecord(`${tag}Fe`, "Alpha", "1996-07-08");
const rG = await masterRecord(`${tag}Gil`, "Beta", "1997-08-09");
const iF = await issueOk(rF);
const e10 = addr("mismatch");
const s10 = await register({ email: e10, first: `${tag}Gil`, last: "Beta", birthdate: "1997-08-09", code: iF.data.data.code });
const u10 = await userRow(e10);
check(10, "A code for resident A does not approve a registrant with resident B's name", s10.data.data.auto_approved === false && u10.verification_status === "pending" && (await notApplied(u10.id)).includes("name_does_not_match_code_record"), `account=${u10.verification_status}, reasons=${(await notApplied(u10.id)).join()}`);
check(10, "…and neither record is linked, and A's code is still unused", (await residentRow(rF)).user_id === null && (await residentRow(rG)).user_id === null && (await codeRows(rF))[0].used_at === null, "records unlinked, code unused");

// ===== 11. Birthdate rules ====================================================================
const rH = await masterRecord(`${tag}Hana`, "Birthcheck", "1985-05-05");
const iH = await issueOk(rH);
const e11 = addr("dobwrong"), e11b = addr("dobmissing");
const s11 = await register({ email: e11, first: `${tag}Hana`, last: "Birthcheck", birthdate: "1985-05-06", code: iH.data.data.code });
const s11b = await register({ email: e11b, first: `${tag}Hana`, last: "Birthcheck", code: iH.data.data.code });
check(11, "A conflicting birthdate is not approved", s11.data.data.auto_approved === false && (await notApplied((await userRow(e11)).id)).includes("birthdate_does_not_match_record"), `reasons=${(await notApplied((await userRow(e11)).id)).join()}`);
check(11, "A record with a birthdate is not approved by a registration that omits one", s11b.data.data.auto_approved === false && (await codeRows(rH))[0].used_at === null, `auto_approved=${s11b.data?.data?.auto_approved}`);
const sOk = await register({ email: addr("dobright"), first: `${tag}Hana`, last: "Birthcheck", birthdate: "1985-05-05", code: iH.data.data.code });
check(11, "…while the right birthdate is approved", sOk.data.data.auto_approved === true, `auto_approved=${sOk.data?.data?.auto_approved}`);

// ===== 12. Record without a birthdate ======================================================
const rI = await masterRecord(`${tag}Ines`, "Nodob", null);
const noAck = await issue(admin, rI);
const stI = await admin.call(`/admin/residents/${rI}/verification-code`);
check(12, "A record without a birthdate needs the warning acknowledged", noAck.status === 422 && stI.data.data.birthdate_missing === true && (await codeRows(rI)).length === 0, `status ${noAck.status}, birthdate_missing=${stI.data?.data?.birthdate_missing}`);
const iI = await issueOk(rI, { birthdate_warning_acknowledged: true });
const audI = (await pool.query(`SELECT metadata_json FROM admin_action_audit_logs WHERE action_type='verification_code_issued' AND metadata_json->>'resident_id'=$1`, [String(rI)])).rows[0]?.metadata_json;
check(12, "…and with the acknowledgment a code is issued; the audit records it", iI.status === 201 && audI?.birthdate_missing === true && audI?.birthdate_warning_acknowledged === true && audI?.id_checked_in_person === true, `status ${iI.status}, audit=${JSON.stringify(audI)}`);
const s12 = await register({ email: addr("nodob"), first: `${tag}Ines`, last: "Nodob", birthdate: "2001-01-01", code: iI.data.data.code });
check(12, "Such a record is eligible: the code and name approve the registration", s12.data.data.auto_approved === true && (await residentRow(rI)).user_id !== null, `auto_approved=${s12.data?.data?.auto_approved}`);

// ===== 13. Record linked after issue / issuer no longer an administrator ============================
const rJ = await masterRecord(`${tag}Joy`, "Linkedlater", "1998-09-10");
const iJ = await issueOk(rJ);
await pool.query(`UPDATE residents SET user_id=$1 WHERE id=$2`, [otherAdminUser.id, rJ]);
const s13 = await register({ email: addr("linkedlater"), first: `${tag}Joy`, last: "Linkedlater", birthdate: "1998-09-10", code: iJ.data.data.code });
check(13, "A record that became linked after issue is not claimed again", s13.data.data.auto_approved === false && (await codeRows(rJ))[0].used_at === null, `auto_approved=${s13.data?.data?.auto_approved}`);
const rK = await masterRecord(`${tag}Kai`, "Suspendedissuer", "1999-10-11");
const iK = await (async () => { const r = await issue(admin2, rK); issuedCodes.push(r.data.data.code); return r; })();
await pool.query(`UPDATE users SET verification_status='suspended' WHERE id=$1`, [otherAdminUser.id]);
const s13b = await register({ email: addr("suspendedissuer"), first: `${tag}Kai`, last: "Suspendedissuer", birthdate: "1999-10-11", code: iK.data.data.code });
check(13, "A code whose issuer is no longer an active administrator does not approve", s13b.data.data.auto_approved === false, `auto_approved=${s13b.data?.data?.auto_approved}`);

// ===== 14. Two registrations race for one code ================================================
const rL = await masterRecord(`${tag}Lia`, "Racer", "2000-11-12");
const iL = await issueOk(rL);
const pa = await prepare({ email: addr("race-a"), first: `${tag}Lia`, last: "Racer", birthdate: "2000-11-12", code: iL.data.data.code });
const pb = await prepare({ email: addr("race-b"), first: `${tag}Lia`, last: "Racer", birthdate: "2000-11-12", code: iL.data.data.code });
const [ra, rb] = await Promise.all([submit(pa), submit(pb)]);
const wins = [ra, rb].filter(r => r.status === 201 && r.data?.data?.auto_approved === true).length;
const linkedTo = (await residentRow(rL)).user_id;
const approvedUsers = (await pool.query(`SELECT count(*)::int n FROM users WHERE email = ANY($1) AND verification_status='verified'`, [[pa.r.email, pb.r.email]])).rows[0].n;
check(14, "Two concurrent registrations with one code: exactly one is approved", wins === 1 && approvedUsers === 1 && linkedTo !== null && [ra.status, rb.status].every(s => s === 201), `statuses ${ra.status}/${rb.status}, approved=${wins}, verified accounts=${approvedUsers}`);
const usedRows = (await codeRows(rL)).filter(r => r.used_at).length;
check(14, "…the code is consumed once and the record linked to exactly one account", usedRows === 1, `used rows ${usedRows}`);

// ===== 15. Guessing protection =============================================================
const rM = await masterRecord(`${tag}Mia`, "Guessed", "2002-01-02");
const iM = await issueOk(rM);
const peer = randomBytes(16).toString("hex");
const guess = (email: string) => register({ email, first: `${tag}Mia`, last: "Guessed", birthdate: "2002-01-02", code: codes.formatCode(codes.generateCode()), peer });
const box = (n: number) => addr("guess").replace("@", `+${n}@`); // one mailbox, written in different ways
const attempts: Awaited<ReturnType<typeof register>>[] = [];
for (let n = 0; n < 5; n++) attempts.push(await guess(box(n)));
check(15, "Five wrong guesses are all answered like any wrong code (201, pending)", attempts.every(r => r.status === 201 && r.data.data.auto_approved === false && r.data.data.code_accepted === false), `statuses ${attempts.map(r => r.status).join()}`);
const sixth = await guess(box(5));
check(15, "The sixth from one mailbox is refused with an explanation and stores nothing", sixth.status === 429 && /with this email address/.test(sixth.data?.message ?? "") && !(await userRow(box(5))), `status ${sixth.status}`);
const neighbour = await register({ email: addr("neighbour"), first: `${tag}Mia`, last: "Guessed", birthdate: "2002-01-02", code: iM.data.data.code, peer });
check(15, "A resident with a valid code on the same connection is still approved automatically", neighbour.status === 201 && neighbour.data.data.auto_approved === true, `status ${neighbour.status}, auto_approved=${neighbour.data?.data?.auto_approved}`);
await pool.query(`UPDATE rate_limit_events SET created_at = created_at - interval '2 hours' WHERE scope LIKE 'register:%' AND scope <> 'register:code'`); // only the general limits, not the wrong codes counted below
const more: number[] = [];
for (let n = 0; n < 10; n++) more.push((await guess(addr("other" + n))).status);
const blocked = await guess(addr("other-last"));
check(15, "Fifteen wrong codes from one connection, whatever the mailbox, stop further codes from it", more.every(s => s === 201) && blocked.status === 429 && /from this internet connection/.test(blocked.data?.message ?? "") && !(await userRow(addr("other-last"))), `statuses ${more.join()} then ${blocked.status}`);
const without = await register({ email: addr("without"), first: `${tag}Mia`, last: "Guessed", birthdate: "2002-01-02", peer });
check(15, "…while registering without a code still works from there", without.status === 201 && without.data.data.auto_approved === false, `status ${without.status}`);
const malformed = await register({ email: addr("malformed"), first: `${tag}Zed`, last: "Nobody", code: "not a code at all" });
check(15, "A malformed code never errors; the registration is simply pending", malformed.status === 201 && malformed.data.data.auto_approved === false, `status ${malformed.status}`);

// ===== 17. Residents with the same name =====================================================
const rN1 = await masterRecord(`${tag}Noel`, "Namesake", "1970-01-01"), rN2 = await masterRecord(`${tag}Noel`, "Namesake", "1995-01-01");
const iN1 = await issueOk(rN1), iN2 = await issueOk(rN2);
const crossed = await register({ email: addr("crossed"), first: `${tag}Noel`, last: "Namesake", birthdate: "1995-01-01", code: iN1.data.data.code });
check(17, "The code of one namesake never approves the other", crossed.data.data.auto_approved === false && (await residentRow(rN1)).user_id === null && (await residentRow(rN2)).user_id === null, `auto_approved=${crossed.data?.data?.auto_approved}`);
const younger = await register({ email: addr("younger"), first: `${tag}NOEL`, last: "NAMESAKE", birthdate: "1995-01-01", code: iN2.data.data.code });
check(17, "A code with the birthdate that points to one of them approves exactly that one", younger.data.data.auto_approved === true && (await residentRow(rN2)).user_id !== null && (await residentRow(rN1)).user_id === null, `auto_approved=${younger.data?.data?.auto_approved}`);
for (const [label, other] of [["missing", null], ["identical", "1980-02-02"]] as const) {
  const mine = await masterRecord(`${tag}Omar${label}`, "Namesake", "1980-02-02");
  await masterRecord(`${tag}Omar${label}`, "Namesake", other);
  const code = await issueOk(mine);
  const s = await register({ email: addr("omar-" + label), first: `${tag}Omar${label}`, last: "Namesake", birthdate: "1980-02-02", code: code.data.data.code });
  const u = await userRow(addr("omar-" + label));
  check(17, `A namesake with ${label === "missing" ? "no recorded" : "the same"} birthdate sends the registration to staff`, s.status === 201 && s.data.data.auto_approved === false && (await residentRow(mine)).user_id === null && (await notApplied(u.id)).includes("several_records_have_this_name"), `auto_approved=${s.data?.data?.auto_approved}, reasons=${(await notApplied(u.id)).join()}`);
}

// ===== 16. The plain codes never persist or leak =====================================================
const norm = (c: string) => c.replace(/-/g, "");
const tables = ["admin_action_audit_logs", "user_notifications", "scheduled_notifications", "face_verification_logs", "verification_review_logs", "verification_timelines", "resident_verification_codes", "registration_submissions", "users", "residents"];
let leaked = 0;
for (const t of tables) {
  const dump = (await pool.query(`SELECT string_agg(x::text, ' ') AS s FROM ${t} x`)).rows[0].s ?? "";
  for (const c of issuedCodes) if (dump.includes(c) || dump.includes(norm(c))) leaked++;
}
const everything = allResponses.filter(r => !/\/verification-code (?!.*revoke)/.test(r) || !r.includes('"code"'));
const respLeaks = issuedCodes.filter(c => allResponses.some(r => !r.startsWith(`/admin/residents/`) && (r.includes(c) || r.includes(norm(c)))));
check(16, `No issued code appears in any database table (${issuedCodes.length} codes, ${tables.length} tables)`, leaked === 0, `leaks ${leaked}`);
check(16, "No issued code appears in any response other than its one issuing response", respLeaks.length === 0 && everything.length > 0, `leaking responses ${respLeaks.length}`);
const issueResponses = allResponses.filter(r => r.startsWith("/admin/residents/") && /"code":"[A-Z2-9]{4}-/.test(r));
check(16, "Only issuing responses carry a code", issueResponses.every(r => /^\/admin\/residents\/\d+\/verification-code /.test(r)), `${issueResponses.length} issuing responses`);

console.log(`\n${total - failures}/${total} checks passed`);
await pool.end();
process.exit(failures === 0 ? 0 : 1);
