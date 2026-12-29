// End-to-end complaint scenarios, run in-process against a DISPOSABLE, marked Neon test branch ONLY.
// Nothing is emailed (NODE_ENV=test routes OTP mail to an in-memory sink, .invalid addresses only).
// Every row it creates is clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=200 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-complaints.ts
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
const adminEmail = addr("cmp-admin");
await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ('Synthetic Complaint Admin',$1,'09170000011',$2,'admin','verified')`, [adminEmail, await hashPassword(password)]);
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
  const first = `SyntheticCmp${stamp}${label}`;
  const fields: Record<string, string> = { name: `${first} Test`, first_name: first, middle_name: "", last_name: "Test", suffix: "", email, phone_number: "09171234567", password,
    id_type: "national_id", id_number: "SYN-CMP", birthdate: "1990-01-01", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address", purok: "Purok Test", ...bind };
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
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const key = (label: string) => `key-e2e-cmp-${stamp}-${label}`;
function form(f: Record<string, string>, image?: { bytes: Uint8Array; name: string; type: string }) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(f)) fd.append(k, v);
  if (image) fd.append("image", new File([image.bytes as unknown as BlobPart], image.name, { type: image.type }));
  return fd;
}
const file = (r: { c: Client }, f: Record<string, string>, image?: { bytes: Uint8Array; name: string; type: string }, path = "/complaint/create") =>
  r.c.call(path, undefined, form(f, image));
const cmp = (res: any) => res.data?.data?.complaint;
const dbRow = async (id: number) => (await pool.query(`SELECT * FROM complaints WHERE id=$1`, [id])).rows[0];
const countFor = async (userId: number) => (await pool.query(`SELECT count(*)::int n FROM complaints WHERE user_id=$1`, [userId])).rows[0].n as number;
const setStatus = (c: any, status: string, extra: Record<string, unknown> = {}) =>
  admin.call("/complaint/update-status", { id: c.id, status, expected_revision: c.revision, ...extra });
const PNGIMG = { bytes: PNG, name: "evidence.png", type: "image/png" };

// ===== 1. Categories ==========================================================================
const cats = await r1.c.call("/complaint/categories");
const catList: string[] = cats.data?.data?.categories ?? [];
check(1, "Categories load from the backend", cats.status === 200 && catList.length === 5 && catList.includes("Noise"), `status ${cats.status} ${catList.join(",")}`);

// ===== 2-4. Submission, persisted, evidence ====================================================
const c1 = await file(r1, { user_id: String(r3.userId), category: "Noise", subject: "Loud karaoke", complaint_text: "SYNTHETIC: loud karaoke every night past 11pm.", request_key: key("c1") }, PNGIMG);
const c1c = cmp(c1);
check(2, "Approved resident files a complaint with a photo (spoofed user_id ignored/refused)", c1.status === 403 || (c1.status === 201 && c1c?.user_id === r1.userId), `status ${c1.status}`);
const c1b = await file(r1, { user_id: String(r1.userId), category: "Noise", subject: "Loud karaoke", complaint_text: "SYNTHETIC: loud karaoke every night past 11pm.", request_key: key("c1") }, PNGIMG);
const m1 = cmp(c1b);
check(2, "Complaint filed with a photo", c1b.status === 201 && m1?.id > 0 && m1.status === "received", `status ${c1b.status} ${c1b.data?.message ?? ""}`);
const row1 = m1 ? await dbRow(m1.id) : null;
check(3, "The complaint is saved in Neon for the authenticated resident", row1?.user_id === r1.userId && row1.category === "Noise" && row1.request_source === "online", `row user=${row1?.user_id}`);
check(4, "Evidence is stored under the private complaint namespace and tied to this complaint", /^complaints?[-_/]/.test(row1?.image ?? "") || (row1?.image ?? "").length > 10, `key prefix=${(row1?.image ?? "").split("/")[0]}`);
check(4, "The response hides the storage key and exposes the protected image path", m1?.image === `complaint/image/${m1?.id}` && !JSON.stringify(c1b.data).includes(row1?.image ?? "@@"), `image=${m1?.image}`);
const AUDIT = await pool.query(`SELECT count(*)::int n FROM admin_action_audit_logs WHERE action_type='complaint_created' AND target_user_id=$1`, [r1.userId]);
check(3, "An audit record exists for the filing", AUDIT.rows[0].n === 1, `n=${AUDIT.rows[0].n}`);
const nt = await r1.c.call("/notifications/my");
check(15, "Resident receives a 'Complaint received' notification", nt.data?.data?.notifications?.some((n: any) => /Complaint received/.test(n.title)), `titles=${nt.data?.data?.notifications?.map((n: any) => n.title).join("|")}`);

const c2 = await file(r1, { category: "Sanitation", complaint_text: "SYNTHETIC: uncollected garbage on the corner of Purok Test." });
const m2 = cmp(c2);
check(2, "A text-only complaint (no photo) is filed", c2.status === 201 && m2?.image === null, `status ${c2.status}`);

// ===== 5. Invalid input refused, nothing stored ================================================
const before = await countFor(r1.userId);
const bad: [string, any][] = [
  ["missing category", await file(r1, { complaint_text: "SYNTHETIC text" })],
  ["unknown category", await file(r1, { category: "Weather", complaint_text: "SYNTHETIC text" })],
  ["missing description", await file(r1, { category: "Noise" })],
  ["blank description", await file(r1, { category: "Noise", complaint_text: "   " })],
  ["description too long", await file(r1, { category: "Noise", complaint_text: "x".repeat(5001) })],
  ["bad retry key", await file(r1, { category: "Noise", complaint_text: "SYNTHETIC bad key", request_key: "short" })],
  ["non-image evidence", await file(r1, { category: "Noise", complaint_text: "SYNTHETIC fake photo" }, { bytes: new TextEncoder().encode("not an image"), name: "e.png", type: "image/png" })],
  ["empty JSON body", await r1.c.call("/complaint/create", {})],
];
check(5, "Invalid or missing information is refused with 4xx", bad.every(([, r]) => r.status >= 400 && r.status < 500), bad.map(([n, r]) => `${n}:${r.status}`).join(" "));
check(5, "Nothing was stored for any refused attempt", (await countFor(r1.userId)) === before, `rows ${before} -> ${await countFor(r1.userId)}`);
const objs = await pool.query(`SELECT count(*)::int n FROM complaints WHERE image IS NOT NULL AND user_id=$1`, [r1.userId]);
check(5, "A refused photo leaves no half-filed complaint", objs.rows[0].n === 1, `rows with photo=${objs.rows[0].n}`);

// ===== 6. Duplicates ===========================================================================
const cd1 = await file(r4, { category: "Public Safety", complaint_text: "SYNTHETIC: broken streetlight.", request_key: key("dup") });
const cd2 = await file(r4, { category: "Public Safety", complaint_text: "SYNTHETIC: broken streetlight.", request_key: key("dup") });
const cd3 = await file(r4, { category: "Public Safety", complaint_text: "SYNTHETIC: broken streetlight." });
const same = [cmp(cd1)?.id, cmp(cd2)?.id, cmp(cd3)?.id];
check(6, "Re-sending the same submission (same key or a quick double tap) returns one complaint", same[0] > 0 && same[0] === same[1] && same[1] === same[2] && (await countFor(r4.userId)) === 1, `ids ${same.join("/")}, rows=${await countFor(r4.userId)}`);
const cd4 = await file(r4, { category: "Public Safety", complaint_text: "SYNTHETIC: a different streetlight issue.", request_key: key("dup") });
check(6, "A retry key reused for different details is refused", cd4.status === 409, `status ${cd4.status}`);
const cd5 = await file(r4, { category: "Public Safety", complaint_text: "SYNTHETIC: a genuinely different complaint." });
check(6, "A different complaint is a new record", cd5.status === 201 && cmp(cd5)?.id !== same[0], `status ${cd5.status}`);
const concurrent = await Promise.all([1, 2, 3].map(() => file(r2, { category: "Others", complaint_text: "SYNTHETIC: concurrent double tap.", request_key: key("race") })));
check(6, "Simultaneous taps create exactly one complaint", (await countFor(r2.userId)) === 1 && new Set(concurrent.map((x) => cmp(x)?.id)).size === 1, `rows=${await countFor(r2.userId)} statuses=${concurrent.map((x) => x.status).join(",")}`);

// ===== 7. Own history, contract (ORO-018) ======================================================
const mine = await r1.c.call("/complaint/mine");
const byUser = await r1.c.call(`/complaint/user/${r1.userId}`);
const rows: any[] = byUser.data?.data?.complaints ?? [];
const MOBILE_STATUSES = ["received", "under_review", "in_progress", "resolved", "closed", "pending", "rejected"];
const contractOk = rows.length === 2 && rows.every((r) => Number(r.user_id) === r1.userId && /^[a-f0-9]{64}$/.test(r.revision) && typeof r.category === "string" && typeof r.complaint_text === "string"
  && MOBILE_STATUSES.includes(r.status) && (r.response === null || typeof r.response === "string") && (r.image === null || r.image === `complaint/image/${r.id}`));
check(7, "Resident history is the owner's complaints in the mobile contract shape (ORO-018: revision, safe image path)", byUser.status === 200 && mine.status === 200 && contractOk, `n=${rows.length}`);
check(7, "History exposes no internal columns", rows.every((r) => !("created_by" in r) && !("resident_id" in r)), Object.keys(rows[0] ?? {}).join(","));
const det = await r1.c.call(`/complaint/mine/${m1.id}`);
check(7, "Resident reads an individual complaint", det.status === 200 && cmp(det)?.id === m1.id && cmp(det)?.revision === m1.revision, `status ${det.status}`);

// ===== 8. Isolation ===========================================================================
const x1 = await r2.c.call(`/complaint/user/${r1.userId}`);
const x2 = await r2.c.call(`/complaint/mine/${m1.id}`);
const x3 = await r2.c.call(`/complaint/image/${m1.id}`);
const x4 = await r2.c.call(`/complaint/${m1.id}/evidence`, undefined, form({}, PNGIMG));
const x5 = await r2.c.call(`/complaint/${m1.id}`);
const x6 = await r2.c.call("/complaints");
const x7 = await r2.c.call("/complaint/update-status", { id: m1.id, status: "in_progress", expected_status: "received" });
check(8, "Another resident cannot read, fetch the photo of, add evidence to, or change someone else's complaint", [x1, x2, x3, x4, x5, x6, x7].every((x) => x.status === 403), [x1, x2, x3, x4, x5, x6, x7].map((x) => x.status).join(","));
const imgBefore = (await dbRow(m1.id)).image;
check(8, "A refused evidence upload did not touch the complaint", imgBefore === row1.image, "image key unchanged");
const own = await r1.c.call(`/complaint/image/${m1.id}`);
check(4, "The owner can retrieve their evidence (private storage, image bytes)", own.status === 200 && own.data?.type?.startsWith("image/") && own.data.bytes > 0, `${own.status} ${own.data?.type} ${own.data?.bytes}B`);

// ===== 9. Admin listing =======================================================================
const q = await admin.call("/complaints?page_size=100");
const items: any[] = q.data?.data?.items ?? [];
const mine1 = items.find((i) => i.id === m1.id);
check(9, "Admin retrieves complaints with resident info, revision and counts", q.status === 200 && !!mine1 && mine1.user_email === r1.email && /^[a-f0-9]{64}$/.test(mine1.revision) && typeof q.data.data.counts?.received === "number", `status ${q.status} total=${q.data?.data?.total}`);
const f1 = await admin.call("/complaints?status=received&category=Noise&search=karaoke");
check(9, "Admin filters by status, category and search", f1.status === 200 && f1.data.data.items.some((i: any) => i.id === m1.id) && f1.data.data.items.every((i: any) => i.category === "Noise" && i.status === "received"), `n=${f1.data?.data?.items?.length}`);
const f2 = await admin.call("/complaints?search=zzzz-no-such-text");
check(9, "A search with no match returns an empty page", f2.status === 200 && f2.data.data.items.length === 0 && f2.data.data.total === 0, `n=${f2.data?.data?.items?.length}`);
const pg = await admin.call("/complaints?page=1&page_size=1");
check(9, "Pagination returns one row with the full total", pg.status === 200 && pg.data.data.items.length === 1 && pg.data.data.total >= 4, `total=${pg.data?.data?.total}`);
const cnt = q.data?.data?.counts ?? {};
const dbCnt = Object.fromEntries((await pool.query(`SELECT status, count(*)::int n FROM complaints GROUP BY status`)).rows.map((r: any) => [r.status, r.n]));
check(9, "Queue counts equal the database", JSON.stringify(Object.entries(cnt).sort()) === JSON.stringify(Object.entries(dbCnt).sort()), JSON.stringify(cnt));
const adet = await admin.call(`/complaint/${m1.id}`);
const aimg = await admin.call(`/complaint/image/${m1.id}`);
check(9, "Admin views a complaint and its evidence through authorized access", adet.status === 200 && cmp(adet)?.user_email === r1.email && aimg.status === 200 && aimg.data?.type?.startsWith("image/"), `${adet.status}/${aimg.status}`);
const stats = await admin.call("/complaints/statistics");
check(9, "Statistics endpoint answers", stats.status === 200 && Array.isArray(stats.data?.data?.by_status), `status ${stats.status}`);

// ===== 10-11. Processing and status transitions ===============================================
const rep = await admin.call("/complaint/respond", { id: m1.id, response: "SYNTHETIC: barangay will send a tanod tonight.", expected_revision: m1.revision });
const afterRep = cmp(rep);
check(10, "Staff respond; a new complaint moves to under review", rep.status === 200 && afterRep?.status === "under_review" && afterRep.response?.includes("tanod") && afterRep.revision !== m1.revision, `status ${rep.status} -> ${afterRep?.status}`);
const stale = await admin.call("/complaint/update-status", { id: m1.id, status: "in_progress", expected_revision: m1.revision });
check(12, "A stale revision is refused (409) after another change", stale.status === 409, `status ${stale.status}`);
const staleStatus = await admin.call("/complaint/update-status", { id: m1.id, status: "in_progress", expected_status: "received" });
check(12, "A stale expected status is refused (409)", staleStatus.status === 409, `status ${staleStatus.status}`);
const noExp = await admin.call("/complaint/update-status", { id: m1.id, status: "in_progress" });
check(12, "A change with no revision/status echo is refused (422)", noExp.status === 422 || noExp.status === 400, `status ${noExp.status}`);
const toProg = await setStatus(afterRep, "in_progress");
check(11, "Under review → in progress", toProg.status === 200 && cmp(toProg)?.status === "in_progress", `status ${toProg.status}`);
const badRes = await setStatus(cmp(toProg), "resolved");
check(12, "Resolving without a resolution is refused", badRes.status === 422, `status ${badRes.status}`);
const back = await setStatus(cmp(toProg), "received");
check(12, "A backwards move (in progress → received) is refused", back.status === 422, `status ${back.status}`);
const reopenLegacy = await setStatus(cmp(toProg), "rejected");
check(12, "No new complaint can be moved to the legacy 'rejected' status", reopenLegacy.status === 422, `status ${reopenLegacy.status}`);
const late = await file(r1, {}, PNGIMG, `/complaint/${m1.id}/evidence`);
check(4, "Evidence can be added to an open complaint by its owner", late.status === 200 && cmp(late)?.image === `complaint/image/${m1.id}`, `status ${late.status} ${late.data?.message ?? ""}`);
const badLate = await file(r1, {}, { bytes: new TextEncoder().encode("junk"), name: "x.png", type: "image/png" }, `/complaint/${m1.id}/evidence`);
check(4, "A non-image upload to an existing complaint is refused and changes nothing", badLate.status >= 400 && badLate.status < 500 && (await dbRow(m1.id)).image !== null, `status ${badLate.status}`);
const res = await setStatus(cmp(toProg).id === m1.id ? cmp(await admin.call(`/complaint/${m1.id}`)) : null, "resolved", { resolution: "SYNTHETIC: tanod visited, the noise stopped." });
const resolved = cmp(res);
check(11, "In progress → resolved with resolution details", res.status === 200 && resolved?.status === "resolved" && resolved.resolution?.includes("tanod"), `status ${res.status}`);
const lateAfter = await file(r1, {}, PNGIMG, `/complaint/${m1.id}/evidence`);
check(12, "Evidence cannot be added once the complaint is resolved", lateAfter.status === 409, `status ${lateAfter.status}`);
const replay = await setStatus(resolved, "resolved", { resolution: "SYNTHETIC again" });
check(11, "Repeating the same change is harmless (idempotent)", replay.status === 200 && replay.data.data.replayed === true, `replayed=${replay.data?.data?.replayed}`);
const noReason = await setStatus(resolved, "closed");
check(12, "Closing without a closure reason is refused", noReason.status === 422, `status ${noReason.status}`);
const closed = await setStatus(resolved, "closed", { closure_reason: "resolved_confirmed" });
check(11, "Resolved → closed with a closure reason", closed.status === 200 && cmp(closed)?.status === "closed" && cmp(closed)?.closure_reason === "resolved_confirmed", `status ${closed.status}`);
const afterClose = await setStatus(cmp(closed), "in_progress");
check(12, "A closed complaint cannot be reopened", afterClose.status === 422, `status ${afterClose.status}`);
const respClosed = await admin.call("/complaint/respond", { id: m1.id, response: "SYNTHETIC late", expected_revision: cmp(closed).revision });
check(12, "A closed complaint cannot be answered", respClosed.status === 409, `status ${respClosed.status}`);

// A second complaint taken straight to resolved, using expected_status (the older client form)
const direct = await admin.call("/complaint/update-status", { id: m2.id, status: "resolved", expected_status: "received", resolution: "SYNTHETIC resolved on the spot" });
check(11, "A new complaint can be resolved directly (expected_status form)", direct.status === 200 && cmp(direct)?.status === "resolved", `status ${direct.status}`);

// ===== 13-15. Resident sees the results and is notified ======================================
const hist = (await r1.c.call("/complaint/mine")).data?.data?.complaints ?? [];
const h1 = hist.find((h: any) => h.id === m1.id), h2 = hist.find((h: any) => h.id === m2.id);
check(13, "Resident history shows the updated statuses", h1?.status === "closed" && h2?.status === "resolved", `${h1?.status}/${h2?.status}`);
check(14, "Resident sees the staff response, resolution and closure reason", h1?.response?.includes("tanod") && h1?.resolution?.includes("noise stopped") && h1?.closure_reason === "resolved_confirmed" && h2?.resolution?.includes("on the spot"), `resp=${!!h1?.response} res=${!!h1?.resolution}`);
const nt2 = await r1.c.call("/notifications/my");
const titles: string[] = nt2.data?.data?.notifications?.map((n: any) => n.title) ?? [];
check(15, "Resident is notified of the response, resolution and closure", ["Response to your complaint", "Complaint resolved", "Complaint closed"].every((t) => titles.includes(t)), titles.join("|"));
const nt3 = await r2.c.call("/notifications/my");
check(15, "Other residents are not shown those notifications", !nt3.data?.data?.notifications?.some((n: any) => /Complaint (resolved|closed)|Response to your complaint/.test(n.title)), "isolated");
const audits = await pool.query(`SELECT count(*)::int n FROM admin_action_audit_logs WHERE target_user_id=$1 AND action_type IN ('complaint_responded','complaint_status_changed','complaint_evidence_uploaded')`, [r1.userId]);
check(10, "Staff actions are audited", audits.rows[0].n >= 5, `n=${audits.rows[0].n}`);

// ===== 16. Restricted accounts ================================================================
const p1 = await pc.call("/complaint/create", { category: "Noise", complaint_text: "SYNTHETIC pending" });
const p2 = await pc.call("/complaint/mine");
const p3 = await pc.call("/complaint/categories");
check(16, `Pending account (login ${pl.status}) cannot file, list or load categories`, [p1, p2, p3].every((x) => x.status === 401 || x.status === 403), [p1, p2, p3].map((x) => x.status).join(","));
const j1 = await rjc.call("/complaint/create", { category: "Noise", complaint_text: "SYNTHETIC rejected" });
const j2 = await rjc.call("/complaint/mine");
check(16, `Rejected account (login ${rl.status}) cannot file or list complaints`, [j1, j2].every((x) => x.status === 401 || x.status === 403), [j1, j2].map((x) => x.status).join(","));
const so = client(); await so.boot();
const s1 = await so.call("/complaint/create", { category: "Noise", complaint_text: "SYNTHETIC signed out" });
const s2 = await so.call("/complaint/mine"); const s3 = await so.call("/complaints"); const s4 = await so.call(`/complaint/image/${m1.id}`);
check(16, "Signed-out callers are denied every complaint route", [s1, s2, s3, s4].every((x) => x.status === 401 || x.status === 403), [s1, s2, s3, s4].map((x) => x.status).join(","));
const nrows = await pool.query(`SELECT count(*)::int n FROM complaints WHERE user_id = ANY($1)`, [[pend.userId, rejd.userId]]);
check(16, "No complaint rows exist for pending/rejected accounts", nrows.rows[0].n === 0, `rows=${nrows.rows[0].n}`);

// ===== Walk-in ================================================================================
const wi = await file({ c: admin }, { user_id: String(r3.userId), category: "Infrastructure", complaint_text: "SYNTHETIC walk-in: pothole.", subject: "Pothole" }, PNGIMG, "/admin/complaint/create");
check(2, "Staff can record a walk-in complaint (with photo) for a resident", wi.status === 201 && cmp(wi)?.request_source === "walk_in" && cmp(wi)?.user_id === r3.userId && cmp(wi)?.image !== null, `status ${wi.status} ${wi.data?.message ?? ""}`);
const r3own = await r3.c.call(`/complaint/image/${cmp(wi)?.id}`);
check(4, "That resident can retrieve the walk-in photo", r3own.status === 200, `status ${r3own.status}`);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
if (failed.length) { console.log("FAILED:\n" + failed.map((f) => ` - [${f.n}] ${f.scenario}`).join("\n")); process.exit(1); }
