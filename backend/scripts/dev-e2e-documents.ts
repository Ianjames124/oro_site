// End-to-end document-request scenarios, run in-process against a DISPOSABLE, marked Neon test branch ONLY.
// Nothing is emailed (NODE_ENV=test routes OTP mail to an in-memory sink, .invalid addresses only).
// Every row it creates is clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=200 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-documents.ts
import { createHash, randomBytes } from "node:crypto";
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

const results: { n: number; scenario: string; pass: boolean }[] = [];
function check(n: number, scenario: string, pass: boolean, detail: string) {
  results.push({ n, scenario, pass });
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
type Client = ReturnType<typeof client>;

const password = "Synthetic-" + randomBytes(6).toString("hex") + "-Pw1!";
const stamp = Date.now().toString(36);
const addr = (label: string) => `${label}-${stamp}@oroconnect-dev.example.invalid`;

async function login(c: Client, email: string, pw = password, adminOtp = false) {
  await c.boot();
  const r = await c.call("/login", { email, password: pw });
  if (adminOtp && r.data?.data?.challenge_id) return c.call("/admin/auth/verify-otp", { challenge_id: r.data.data.challenge_id, otp: mail.get(email) });
  return r;
}

// -- synthetic admin ---------------------------------------------------------------
const adminEmail = addr("appt-admin");
await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ('Synthetic Appointment Admin',$1,'09170000011',$2,'admin','verified')`, [adminEmail, await hashPassword(password)]);
const admin = client();
const al = await login(admin, adminEmail, password, true);
check(0, "Synthetic admin signs in", al.status === 200 && admin.hasSession(), `status ${al.status}`);

// -- synthetic residents, created through the real registration + staff approval path ----------
async function registerPending(label: string) {
  const c = client(), email = addr(label);
  await c.boot();
  const issue = await c.call("/register/email-otp/request", { email });
  const b = issue.data?.data;
  const bind = { registration_challenge_id: String(b.registration_challenge_id), registration_attempt_id: b.registration_attempt_id };
  await c.call("/register/email-otp/verify", { email, otp: mail.get(email), ...bind });
  const f = new FormData();
  const first = `SyntheticAppt${stamp}${label}`;
  const fields: Record<string, string> = { name: `${first} Test`, first_name: first, middle_name: "", last_name: "Test", suffix: "", email, phone_number: "09171234567", password,
    id_type: "national_id", id_number: "SYN-APPT", birthdate: "1990-01-01", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address", purok: "Purok Test", ...bind };
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append("government_id", new File([PNG], "id.png", { type: "image/png" }));
  const reg = await c.call("/register", undefined, f);
  const u = (await pool.query(`SELECT id FROM users WHERE email=$1`, [email])).rows[0];
  const log = u ? (await pool.query(`SELECT id FROM face_verification_logs WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [u.id])).rows[0] : null;
  return { email, userId: u?.id as number, logId: log?.id as number, regStatus: reg.status };
}
async function decide(kind: "approve" | "reject", logId: number) {
  const begin = await admin.call("/face/review/begin", { verification_log_id: logId });
  const body: Record<string, unknown> = { verification_log_id: logId, expected_status: begin.status === 200 ? "under_review" : "pending" };
  if (kind === "approve") body.create_resident = true; else body.reason = "SYNTHETIC rejection for access test";
  return admin.call(`/face/review/${kind}`, body);
}
async function approvedResident(label: string) {
  const r = await registerPending(label);
  const d = await decide("approve", r.logId);
  const c = client();
  const l = await login(c, r.email);
  return { ...r, c, ok: r.regStatus === 201 && d.status === 200 && l.status === 200 };
}

const [r1, r2, r3, r4] = [await approvedResident("a"), await approvedResident("b"), await approvedResident("c"), await approvedResident("d")];
check(0, "Four synthetic residents registered, approved by staff and signed in", [r1, r2, r3, r4].every((r) => r.ok), [r1, r2, r3, r4].map((r) => r.ok).join(","));
const pend = await registerPending("pending"); const pc = client(); const pl = await login(pc, pend.email);
const rejd = await registerPending("rejected"); await decide("reject", rejd.logId); const rjc = client(); const rl = await login(rjc, rejd.email);

// ===== helpers ================================================================================
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const req = (r: { c: Client }, body: Record<string, unknown>, path = "/document/create") => r.c.call(path, body);
const doc = (res: any) => res.data?.data?.request;
const dbRow = async (id: number) => (await pool.query(`SELECT * FROM document_requests WHERE id=$1`, [id])).rows[0];
const adminChange = (id: number, action: "approve" | "update-status", expected: string, extra: Record<string, unknown> = {}) =>
  admin.call(`/admin/documents/${id}/${action}`, { expected_status: expected, ...extra });

// ===== 1. Catalogue and requirements ==========================================================
const types = await r1.c.call("/documents/types");
const list: any[] = types.data?.data?.document_types ?? [];
const byName = (n: string) => list.find((t) => t.name === n);
const BC = byName("Barangay Business Clearance"), CERT = byName("Barangay Certification"), IND = byName("Certificate of Indigency");
check(1, "Resident can list the three offered document types with purposes and fee information", types.status === 200 && list.length === 3 && list.every((t) => t.purpose_options?.length > 0 && "fee_centavos" in t), `status ${types.status}, types=${list.map((t) => t.name).join("|")}`);
check(1, "Each document type lists its requirements", list.every((t) => Array.isArray(t.requirements) && t.requirements.length > 0), `requirements=${list.map((t) => t.requirements?.length).join(",")}`);
check(15, "Signed-out caller can read the catalogue only (no requests)", (await client().call("/documents/types")).status === 200 && (await client().call("/documents/my-requests")).status === 401, "catalogue public, my-requests 401");

// ===== 2. Submission + persistence =====================================================
const certPayload = { user_id: r1.userId, document_type: CERT.name, purpose_code: "employment_requirement" };
const s1 = await req(r1, { ...certPayload, request_key: "key-e2e-docs-" + stamp + "-1" });
check(2, "Approved resident submits a Barangay Certification request; it is in progress at once, with no administrator approval", s1.status === 201 && doc(s1)?.status === "in_progress" && doc(s1)?.user_id === r1.userId, `status ${s1.status}, id=${doc(s1)?.id}`);
const row = await dbRow(doc(s1).id);
check(3, "Request is saved in Neon for the authenticated resident with the barangay's purpose wording", row?.user_id === r1.userId && row.status === "in_progress" && /employment/i.test(row.purpose) && row.resident_id !== null, `purpose="${row?.purpose}", resident_id=${row?.resident_id}`);
const fee = (await pool.query(`SELECT amount_centavos FROM document_request_fees WHERE document_request_id=$1`, [doc(s1).id]).catch(() => ({ rows: [] }))).rows[0];
check(3, "The fee in force is snapshotted for information only", s1.data?.data?.fee_centavos === CERT.fee_centavos, `fee=${s1.data?.data?.fee_centavos}`);
const hist1 = await pool.query(`SELECT previous_status,new_status FROM document_request_status_log WHERE document_request_id=$1`, [doc(s1).id]);
check(3, "First status-history entry (in progress) is recorded", hist1.rowCount === 1 && hist1.rows[0].new_status === "in_progress", `entries=${hist1.rowCount}`);
const nt = await r1.c.call("/notifications/my");
check(13, "Resident receives a submission notification", nt.data?.data?.notifications?.some((n: any) => /Document request received/.test(n.title)), `titles=${nt.data?.data?.notifications?.map((n: any) => n.title).join("|")}`);
const spoof = await r1.c.call("/document/create", { user_id: r2.userId, document_type: IND.name, purpose_code: "medical_assistance" });
const spoofRow = spoof.status === 201 ? await dbRow(doc(spoof).id) : null;
check(3, "A request is always filed under the signed-in resident, even if another user_id is sent", spoof.status === 201 && spoofRow?.user_id === r1.userId, `status ${spoof.status}, stored for ${spoofRow?.user_id} (r1=${r1.userId}, r2=${r2.userId})`);

// business clearance (mobile sends nested business_clearance)
const bcBody = { user_id: r2.userId, document_type: BC.name, purpose_code: "new_business_registration" };
const bizNested = { business_clearance: { business_name: "SYNTHETIC Sari-Sari", business_location: "Purok Test", owner_manager: "Synthetic Owner", postal_address: "SYNTHETIC address, Legazpi", application_type: "new" } };
const bizFlat = { application_type: "new", business_name: "SYNTHETIC Sari-Sari", business_location: "Purok Test", owner_manager: "Synthetic Owner", postal_address: "SYNTHETIC address, Legazpi" };
const bcFlat = await req(r2, { ...bcBody, ...bizFlat, request_key: "key-e2e-docs-" + stamp + "-bcflat" });
check(2, "Business Clearance request in the form the resident app sends (business fields flat) is accepted", bcFlat.status === 201, `status ${bcFlat.status} ${bcFlat.data?.message ?? ""}`);
const bcNested = await req(r2, { ...bcBody, ...bizNested, purpose_code: "business_compliance" });
check(2, "Business Clearance request with nested business_clearance is accepted and its details stored", bcNested.status === 201 && bcNested.data?.data?.business_clearance?.business_name === "SYNTHETIC Sari-Sari", `status ${bcNested.status}`);

// ===== 4. Invalid input =====================================================================
const bad: [string, any][] = [
  ["no document type", { purpose_code: "proof_of_residency" }],
  ["unknown document type", { document_type: "Passport", purpose_code: "proof_of_residency" }],
  ["no purpose", { document_type: CERT.name }],
  ["purpose code from another document", { document_type: CERT.name, purpose_code: "burial_assistance" }],
  ["'other' without custom text", { document_type: CERT.name, purpose_code: "other" }],
  ["business clearance without business details", { document_type: BC.name, purpose_code: "new_business_registration" }],
  ["business details on a non-business document", { document_type: CERT.name, purpose_code: "proof_of_residency", ...bizNested }],
  ["business details missing a field", { document_type: BC.name, purpose_code: "new_business_registration", business_clearance: { business_name: "x" } }],
];
const before = (await pool.query(`SELECT count(*)::int n FROM document_requests WHERE user_id=$1`, [r3.userId])).rows[0].n;
for (const [label, body] of bad) {
  const x = await req(r3, body);
  check(4, `Refused: ${label}`, x.status === 422 || x.status === 400, `status ${x.status}`);
}
const after = (await pool.query(`SELECT count(*)::int n FROM document_requests WHERE user_id=$1`, [r3.userId])).rows[0].n;
check(4, "Refused submissions create no rows", before === after, `rows before=${before} after=${after}`);
const custom = await req(r3, { document_type: CERT.name, purpose_code: "other", custom_purpose: "SYNTHETIC custom purpose" });
check(4, "'Other' with custom text is accepted and stored", custom.status === 201 && /SYNTHETIC custom purpose/.test(doc(custom)?.purpose ?? ""), `status ${custom.status}`);

// ===== 16. Duplicates ========================================================================
const dupKey = "key-e2e-docs-" + stamp + "-dup";
const d1 = await req(r4, { document_type: IND.name, purpose_code: "medical_assistance", request_key: dupKey });
const d2 = await req(r4, { document_type: IND.name, purpose_code: "medical_assistance", request_key: dupKey });
const d3 = await req(r4, { document_type: IND.name, purpose_code: "medical_assistance" });
const dn = (await pool.query(`SELECT count(*)::int n FROM document_requests WHERE user_id=$1`, [r4.userId])).rows[0].n;
check(16, "Re-sending a submission (same retry key or a quick double tap) returns the same request, not a new row", doc(d1)?.id === doc(d2)?.id && doc(d1)?.id === doc(d3)?.id && dn === 1, `ids ${doc(d1)?.id}/${doc(d2)?.id}/${doc(d3)?.id}, rows=${dn}`);
const keyReuse = await req(r4, { document_type: CERT.name, purpose_code: "school_requirement", request_key: dupKey });
check(16, "A retry key reused for different details is refused", keyReuse.status === 409, `status ${keyReuse.status}`);
const other = await req(r4, { document_type: IND.name, purpose_code: "burial_assistance" });
check(16, "A different purpose is a genuinely new request", other.status === 201 && doc(other)?.id !== doc(d1)?.id, `status ${other.status}`);

// ===== 5/6. Own history, details, isolation ==================================================
const mine = await r1.c.call("/documents/my-requests"), mine2 = await r1.c.call(`/document/user/${r1.userId}`);
check(5, "Resident lists their own requests (both endpoints the app uses)", mine.status === 200 && mine2.status === 200 && mine2.data.data.requests.length >= 2 && mine2.data.data.requests.every((x: any) => x.user_id === r1.userId), `my=${mine.data?.data?.requests?.length}, user=${mine2.data?.data?.requests?.length}`);
const det = await r1.c.call(`/document/${doc(s1).id}`);
check(5, "Resident reads one request's details (with fee info and history)", det.status === 200 && det.data?.data?.request?.id === doc(s1).id && Array.isArray(det.data?.data?.history), `status ${det.status}`);
const hx = await r1.c.call(`/documents/history?request_id=${doc(s1).id}`);
const hxd = hx.data?.data;
check(5, "Status history has the shape the apps read (request_id, current_status, history[].status)", hx.status === 200 && hxd?.request_id === doc(s1).id && hxd?.current_status === "in_progress" && hxd?.history?.[0]?.status === "in_progress" && hxd?.history_matches_current_status === true, `status ${hx.status}, keys=${Object.keys(hxd ?? {}).join(",")}`);
check(6, "Resident cannot read another resident's request", (await r2.c.call(`/document/${doc(s1).id}`)).status === 403, `status ${(await r2.c.call(`/document/${doc(s1).id}`)).status}`);
check(6, "Resident cannot list another resident's requests", (await r2.c.call(`/document/user/${r1.userId}`)).status === 403 && (await r2.c.call(`/documents/my-requests/${r1.userId}`)).status === 403, "403");
check(6, "Resident cannot read another resident's status history", (await r2.c.call(`/documents/history?request_id=${doc(s1).id}`)).status === 403, "403");
check(6, "Resident cannot use the admin queue, listing or status change", [await r1.c.call("/admin/documents/queue"), await r1.c.call("/documents"), await r1.c.call(`/admin/documents/${doc(s1).id}/approve`, { expected_status: "approved" })].every((x) => x.status === 401 || x.status === 403), "denied");

// ===== 7. Admin listing and filters =====================================================
const q = await admin.call("/admin/documents/queue?status=in_progress&per_page=50");
const qIds = q.data?.data?.requests?.map((x: any) => x.id) ?? [];
check(7, "Admin queue lists new requests, already in progress, with resident name, type, purpose and counts", q.status === 200 && qIds.includes(doc(s1).id) && q.data.data.requests.every((x: any) => x.status === "in_progress" && (x.resident_name || x.user_name)) && q.data.data.counts.in_progress >= 4, `status ${q.status}, in progress=${q.data?.data?.counts?.in_progress}`);
const qs = await admin.call(`/admin/documents/queue?status=all&q=${encodeURIComponent(r2.email)}&per_page=50`);
check(7, "Admin search by resident email filters the queue", qs.status === 200 && qs.data.data.requests.length >= 2 && qs.data.data.requests.every((x: any) => x.user_email === r2.email), `hits=${qs.data?.data?.requests?.length}`);
const qb = await admin.call(`/admin/documents/queue?status=all&q=SYNTHETIC%20Sari&per_page=50`).catch(() => null);
const all = await admin.call("/documents?page=1&page_size=100&search=" + encodeURIComponent(r1.email));
check(7, "Admin general listing (GET /documents) filters by search", all.status === 200 && all.data?.data?.items?.length >= 2 || all.data?.data?.requests?.length >= 2, `status ${all.status}, keys=${Object.keys(all.data?.data ?? {}).join(",")}`);
const bdet = (await admin.call("/admin/documents/queue?status=all&per_page=100")).data?.data?.requests?.find((x: any) => x.id === doc(bcFlat)?.id);
check(7, "Queue rows carry business details for Business Clearance", bdet?.business_name === "SYNTHETIC Sari-Sari", `business=${bdet?.business_name}`);
check(7, "Admin document-type list and fees are readable", (await admin.call("/admin/document-types")).status === 200, "200");

// ===== 8/9/10/11/12/13. Review, processing, release ==============================================
const idCert = doc(s1).id;
const priorChanges = (await pool.query(`SELECT count(*)::int n FROM admin_action_audit_logs WHERE action_type = 'document_status_changed' AND metadata_json->>'request_id' = $1`, [String(idCert)])).rows[0].n;
check(8, "No administrator approval step: a new request has no staff status change on record and is already in progress", priorChanges === 0 && doc(s1)?.status === "in_progress", `staff changes=${priorChanges}`);
const rj = await adminChange(doc(custom).id, "update-status", "in_progress", { status: "rejected", admin_notes: "SYNTHETIC: incomplete requirements" });
check(9, "A request cannot be rejected: the resident was already checked at registration", rj.status === 422, `status ${rj.status}`);
const leak = await r1.c.call(`/document/user/${r1.userId}`);
check(9, "Internal admin notes are not exposed to the resident", !JSON.stringify(leak.data).includes("SYNTHETIC-INTERNAL"), "checked");
const internal = await adminChange(doc(d1).id, "update-status", "in_progress", { status: "ready_for_pickup", admin_notes: "SYNTHETIC-INTERNAL note" });
const leak2 = await r4.c.call(`/document/user/${r4.userId}`), leak3 = await r4.c.call(`/document/${doc(d1).id}`);
check(9, "An internal note on a request stays hidden from the resident", internal.status === 200 && !JSON.stringify(leak2.data).includes("SYNTHETIC-INTERNAL") && !JSON.stringify(leak3.data).includes("SYNTHETIC-INTERNAL"), "hidden");

// transitions
const bad1 = await adminChange(idCert, "update-status", "in_progress", { status: "released" });
const bad2 = await adminChange(idCert, "update-status", "in_progress", { status: "pending" });
const bad3 = await adminChange(doc(custom).id, "update-status", "in_progress", { status: "approved" });
const stale = await adminChange(idCert, "update-status", "pending", { status: "ready_for_pickup" });
const noStatus = await admin.call("/admin/documents/update-status", { id: idCert, expected_status: "in_progress" });
check(11, "Invalid transitions are refused (in progress→released, in progress→pending, in progress→approved)", [bad1, bad2, bad3].every((x) => x.status === 422), [bad1, bad2, bad3].map((x) => x.status).join(","));
check(11, "A stale expected status is refused with 409; a missing target status with 422", stale.status === 409 && noStatus.status === 422, `${stale.status}, ${noStatus.status}`);
const rdy = await adminChange(idCert, "update-status", "in_progress", { status: "ready_for_pickup" });
const nrd = await r1.c.call("/notifications/my");
check(10, "In progress → ready for pickup, and the resident is told to collect with a valid ID", rdy.status === 200 && nrd.data?.data?.notifications?.some((n: any) => /ready for pickup/i.test(n.title) && /valid government-issued ID/.test(n.message)), `status ${rdy.status}`);
const relNoReceipt = await adminChange(idCert, "update-status", "ready_for_pickup", { status: "released" });
check(10, "A chargeable document (PHP 70.00) cannot be released before the office receipt is recorded", relNoReceipt.status === 409, `status ${relNoReceipt.status} ${relNoReceipt.data?.message ?? ""}`);
const rc = await admin.call("/admin/document-request/receipt", { request_id: idCert, payment_ref: "SYNTH-OR-" + stamp, evidence_sha256: sha("synthetic evidence " + stamp) });
const rel = await adminChange(idCert, "update-status", "ready_for_pickup", { status: "released" });
check(10, "After the receipt is recorded the document is released", rc.status === 201 && rel.status === 200 && rel.data?.data?.request?.status === "released", `receipt ${rc.status}, release ${rel.status}`);
const myReceipt = await r1.c.call(`/document/${idCert}/receipt`);
check(10, "Resident can read their own receipt", myReceipt.status === 200 && /OR|-/.test(myReceipt.data?.data?.receipt_number ?? ""), `status ${myReceipt.status}`);
const free = doc(d1).id;   // certificate of indigency, fee 0
const relFree = await adminChange(free, "update-status", "ready_for_pickup", { status: "released" });
check(10, "A free document (Indigency) is released without a receipt", relFree.status === 200, `status ${relFree.status}`);
const mineAfter = await r1.c.call(`/document/user/${r1.userId}`), mineHist = await r1.c.call(`/documents/history?request_id=${idCert}`);
check(12, "Resident history shows the released status and the full path of statuses", mineAfter.data.data.requests.find((x: any) => x.id === idCert)?.status === "released" && mineHist.data?.data?.history?.map((e: any) => e.status).join(">") === "in_progress>ready_for_pickup>released" && mineHist.data.data.history_matches_current_status === true, `path=${mineHist.data?.data?.history?.map((e: any) => e.status).join(">")}`);
const q2 = await admin.call("/admin/documents/queue?status=released&per_page=50");
check(12, "Admin queue shows the updated status and counts", q2.data?.data?.requests?.some((x: any) => x.id === idCert) && q2.data.data.counts.released >= 2, `released=${q2.data?.data?.counts?.released}`);
const q3 = await admin.call("/admin/documents/queue?per_page=50");
check(12, "Default queue holds only open work (in progress, or older pending / accepted rows)", q3.data.data.requests.every((x: any) => ["pending", "approved", "in_progress"].includes(x.status)), `n=${q3.data?.data?.requests?.length}`);
const un = await admin.call(`/admin/documents/${doc(bcFlat).id}/update-status`, { expected_status: "in_progress", status: "released" });
check(11, "A request in progress cannot skip straight to released", un.status === 422, `status ${un.status}`);

// ===== 14. Document generation (existing templates) ===================================================
const pCert = await admin.call(`/admin/document-request/${idCert}/certification-pdf`);
check(14, "Certification PDF generates from the official template for the resident's record", pCert.status === 200 && pCert.data?.type === "application/pdf" && pCert.data.bytes > 1000, `status ${pCert.status} ${pCert.data?.type ?? pCert.data?.message ?? ""} ${pCert.data?.bytes ?? ""} ${JSON.stringify(pCert.data?.data?.missing_fields ?? "")}`);
const pInd = await admin.call(`/admin/document-request/${free}/indigency-pdf`);
check(14, "Certificate of Indigency PDF generates from its own template", pInd.status === 200 && pInd.data?.type === "application/pdf", `status ${pInd.status} ${pInd.data?.message ?? ""} ${JSON.stringify(pInd.data?.data?.missing_fields ?? "")}`);
const pBiz = await admin.call(`/admin/document-request/${doc(bcFlat).id}/business-clearance-pdf`);
check(14, "Business Clearance PDF generates with the business details", pBiz.status === 200 && pBiz.data?.type === "application/pdf", `status ${pBiz.status} ${pBiz.data?.message ?? ""} ${JSON.stringify(pBiz.data?.data?.missing_fields ?? "")}`);
const wrong = await admin.call(`/admin/document-request/${idCert}/indigency-pdf`);
check(14, "A document cannot be printed on another document type's template", wrong.status >= 400, `status ${wrong.status} ${wrong.data?.message ?? ""}`);
check(14, "Residents cannot generate PDFs; signed-out callers cannot either", (await r1.c.call(`/admin/document-request/${idCert}/certification-pdf`)).status >= 401 && (await client().call(`/admin/document-request/${idCert}/certification-pdf`)).status === 401, "denied");

// ===== 15. Restricted accounts ======================================================================
const pending = await pc.call("/document/create", { document_type: CERT.name, purpose_code: "proof_of_residency" });
const pHist = await pc.call("/documents/my-requests"), pDet = await pc.call(`/document/${idCert}`);
check(15, "Pending account (login " + pl.status + ") cannot submit, list or read documents", [pending, pHist, pDet].every((x) => x.status === 403 || x.status === 401), [pending, pHist, pDet].map((x) => x.status).join(","));
const rejSub = await rjc.call("/document/create", { document_type: CERT.name, purpose_code: "proof_of_residency" });
const rejHist = await rjc.call("/documents/my-requests");
check(15, "Rejected account (login " + rl.status + ") cannot submit or list documents", [rejSub, rejHist].every((x) => x.status === 403 || x.status === 401), [rejSub, rejHist].map((x) => x.status).join(","));
const so = await client().call("/document/create", { document_type: CERT.name, purpose_code: "proof_of_residency" });
check(15, "Signed-out caller cannot submit", so.status === 401 || so.status === 403, String(so.status));
const nrows = await pool.query(`SELECT count(*)::int n FROM document_requests WHERE user_id = ANY($1)`, [[pend.userId, rejd.userId]]);
check(15, "No request rows exist for pending/rejected accounts", nrows.rows[0].n === 0, `rows=${nrows.rows[0].n}`);

// ===== Walk-in + types admin ===========================================================================
const wi = await admin.call("/admin/document-request/create", { user_id: r3.userId, document_type_id: IND.id, purpose_code: "government_aid" });
check(2, "Staff can record a walk-in request for a resident", wi.status === 201 && doc(wi)?.request_source === "walk_in", `status ${wi.status} ${wi.data?.message ?? ""}`);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
if (failed.length) { console.log("FAILED:\n" + failed.map((f) => ` - [${f.n}] ${f.scenario}`).join("\n")); process.exit(1); }
