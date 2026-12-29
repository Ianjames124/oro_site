// End-to-end notification and announcement scenarios, run in-process against a DISPOSABLE, marked Neon test branch ONLY.
// Nothing is emailed (NODE_ENV=test routes OTP mail to an in-memory sink, .invalid addresses only).
// Every row it creates is clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=200 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-notifications.ts
import { createHash, randomBytes } from "node:crypto";
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

// Refuses production, the clean development branch, the archive and any unmarked branch: the SERVER must report a
// non-registry endpoint and carry the disposable marker (scripts/lib/targetGuard.ts). Runs before the pool is opened.
await assertDisposableTestTarget();
if (process.env.NODE_ENV !== "test") throw new Error("NODE_ENV=test is required (routes OTP mail to the in-memory sink).");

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
const adminEmail = addr("ntf-admin");
await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ('Synthetic Notification Admin',$1,'09170000011',$2,'admin','verified')`, [adminEmail, await hashPassword(password)]);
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
  const first = `SyntheticNtf${stamp}${label}`;
  const fields: Record<string, string> = { name: `${first} Test`, first_name: first, middle_name: "", last_name: "Test", suffix: "", email, phone_number: "09171234567", password,
    id_type: "national_id", id_number: "SYN-NTF", birthdate: "1990-01-01", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address", purok: "Purok Test", ...bind };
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
if (process.env.MAIL_PROVIDER !== "none") throw new Error("REFUSED: run with MAIL_PROVIDER=none so no real email can be sent.");
const { processScheduledNotifications } = await import("../src/services/notificationService.ts");
// @ts-ignore - the dashboard's own helper (plain JS), used here so the real page-walk is what gets verified
const { fetchAllPages } = await import("../../frontend/src/pages/dashboardData.js");
const titles = (res: any): string[] => (res.data?.data?.notifications ?? []).map((n: any) => n.title);
const mineOf = (r: { c: Client }, q = "") => r.c.call("/notifications/my" + q);
const dbNotes = async (userId: number) => (await pool.query(`SELECT id::text, title, message, read_at FROM user_notifications WHERE user_id=$1 ORDER BY id`, [userId])).rows;
const unreadDb = async (userId: number) => (await pool.query(`SELECT count(*)::int n FROM user_notifications WHERE user_id=$1 AND read_at IS NULL`, [userId])).rows[0].n as number;
const countTitle = async (userId: number, title: string) => (await pool.query(`SELECT count(*)::int n FROM user_notifications WHERE user_id=$1 AND title=$2`, [userId, title])).rows[0].n as number;
const adminId = (await pool.query(`SELECT min(id) id FROM users WHERE role='admin'`)).rows[0].id as number;

// ===== 1. Registration approval / rejection notifications =====================================
const t1 = await dbNotes(r1.userId);
check(1, "Registration received notice is stored for the new account", t1.some((n) => n.title === "Registration received"), t1.map((n) => n.title).join("|"));
check(1, "Approval notice is stored for the approved resident", t1.some((n) => n.title === "Identity verification approved"), "titles ok");
const q1 = await pool.query(`SELECT recipient, template_type FROM scheduled_notifications WHERE user_id=$1 AND template_type='verification_approved'`, [r1.userId]);
check(1, "The matching approval email is queued for the resident's own address", q1.rows.length === 1 && q1.rows[0].recipient === r1.email, `rows=${q1.rows.length}`);
const tj = await dbNotes(rejd.userId);
check(1, "Rejection notice carries the reason", tj.some((n) => n.title === "Identity verification update" && /SYNTHETIC rejection for access test/.test(n.message)), tj.map((n) => n.title).join("|"));
const again = await decide("approve", r1.logId);
check(10, "Approving an already-approved registration is refused and creates no second notice", again.status >= 400 && (await countTitle(r1.userId, "Identity verification approved")) === 1, `status ${again.status}`);

// ===== 2. Appointment notifications ============================================================
const off = await admin.call("/admin/officials/create", { full_name: `SYNTHETIC Official ${stamp}`, position: "Test Secretary", is_active: true, appointment_eligible: true });
const officialId: number = off.data?.data?.official?.id ?? off.data?.data?.id;
function ymd(d: Date) { return d.toISOString().slice(0, 10); }
let seed = parseInt(stamp, 36) % 2000 + 700;
function freshDate(): string {
  for (;;) {
    const d = new Date(Date.UTC(2033, 0, 1 + seed)); seed += 3;
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) { const next = new Date(d.getTime() + 86400000); if (next.getUTCDay() !== 0) return ymd(d); }
  }
}
const D1 = freshDate();
const apptKey = "key-e2e-ntf-" + stamp + "-a1";
const a1 = await r1.c.call("/appointment/create", { user_id: r1.userId, date: D1, reason: "SYNTHETIC notification test one", official_id: officialId, request_key: apptKey });
const a1b = await r1.c.call("/appointment/create", { user_id: r1.userId, date: D1, reason: "SYNTHETIC notification test one", official_id: officialId, request_key: apptKey });
const ap1 = a1.data?.data?.appointment;
const nA = await mineOf(r1);
const reqNote = (nA.data?.data?.notifications ?? []).find((n: any) => n.title === "Appointment confirmed");
check(2, "Appointment confirmation states the automatically assigned time", a1.status === 201 && !!reqNote && reqNote.message.includes(String(ap1.start_time).slice(0, 5)), `${reqNote?.message}`);
check(10, "A re-sent booking (same retry key) does not create a second notice", a1b.status < 300 && (await countTitle(r1.userId, "Appointment confirmed")) === 1, `notices=${await countTitle(r1.userId, "Appointment confirmed")}`);
const a2 = await r2.c.call("/appointment/create", { user_id: r2.userId, date: D1, reason: "SYNTHETIC notification test two", official_id: officialId });
const ap2 = a2.data?.data?.appointment;
const st1 = await admin.call("/appointment/update-status", { id: ap1.id, status: "completed", expected_status: "approved" });
const st2 = await admin.call("/appointment/update-status", { id: ap2.id, status: "cancelled", expected_status: "approved" });
const stRepeat = await admin.call("/appointment/update-status", { id: ap1.id, status: "completed", expected_status: "approved" });
const nA2 = await mineOf(r1), nB2 = await mineOf(r2);
check(2, "Completion and staff cancellation notify the right resident", st1.status === 200 && st2.status === 200 && titles(nA2).includes("Appointment completed") && titles(nB2).includes("Appointment cancelled") && !titles(nA2).includes("Appointment cancelled"), `${st1.status}/${st2.status}`);
check(10, "Repeating a status change creates no duplicate notice", stRepeat.status < 500 && (await countTitle(r1.userId, "Appointment completed")) === 1, `completed notices=${await countTitle(r1.userId, "Appointment completed")}, repeat status ${stRepeat.status}`);

// ===== 3. Document notifications ===============================================================
const dkey = "key-e2e-ntf-" + stamp + "-doc";
const d1 = await r1.c.call("/document/create", { user_id: r1.userId, document_type: "Certificate of Indigency", purpose_code: "medical_assistance", request_key: dkey });
await r1.c.call("/document/create", { user_id: r1.userId, document_type: "Certificate of Indigency", purpose_code: "medical_assistance", request_key: dkey });
const did = d1.data?.data?.request?.id;
const dChange = (status: string, expected: string) => admin.call(`/admin/documents/${did}/update-status`, { expected_status: expected, status });
const dr = await dChange("ready_for_pickup", "in_progress");
const nD = await mineOf(r1);
check(3, "Document submission and claiming notices are stored (no approval or start notice: nobody approves or starts it)", dr.status === 200 && ["Document request received", "Document request ready for pickup"].every((t) => titles(nD).includes(t)), titles(nD).join("|"));
check(3, "The pickup notice tells the resident to bring a valid ID", (nD.data.data.notifications.find((n: any) => n.title === "Document request ready for pickup")?.message ?? "").includes("valid government-issued ID"), "claiming text");
check(10, "A re-sent document request (same key) created exactly one confirmation", (await countTitle(r1.userId, "Document request received")) === 1, `n=${await countTitle(r1.userId, "Document request received")}`);
const d2 = await r2.c.call("/document/create", { user_id: r2.userId, document_type: "Certificate of Indigency", purpose_code: "government_aid" });

// ===== 4. Complaint notifications ==============================================================
const c1 = await r1.c.call("/complaint/create", { category: "Noise", complaint_text: "SYNTHETIC: notification test complaint " + stamp, request_key: "key-e2e-ntf-" + stamp + "-cmp" });
await r1.c.call("/complaint/create", { category: "Noise", complaint_text: "SYNTHETIC: notification test complaint " + stamp, request_key: "key-e2e-ntf-" + stamp + "-cmp" });
const cid = c1.data?.data?.complaint?.id; const cv = c1.data?.data?.complaint;
const cr = await admin.call("/complaint/respond", { id: cid, response: "SYNTHETIC: we are on it", expected_revision: cv.revision });
const cfresh = (await admin.call(`/complaint/${cid}`)).data.data.complaint;
const cres = await admin.call("/complaint/update-status", { id: cid, status: "resolved", resolution: "SYNTHETIC: fixed", expected_revision: cfresh.revision });
const nC = await mineOf(r1);
check(4, "Complaint confirmation, response and resolution notices are stored", [c1.status, cr.status, cres.status].every((s) => s < 300) && ["Complaint received", "Response to your complaint", "Complaint resolved"].every((t) => titles(nC).includes(t)), titles(nC).join("|"));
check(4, "The resolution text is in the resolved notice", (nC.data.data.notifications.find((n: any) => n.title === "Complaint resolved")?.message ?? "").includes("fixed"), "resolution");
check(10, "A repeated complaint submission created exactly one confirmation", (await countTitle(r1.userId, "Complaint received")) === 1, `n=${await countTitle(r1.userId, "Complaint received")}`);

// ===== 5. Ownership ===========================================================================
const r1Rows = await dbNotes(r1.userId), r2Rows = await dbNotes(r2.userId);
const r1Ids = new Set(r1Rows.map((n) => n.id));
const feed2 = (await mineOf(r2)).data.data.notifications as any[];
check(5, "A resident's feed contains only their own notices", feed2.every((n) => !r1Ids.has(String(n.id))) && feed2.length === r2Rows.length, `r2 sees ${feed2.length}, owns ${r2Rows.length}`);
const foreignId = r1Rows[r1Rows.length - 1].id;
const f1 = await r2.c.call(`/notifications/my/${foreignId}`);
const f2 = await r2.c.call(`/notifications/my/${foreignId}/read`, {});
const stillUnread = (await pool.query(`SELECT read_at FROM user_notifications WHERE id=$1`, [foreignId])).rows[0].read_at;
check(5, "Another resident cannot open or mark someone else's notification (404, state unchanged)", f1.status === 404 && f2.status === 404 && stillUnread === null, `${f1.status}/${f2.status} read_at=${stillUnread}`);

// ===== 6-9. History, pagination, read state, counts ===========================================
const all = await mineOf(r1);
const total = r1Rows.length;
check(6, "Notification history returns every notice, newest first, with pagination", all.status === 200 && all.data.data.notifications.length === Math.min(50, total) && all.data.data.pagination.total === total && new Date(all.data.data.notifications[0].created_at) >= new Date(all.data.data.notifications.at(-1).created_at), `n=${all.data?.data?.notifications?.length} total=${all.data?.data?.pagination?.total}`);
const p1 = await mineOf(r1, "?limit=3&page=1"), p2 = await mineOf(r1, "?limit=3&page=2");
const ids1 = p1.data.data.notifications.map((n: any) => n.id), ids2 = p2.data.data.notifications.map((n: any) => n.id);
check(6, "Pages do not overlap and the page count is right", ids1.length === 3 && ids2.length > 0 && !ids1.some((i: string) => ids2.includes(i)) && p1.data.data.pagination.pages === Math.ceil(total / 3), `pages=${p1.data?.data?.pagination?.pages}`);
const uc0 = await r1.c.call("/notifications/my/unread-count");
const dbUnread0 = await unreadDb(r1.userId);
check(9, "Unread count matches Neon (and every new notice starts unread)", uc0.status === 200 && uc0.data.data.unread_count === dbUnread0 && dbUnread0 === total && all.data.data.unread_count === dbUnread0, `api=${uc0.data?.data?.unread_count} db=${dbUnread0} total=${total}`);
const only = await mineOf(r1, "?unread=true&limit=50");
check(6, "The unread filter lists only unread notices", only.data.data.notifications.length > 0 && only.data.data.notifications.every((n: any) => n.read === false), `n=${only.data?.data?.notifications?.length}`);
const target = all.data.data.notifications[0];
const rd1 = await r1.c.call(`/notifications/my/${target.id}/read`, {});
const readAt = (await pool.query(`SELECT read_at FROM user_notifications WHERE id=$1`, [target.id])).rows[0].read_at;
check(7, "Marking one notice read persists in Neon and lowers the unread count by one", rd1.status === 200 && rd1.data.data.notification.read === true && !!readAt && rd1.data.data.unread_count === dbUnread0 - 1 && (await unreadDb(r1.userId)) === dbUnread0 - 1, `status ${rd1.status} unread=${rd1.data?.data?.unread_count}`);
const rd2 = await r1.c.call(`/notifications/my/${target.id}/read`, {});
const readAt2 = (await pool.query(`SELECT read_at FROM user_notifications WHERE id=$1`, [target.id])).rows[0].read_at;
check(7, "Marking it read again changes nothing (idempotent, original time kept)", rd2.status === 200 && +readAt2 === +readAt && rd2.data.data.unread_count === dbUnread0 - 1, "read_at unchanged");
const det = await r1.c.call(`/notifications/my/${target.id}`);
check(7, "A single notification can be opened with its read state", det.status === 200 && det.data.data.notification.id === target.id && det.data.data.notification.read === true, `status ${det.status}`);
const readAll = await r1.c.call("/notifications/my/read-all", {});
check(8, "Mark all as read clears every unread notice in Neon", readAll.status === 200 && readAll.data.data.unread_count === 0 && (await unreadDb(r1.userId)) === 0 && readAll.data.data.updated === dbUnread0 - 1, `updated=${readAll.data?.data?.updated}`);
check(8, "Mark all as read left the other resident's notices unread", (await unreadDb(r2.userId)) === r2Rows.length, `r2 unread=${await unreadDb(r2.userId)}`);
await r1.c.call("/complaint/create", { category: "Others", complaint_text: "SYNTHETIC: fresh complaint after mark-all " + stamp });
const uc1 = await r1.c.call("/notifications/my/unread-count");
check(9, "A new notice after mark-all raises the unread count to exactly one", uc1.data?.data?.unread_count === 1 && (await unreadDb(r1.userId)) === 1, `count=${uc1.data?.data?.unread_count}`);

// ===== 11-15. Announcements ===================================================================
const ac = await admin.call("/admin/announcement/create", { title: `SYNTHETIC Notice ${stamp}`, message: "SYNTHETIC: water interruption on Friday." });
const aid = ac.data?.data?.announcement?.id;
check(11, "Admin creates an announcement with a title and content", ac.status === 201 && aid > 0 && ac.data.data.announcement.is_active === true, `status ${ac.status}`);
const badA = [await admin.call("/admin/announcement/create", { title: "", message: "x" }), await admin.call("/admin/announcement/create", { title: "x", message: "   " }), await admin.call("/admin/announcement/create", { title: "x".repeat(161), message: "x" })];
check(11, "An announcement without a title/content, or with an over-long title, is refused", badA.every((x) => x.status >= 400 && x.status < 500), badA.map((x) => x.status).join(","));
const resAnn = await r1.c.call("/announcements");
check(13, "A resident sees the published announcement with full content", resAnn.status === 200 && resAnn.data.data.announcements.some((a: any) => a.id === aid && a.message.includes("water interruption") && a.title.includes("SYNTHETIC Notice")), `n=${resAnn.data?.data?.announcements?.length}`);
check(13, "The resident feed shape has no staff-only fields", resAnn.data.data.announcements.every((a: any) => !("is_active" in a)), "no is_active");
const au = await admin.call("/admin/announcement/update", { id: aid, title: `SYNTHETIC Notice ${stamp} (updated)`, message: "SYNTHETIC: water interruption moved to Saturday." });
const resAnn2 = await r1.c.call("/announcements");
check(14, "Editing an announcement is reflected for residents", au.status === 200 && resAnn2.data.data.announcements.find((a: any) => a.id === aid)?.message.includes("Saturday") && resAnn2.data.data.announcements.find((a: any) => a.id === aid)?.title.includes("(updated)"), `status ${au.status}`);
const wd = await admin.call("/admin/announcement/status", { id: aid, is_active: false });
const resAnn3 = await r1.c.call("/announcements"), pubAnn3 = await client().call("/announcements");
check(15, "A withdrawn (unpublished) announcement disappears for residents and the public", wd.status === 200 && ![resAnn3, pubAnn3].some((r) => r.data.data.announcements.some((a: any) => a.id === aid)), `status ${wd.status}`);
const adminAll = await admin.call("/admin/announcements");
check(14, "Staff still see the withdrawn announcement (nothing is destroyed)", adminAll.data.data.announcements.some((a: any) => a.id === aid && a.is_active === false), "listed with is_active=false");
const draft = await admin.call("/admin/announcement/create", { title: `SYNTHETIC Draft ${stamp}`, message: "SYNTHETIC second" });
await admin.call("/admin/announcement/status", { id: draft.data.data.announcement.id, is_active: false });
const pub = await admin.call("/admin/announcement/status", { id: aid, is_active: true });
const resAnn4 = await r1.c.call("/announcements");
check(12, "Republishing makes it visible again, while the other unpublished one stays hidden", pub.status === 200 && resAnn4.data.data.announcements.some((a: any) => a.id === aid) && !resAnn4.data.data.announcements.some((a: any) => a.id === draft.data.data.announcement.id), "visibility");
const upMissing = await admin.call("/admin/announcement/update", { id: 999999999, title: "x", message: "y" });
check(14, "Editing a missing announcement is refused (404)", upMissing.status === 404, `status ${upMissing.status}`);
const annAudit = await pool.query(`SELECT action_type FROM admin_action_audit_logs WHERE action_type LIKE 'announcement_%' AND (metadata_json->>'announcement_id')::int = $1`, [aid]);
check(12, "Publish, edit and withdraw are audited", ["announcement_created", "announcement_updated", "announcement_withdrawn", "announcement_published"].every((t) => annAudit.rows.some((r: any) => r.action_type === t)), annAudit.rows.map((r: any) => r.action_type).join(","));

// ===== 16. Unauthorized ======================================================================
const so = client(); await so.boot();
const denyRes = [
  await r1.c.call("/admin/announcement/create", { title: "hack", message: "hack" }),
  await r1.c.call("/admin/announcement/update", { id: aid, title: "hack", message: "hack" }),
  await r1.c.call("/admin/announcement/status", { id: aid, is_active: false }),
  await r1.c.call("/notifications"), await r1.c.call("/notifications/analytics"), await r1.c.call("/notifications/scheduled"),
  await r1.c.call("/notifications/schedule", { recipient: r1.email, subject: "x", message: "x", scheduled_for: new Date(Date.now() + 3600e3).toISOString() }),
  await r1.c.call("/notifications/retry", { notification_id: 1 }), await r1.c.call("/admin/alerts"), await r1.c.call("/notifications/detail/1"),
];
check(16, "Residents cannot manage announcements or use admin notification routes", denyRes.every((x) => x.status === 403), denyRes.map((x) => x.status).join(","));
const stillThere = await pool.query(`SELECT title, is_active FROM announcements WHERE id=$1`, [aid]);
check(16, "The refused attempts changed nothing", stillThere.rows[0].title.includes("(updated)") && stillThere.rows[0].is_active === true, "unchanged");
const anon = [await so.call("/notifications/my"), await so.call("/notifications/my/unread-count"), await so.call("/notifications/my/read-all", {}), await so.call("/admin/announcement/create", { title: "x", message: "x" })];
check(16, "Signed-out callers are denied", anon.every((x) => x.status === 401 || x.status === 403), anon.map((x) => x.status).join(","));
// A pending or rejected applicant holds a restricted session (login answers 403 but they can still see
// their own registration status), so they can read their own notices - the rejection reason is one - and nobody else's.
const pendFeed = await pc.call("/notifications/my"), rejFeed = await rjc.call("/notifications/my");
const pendOwn = (await dbNotes(pend.userId)).map((n) => n.id).sort().join(), rejOwn = (await dbNotes(rejd.userId)).map((n) => n.id).sort().join();
const seenIds = (res: any) => (res.data?.data?.notifications ?? []).map((n: any) => String(n.id)).sort().join();
check(16, `Pending (login ${pl.status}) and rejected (login ${rl.status}) applicants see only their own notices`, seenIds(pendFeed) === pendOwn && seenIds(rejFeed) === rejOwn && pendOwn !== "" && !(rejFeed.data?.data?.notifications ?? []).some((n: any) => r1Ids.has(String(n.id))), `pending sees ${seenIds(pendFeed).split(",").length}, rejected sees ${seenIds(rejFeed).split(",").length}`);
const rejRead = await rjc.call(`/notifications/my/${foreignId}/read`, {});
const pendHack = await pc.call("/admin/announcement/create", { title: "x", message: "x" });
check(16, "Applicants cannot mark others' notices or use admin routes", rejRead.status === 404 && pendHack.status === 403, `${rejRead.status}/${pendHack.status}`);
const pubFeed = await client().call("/announcements");
check(13, "The public announcements feed works without signing in", pubFeed.status === 200 && Array.isArray(pubFeed.data?.data?.announcements), `status ${pubFeed.status}`);

// ===== 17. Scheduling, delivery and retry (mail provider = none: nothing leaves the machine) ======
const soon = new Date(Date.now() + 3600e3).toISOString();
const badS = [
  await admin.call("/notifications/schedule", { type: "sms", recipient: "09170000000", subject: "x", message: "x", scheduled_for: soon }),
  await admin.call("/notifications/schedule", { recipient: r1.email, subject: "x", message: "x", scheduled_for: "2099-01-01T10:00" }),
  await admin.call("/notifications/schedule", { recipient: r1.email, subject: "x", message: "x", scheduled_for: new Date(Date.now() - 86400e3).toISOString() }),
  await admin.call("/notifications/schedule", { recipient: "not-an-email", subject: "x", message: "x", scheduled_for: soon }),
  await admin.call("/notifications/schedule", { recipient: r1.email, subject: "x", scheduled_for: soon }),
];
check(17, "SMS, offset-free times, past times, bad recipients and empty messages are refused visibly", badS.every((x) => x.status >= 400 && x.status < 500), badS.map((x) => x.status).join(","));
const sch = await admin.call("/notifications/schedule", { type: "email", recipient: r1.email, subject: `SYNTHETIC scheduled ${stamp}`, message: "SYNTHETIC scheduled body", scheduled_for: soon });
const sch2 = await admin.call("/notifications/schedule", { recipient: r1.email, subject: "SYNTHETIC canonical names", body: "SYNTHETIC body", send_at: soon });
const sid = sch.data?.data?.scheduled_notification?.id;
const sRow = (await pool.query(`SELECT payload_json, scheduled_for, status FROM scheduled_notifications WHERE id=$1`, [sid])).rows[0];
check(17, "The dashboard payload (message/scheduled_for) and the canonical one (body/send_at) both save, with the right due time and content", sch.status === 201 && sch2.status === 201 && sRow?.payload_json?.body === "SYNTHETIC scheduled body" && Math.abs(+new Date(sRow.scheduled_for) - +new Date(soon)) < 1000 && sRow.status === "pending", `${sch.status}/${sch2.status}`);
const sl = await admin.call("/notifications/scheduled");
check(17, "The scheduled list shows the record and reports that no delivery loop is running here", sl.status === 200 && sl.data.data.notifications.some((n: any) => n.id === sid) && sl.data.data.capabilities?.dispatch_available === false, `caps=${JSON.stringify(sl.data?.data?.capabilities)}`);
const due = await admin.call("/notifications/schedule", { recipient: r1.email, subject: `SYNTHETIC due ${stamp}`, message: "SYNTHETIC due body", scheduled_for: new Date(Date.now() + 1500).toISOString() });
const dueId = due.data?.data?.scheduled_notification?.id;
// The dev database's clock can differ from this machine's by minutes, and delivery compares against the database
// clock, so make the record due by the database's own time rather than waiting on ours.
await pool.query(`UPDATE scheduled_notifications SET scheduled_for = now() - interval '1 second' WHERE id = $1`, [dueId]);
const run1 = await processScheduledNotifications(adminId, 500);
const dueRow = (await pool.query(`SELECT status FROM scheduled_notifications WHERE id=$1`, [dueId])).rows[0];
const dueLog = (await pool.query(`SELECT id, status, provider_response, user_id, recipient FROM notification_logs WHERE (payload_json->>'schedule_id')::int=$1`, [dueId])).rows;
check(17, "A due record is picked up by the delivery routine and its real outcome is recorded (no provider -> failed, never 'sent')", run1.processed >= 1 && dueRow.status === "failed" && dueLog.length === 1 && dueLog[0].status === "failed" && dueLog[0].provider_response === "mail_not_configured" && dueLog[0].recipient === r1.email, `processed=${run1.processed} status=${dueRow?.status} log=${dueLog[0]?.provider_response}`);
const run2 = await processScheduledNotifications(adminId, 500);
check(17, "Running the routine again does not deliver it twice", (await pool.query(`SELECT count(*)::int n FROM notification_logs WHERE (payload_json->>'schedule_id')::int=$1`, [dueId])).rows[0].n === 1 && run2.processed === 0, `second run processed=${run2.processed}`);
const future = (await pool.query(`SELECT status FROM scheduled_notifications WHERE id=$1`, [sid])).rows[0].status;
check(17, "A record that is not yet due is left pending", future === "pending", future);
const logId = dueLog[0].id;
const rt1 = await admin.call("/notifications/retry", { notification_id: logId });
const rt1dup = await admin.call("/notifications/retry", { notification_id: logId });
const chain = await admin.call(`/notifications/detail/${logId}`);
check(17, "Retry accepts the dashboard's notification_id, logs the attempt honestly, and a double click is refused", rt1.status === 200 && rt1.data.data.notification.status === "failed" && rt1.data.data.notification.retry_of_id === logId && rt1dup.status === 409, `${rt1.status}/${rt1dup.status}`);
check(17, "The detail dialog gets root_id and the retry timeline", chain.status === 200 && chain.data.data.root_id === logId && chain.data.data.timeline.length === 2 && chain.data.data.timeline[1].retry_of_id === logId, `timeline=${chain.data?.data?.timeline?.length}`);
let last = rt1.data.data.notification.id, exhausted: any = null;
for (let i = 0; i < 6 && !exhausted; i += 1) {
  const r = await admin.call("/notifications/retry", { notification_log_id: last });
  if (r.status === 409) exhausted = r; else last = r.data?.data?.notification?.id;
}
check(17, "After the retry budget is spent the API says so (retry_exhausted)", exhausted?.status === 409 && exhausted.data?.data?.retry_exhausted === true, JSON.stringify(exhausted?.data));
const retryBad = await admin.call("/notifications/retry", {});
check(17, "A retry request with no notification is refused", retryBad.status === 422 || retryBad.status === 400, `status ${retryBad.status}`);

// ===== Admin notification management ==========================================================
const lg = await admin.call("/notifications?page=1&limit=5&status=failed&type=email");
check(6, "Admin log list honours the dashboard's limit, status and type filters and returns pagination", lg.status === 200 && lg.data.data.notifications.length <= 5 && lg.data.data.notifications.every((n: any) => n.status === "failed" && n.type === "email") && lg.data.data.pagination.limit === 5 && lg.data.data.pagination.total >= 3, `n=${lg.data?.data?.notifications?.length} total=${lg.data?.data?.pagination?.total}`);
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const lgDate = await admin.call(`/notifications?date=${today}&search=${encodeURIComponent(r1.email)}`);
check(6, "Date and search filters work and rows carry resident name/email and retry-chain counts", lgDate.status === 200 && lgDate.data.data.notifications.length >= 1 && lgDate.data.data.notifications.every((n: any) => n.recipient === r1.email) && "chain_child_count" in lgDate.data.data.notifications[0] && "user_email" in lgDate.data.data.notifications[0], `n=${lgDate.data?.data?.notifications?.length}`);
const an = await admin.call("/notifications/analytics");
const A = an.data?.data?.analytics ?? {};
const dbTotal = (await pool.query(`SELECT count(*)::int n, count(*) filter (where status='success')::int s, count(*) filter (where status='failed')::int f, count(*) filter (where type='email')::int e FROM notification_logs`)).rows[0];
check(6, "Analytics return every field the dashboard reads, equal to the database", an.status === 200 && A.total_notifications === dbTotal.n && A.failed === dbTotal.f && A.successful === dbTotal.s && A.total_email === dbTotal.e && A.total_sms === 0 && A.today_count >= 4 && typeof A.delivery_success_percent === "number" && A.delivery_success_percent >= 0 && A.delivery_success_percent <= 100 && Array.isArray(A.daily_trend) && A.daily_trend.length >= 7 && A.daily_trend.at(-1).count >= 4, JSON.stringify({ t: A.total_notifications, db: dbTotal.n, today: A.today_count, trend: A.daily_trend?.length }));
const rec = await admin.call("/notifications/recent");
check(6, "Recent activity returns the latest ten", rec.status === 200 && rec.data.data.notifications.length === 10 && rec.data.data.total === dbTotal.n, `n=${rec.data?.data?.notifications?.length}`);
const alr = await admin.call("/admin/alerts");
const alerts = alr.data?.data?.alerts ?? [];
const dbOpen = (await pool.query(`SELECT (SELECT count(*) FROM appointments WHERE status IN ('approved','pending') AND appointment_date >= (now() AT TIME ZONE 'Asia/Manila')::date) + (SELECT count(*) FROM document_requests WHERE status IN ('in_progress','approved','pending')) + (SELECT count(*) FROM complaints WHERE status IN ('received','pending')) + (SELECT count(*) FROM face_verification_logs WHERE verification_status IN ('pending','under_review')) AS n`)).rows[0].n;
const shapeOk = alr.status === 200 && alerts.length <= 30 && /^[a-f0-9]{64}$/.test(alr.data.data.snapshot) && alerts.every((a: any) => ["appointment", "document", "complaint", "verification"].includes(a.type) && Number.isInteger(a.id) && typeof a.destination === "string" && a.destination.startsWith("/") && typeof a.read === "boolean" && a.title.length <= 100 && a.message.length <= 200 && (a.age_seconds === null || a.age_seconds >= 0));
check(18, "Admin alert feed matches the bell's contract and its unread count equals open work in Neon", shapeOk && alr.data.data.unread_count === Number(dbOpen), `unread=${alr.data?.data?.unread_count} db=${dbOpen}`);
const one = alerts.find((a: any) => !a.read);
const markOne = await admin.call("/admin/alerts/read", { type: one.type, id: one.id });
const alr2 = await admin.call("/admin/alerts");
check(18, "Marking one alert read lowers the unread count by one", markOne.status === 200 && alr2.data.data.unread_count === alr.data.data.unread_count - 1, `${alr.data?.data?.unread_count} -> ${alr2.data?.data?.unread_count}`);
const staleAll = await admin.call("/admin/alerts/read", { all: true, snapshot: alr.data.data.snapshot });
check(18, "Mark-all with an out-of-date snapshot is refused (409), so unseen alerts are not acknowledged", staleAll.status === 409, `status ${staleAll.status}`);
const okAll = await admin.call("/admin/alerts/read", { all: true, snapshot: alr2.data.data.snapshot });
const alr3 = await admin.call("/admin/alerts");
check(18, "Mark-all with the current snapshot clears the unread count", okAll.status === 200 && alr3.data.data.unread_count === 0, `unread=${alr3.data?.data?.unread_count}`);

// ===== 18. Dashboard totals beyond the first 100 ================================================
const marker = `SYNTHETIC-BULK-${stamp}`;
await pool.query(`INSERT INTO complaints (user_id, resident_id, request_source, created_by, category, complaint_text, status)
  SELECT $1::int, NULL, 'online', $1::int, 'Others', $2::text || ' ' || g, 'received' FROM generate_series(1, 105) g`, [r4.userId, marker]);
const dbComplaints = (await pool.query(`SELECT count(*)::int n FROM complaints`)).rows[0].n as number;
const firstPage = await admin.call("/complaints?page_size=100");
const walk = async (path: string, key = "items") => {
  const api = { get: (p: string, o: any) => admin.call(`${p}?page=${o.params.page}&page_size=${o.params.page_size}`).then((r) => ({ data: r.data })) };
  const res: any = await fetchAllPages(api, path, key);
  return res.data.data[key] as any[];
};
const wc = await walk("/complaints"), wd2 = await walk("/documents"), wa = await walk("/appointments"), wr = await walk("/residents", "residents");
const dbDocs = (await pool.query(`SELECT count(*)::int n FROM document_requests`)).rows[0].n, dbAppts = (await pool.query(`SELECT count(*)::int n FROM appointments`)).rows[0].n, dbRes = (await pool.query(`SELECT count(*)::int n FROM residents`)).rows[0].n;
check(18, "A single first page is capped at 100 (the old dashboard undercounted)", firstPage.data.data.items.length === 100 && dbComplaints > 100, `first page=${firstPage.data?.data?.items?.length} db=${dbComplaints}`);
check(18, "The dashboard's page-walk returns every complaint, with counts equal to Neon", wc.length === dbComplaints && new Set(wc.map((c) => c.id)).size === dbComplaints && firstPage.data.data.total === dbComplaints && Object.values(firstPage.data.data.counts).reduce((a: number, b: any) => a + Number(b), 0) === dbComplaints, `walk=${wc.length} db=${dbComplaints}`);
check(18, "Document, appointment and resident totals are complete too", wd2.length === dbDocs && wa.length === dbAppts && wr.length === dbRes, `docs ${wd2.length}/${dbDocs}, appts ${wa.length}/${dbAppts}, residents ${wr.length}/${dbRes}`);
await pool.query(`DELETE FROM complaints WHERE complaint_text LIKE $1`, [marker + "%"]);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
if (failed.length) { console.log("FAILED:\n" + failed.map((f) => ` - [${f.n}] ${f.scenario}`).join("\n")); process.exit(1); }
