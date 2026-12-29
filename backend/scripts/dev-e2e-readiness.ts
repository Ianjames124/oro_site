// Targeted functional-readiness checks (Stage 1, Step 7), run in-process against the oroconnect-development
// Neon branch ONLY. Nothing is emailed (NODE_ENV=test routes OTP mail to an in-memory sink, .invalid addresses).
// Covers: resident profile (ORO-024), masterlist paging, activity-log contract (ORO-023), walk-in complaint
// evidence access, list totals used by the dashboard, and that automatic approval is still OFF.
//
//   $env:NODE_ENV='test'; $env:MAIL_PROVIDER='none'; $env:OTP_MAX_REQUESTS='200'
//   node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-readiness.ts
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
const verificationService = await import("../src/services/verificationService.ts");
// The exact validator the mobile app applies to /resident/profile/:id, loaded from the app source.
// (non-literal specifier: the mobile tree is outside the backend TypeScript project)
const mobileValidator = "../../mobile/src/utils/profileWorkflow.ts";
const { ownedProfileBundle } = (await import(mobileValidator)) as { ownedProfileBundle: (value: unknown, userId: number) => unknown };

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

// -- synthetic admin -------------------------------------------------------------------
const adminEmail = addr("rdy-admin");
const ADMIN_NAME = `Synthetic Readiness Admin ${stamp}`;
await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ($3,$1,'09170000012',$2,'admin','verified')`, [adminEmail, await hashPassword(password), ADMIN_NAME]);
const admin = client();
const al = await login(admin, adminEmail, password, true);
check(0, "Synthetic admin signs in", al.status === 200 && admin.hasSession(), `status ${al.status}`);

async function registerPending(label: string) {
  const c = client(), email = addr(label);
  await c.boot();
  const issue = await c.call("/register/email-otp/request", { email });
  const b = issue.data?.data;
  const bind = { registration_challenge_id: String(b.registration_challenge_id), registration_attempt_id: b.registration_attempt_id };
  await c.call("/register/email-otp/verify", { email, otp: mail.get(email), ...bind });
  const f = new FormData();
  const first = `SyntheticRdy${stamp}${label}`;
  const fields: Record<string, string> = { name: `${first} Test`, first_name: first, middle_name: "", last_name: "Test", suffix: "", email, phone_number: "09171234567", password,
    id_type: "national_id", id_number: "SYN-RDY", birthdate: "1990-01-01", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC address", purok: "Purok Test", ...bind };
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append("government_id", new File([PNG], "id.png", { type: "image/png" }));
  const reg = await c.call("/register", undefined, f);
  const u = (await pool.query(`SELECT id FROM users WHERE email=$1`, [email])).rows[0];
  const log = u ? (await pool.query(`SELECT id FROM face_verification_logs WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [u.id])).rows[0] : null;
  return { email, userId: u?.id as number, logId: log?.id as number, regStatus: reg.status };
}
async function approvedResident(label: string) {
  const r = await registerPending(label);
  const begin = await admin.call("/face/review/begin", { verification_log_id: r.logId });
  const d = await admin.call("/face/review/approve", { verification_log_id: r.logId, expected_status: begin.status === 200 ? "under_review" : "pending", create_resident: true });
  const c = client();
  const l = await login(c, r.email);
  return { ...r, c, ok: r.regStatus === 201 && d.status === 200 && l.status === 200 };
}

const r1 = await approvedResident("a");
const r2 = await approvedResident("b");
check(0, "Two synthetic residents registered, approved by staff and signed in", r1.ok && r2.ok, `${r1.ok},${r2.ok}`);

// ===== 0. Automatic approval stays OFF unless a policy decision enables it ===================
const pendingFresh = await registerPending("autooff");
const pendingUser = (await pool.query(`SELECT verification_status FROM users WHERE id=$1`, [pendingFresh.userId])).rows[0];
const pendingLog = (await pool.query(`SELECT verification_status FROM face_verification_logs WHERE id=$1`, [pendingFresh.logId])).rows[0];
check(1, "A new registration is NOT approved automatically (no independent identity assurance exists)",
  verificationService.AUTOMATIC_APPROVAL_ENABLED === false && pendingUser.verification_status === "pending" && pendingLog.verification_status === "pending",
  `flag=${verificationService.AUTOMATIC_APPROVAL_ENABLED} user=${pendingUser.verification_status} log=${pendingLog.verification_status}`);

// ===== 2. Resident profile (ORO-024) ==========================================================
const own = await r1.c.call(`/resident/profile/${r1.userId}`);
const bundle = ownedProfileBundle(own.data?.data, r1.userId);
check(2, "Own profile loads and passes the mobile app's ownership validator", own.status === 200 && bundle !== null, `status ${own.status} user.id=${own.data?.data?.user?.id}`);
const flat = JSON.stringify(own.data?.data ?? {});
check(2, "The own-profile bundle carries the resident record, assurance and timeline",
  own.data?.data?.resident?.id > 0 && own.data.data.identity_assurance === "full" && Array.isArray(own.data.data.timeline) && own.data.data.timeline.length >= 1 && own.data.data.user.email === r1.email,
  `resident=${own.data?.data?.resident?.id} assurance=${own.data?.data?.identity_assurance} timeline=${own.data?.data?.timeline?.length}`);
check(2, "No edit token, storage key, password or other account's data is exposed", !/update_token|face_image|record_source|"password"|auth_version/.test(flat) && !flat.includes(r2.email), "checked response body");
const ownNoId = await r1.c.call("/resident/profile");
check(2, "GET /resident/profile (no id) also returns the owned bundle", ownedProfileBundle(ownNoId.data?.data, r1.userId) !== null, `status ${ownNoId.status}`);
const foreign = await r1.c.call(`/resident/profile/${r2.userId}`);
check(2, "A resident cannot read another resident's profile", foreign.status === 403, `status ${foreign.status}`);
const anon = await client().call(`/resident/profile/${r1.userId}`);
check(2, "A signed-out caller cannot read a profile", anon.status === 401, `status ${anon.status}`);
const adm = await admin.call(`/resident/profile/${r1.userId}`);
check(2, "An administrator may read a resident's profile", adm.status === 200 && adm.data?.data?.resident !== undefined, `status ${adm.status}`);
const pend = client(); const pendLogin = await login(pend, pendingFresh.email);
const pendProf = await pend.call(`/resident/profile/${pendingFresh.userId}`);
check(2, "A pending applicant gets a valid own bundle with no resident record and assurance 'restricted'",
  ownedProfileBundle(pendProf.data?.data, pendingFresh.userId) !== null && pendProf.data.data.resident === null && pendProf.data.data.identity_assurance === "restricted",
  `login ${pendLogin.status} profile ${pendProf.status} resident=${JSON.stringify(pendProf.data?.data?.resident)} assurance=${pendProf.data?.data?.identity_assurance}`);

// -- updates
const upd = await r1.c.call("/profile/update", { name: "Synthetic Renamed Resident", phone_number: "0918 765 4321" });
const reread = await r1.c.call(`/resident/profile/${r1.userId}`);
const dbUser = (await pool.query(`SELECT name, phone_number FROM users WHERE id=$1`, [r1.userId])).rows[0];
check(2, "Profile update saves the name and phone in Neon and the profile reflects it",
  upd.status === 200 && dbUser.name === "Synthetic Renamed Resident" && dbUser.phone_number === "09187654321" && reread.data?.data?.user?.name === "Synthetic Renamed Resident",
  `status ${upd.status} db=${dbUser.name}/${dbUser.phone_number}`);
const updBad = await r1.c.call("/profile/update", { phone_number: "12345" });
const updEmpty = await r1.c.call("/profile/update", {});
check(2, "Invalid phone numbers and empty updates are refused", updBad.status === 422 && updEmpty.status === 422, `${updBad.status}/${updEmpty.status}`);
const officialNameUnchanged = (await pool.query(`SELECT first_name FROM residents WHERE user_id=$1`, [r1.userId])).rows[0].first_name;
check(2, "Editing the account name does not rewrite the official resident record", officialNameUnchanged.startsWith("SyntheticRdy"), `first_name=${officialNameUnchanged}`);

// -- photo
const form = new FormData();
form.append("photo", new File([PNG as unknown as BlobPart], "profile.png", { type: "image/png" }));
const up = await r1.c.call("/profile/photo", undefined, form);
const photoKey = up.data?.data?.profile_photo;
check(2, "Photo upload returns the photo reference the mobile app stores (ORO-024)", up.status === 200 && typeof photoKey === "string" && photoKey.length > 5 && up.data.data.has_profile_photo === true, `status ${up.status} ref=${typeof photoKey}`);
const pic = await r1.c.call("/profile/photo");
check(2, "The photo is served only through the authenticated endpoint", pic.status === 200 && /^image\//.test(pic.data?.type ?? ""), `status ${pic.status} ${pic.data?.type}`);
const afterUp = await r1.c.call(`/resident/profile/${r1.userId}`);
check(2, "The refetched profile shows the photo reference", afterUp.data?.data?.user?.profile_photo === photoKey, `ref match=${afterUp.data?.data?.user?.profile_photo === photoKey}`);
const otherPic = await r2.c.call(`/profile/photo?user_id=${r1.userId}`);
const anonPic = await client().call("/profile/photo");
check(2, "Another resident and a signed-out caller cannot read this photo", otherPic.status === 403 && anonPic.status === 401, `${otherPic.status}/${anonPic.status}`);
const rm = await r1.c.call("/profile/photo/remove", {});
const gone = await r1.c.call("/profile/photo");
check(2, "Removing the photo returns a null reference and the photo is gone", rm.status === 200 && rm.data?.data?.profile_photo === null && gone.status === 404, `${rm.status}/${gone.status}`);

// ===== 3. Masterlist paging ===================================================================
const dbTotal = (await pool.query(`SELECT count(*)::int n FROM residents`)).rows[0].n as number;
const p1 = await admin.call("/residents?page=1&page_size=100");
const total = p1.data?.data?.total as number;
const seen = new Set<number>();
let pages = 0, collected = 0;
for (let page = 1; page <= 500; page++) {
  const r = page === 1 ? p1 : await admin.call(`/residents?page=${page}&page_size=100`);
  const list: any[] = r.data?.data?.residents ?? [];
  if (list.length === 0) break;
  pages++; collected += list.length; list.forEach((x) => seen.add(x.id));
  if (collected >= total) break;
}
check(3, "Reading every masterlist page returns the whole list with no gaps or duplicates", p1.status === 200 && collected === total && seen.size === total, `total=${total} collected=${collected} unique=${seen.size} pages=${pages} (table rows incl. demo=${dbTotal})`);
const def = await admin.call("/residents");
check(3, "The default page is 20 rows and still reports the full total (why the screen must walk every page)", def.data?.data?.residents?.length === Math.min(20, total) && def.data.data.total === total, `rows=${def.data?.data?.residents?.length} total=${def.data?.data?.total}`);
const tooBig = await admin.call("/residents?page_size=101");
const beyond = await admin.call(`/residents?page=${Math.ceil(total / 100) + 5}&page_size=100`);
check(3, "An oversized page is refused and a page past the end is empty with the same total", tooBig.status === 422 && beyond.status === 200 && beyond.data.data.residents.length === 0 && beyond.data.data.total === total, `${tooBig.status}/${beyond.status}`);
const srch = await admin.call(`/residents?search=SyntheticRdy${stamp}a`);
check(3, "Search narrows the list and the total follows it", srch.status === 200 && srch.data.data.total === 1 && srch.data.data.residents[0]?.user_id === r1.userId, `total=${srch.data?.data?.total}`);
const resNo = await r1.c.call("/residents");
check(3, "Residents cannot list the masterlist", resNo.status === 403, `status ${resNo.status}`);

// ===== 4. Activity log contract (ORO-023) ====================================================
const lg = await admin.call("/admin/activity-logs?page=1&limit=20");
const items: any[] = lg.data?.data?.items ?? [];
const it = items[0];
check(4, "Activity list returns mapped items the admin screen can render",
  lg.status === 200 && items.length > 0 && typeof it.id === "number" && typeof it.action === "string" && typeof it.module === "string" && typeof it.description === "string" && ["recorded", "denied"].includes(it.result) && typeof it.created_at === "string" && "actor" in it && typeof it.metadata === "object",
  `status ${lg.status} n=${items.length} first=${JSON.stringify(it && { id: it.id, action: it.action, module: it.module, actor: it.actor?.name })}`);
const pg = lg.data?.data?.pagination;
check(4, "Pagination is {page, limit, total, pages} and consistent", pg?.page === 1 && pg.limit === 20 && pg.total === lg.data.data.total && pg.pages === Math.max(1, Math.ceil(pg.total / 20)), JSON.stringify(pg));
const byActor = await admin.call(`/admin/activity-logs?search=${encodeURIComponent(ADMIN_NAME)}&limit=100`);
check(4, "Search by administrator name finds that administrator's entries", byActor.status === 200 && byActor.data.data.items.length > 0 && byActor.data.data.items.every((x: any) => x.actor?.name === ADMIN_NAME), `n=${byActor.data?.data?.items?.length}`);
const byMod = await admin.call("/admin/activity-logs?module=verification&limit=100");
check(4, "Module filter returns only that module", byMod.status === 200 && byMod.data.data.items.length > 0 && byMod.data.data.items.every((x: any) => x.module === "verification"), `n=${byMod.data?.data?.items?.length}`);
const byAct = await admin.call("/admin/activity-logs?action=verification_approved&limit=100");
check(4, "Action filter returns only that action", byAct.status === 200 && byAct.data.data.items.length >= 2 && byAct.data.data.items.every((x: any) => x.action === "verification_approved"), `n=${byAct.data?.data?.items?.length}`);
const byActorId = await admin.call(`/admin/activity-logs?actor_id=${(await pool.query(`SELECT id FROM users WHERE email=$1`, [adminEmail])).rows[0].id}&limit=100`);
check(4, "Administrator-ID filter works", byActorId.status === 200 && byActorId.data.data.items.length > 0 && byActorId.data.data.items.every((x: any) => x.actor?.name === ADMIN_NAME), `n=${byActorId.data?.data?.items?.length}`);
const manilaToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
const dbToday = (await pool.query(`SELECT to_char(now() AT TIME ZONE 'Asia/Manila','YYYY-MM-DD') AS d`)).rows[0].d as string;
const dayRange = await admin.call(`/admin/activity-logs?date_from=${dbToday}&date_to=${dbToday}&limit=100`);
const past = await admin.call("/admin/activity-logs?date_from=2000-01-01&date_to=2000-01-02");
check(4, "Date filters include today's entries and exclude old ranges", dayRange.status === 200 && dayRange.data.data.items.length > 0 && past.data?.data?.total === 0, `today(db)=${dbToday} pc=${manilaToday} n=${dayRange.data?.data?.items?.length} past=${past.data?.data?.total}`);
const sm = await admin.call("/admin/activity-logs/summary");
const s = sm.data?.data?.summary;
check(4, "Summary is {total, today, last_seven_days} with consistent numbers", sm.status === 200 && [s?.total, s?.today, s?.last_seven_days].every((v) => Number.isInteger(v)) && s.total >= s.last_seven_days && s.last_seven_days >= s.today && s.today > 0, JSON.stringify(s));
const one = await admin.call(`/admin/activity-logs/${it.id}`);
check(4, "Detail returns the entry under `item`", one.status === 200 && one.data?.data?.item?.id === it.id, `status ${one.status}`);
const missing = await admin.call("/admin/activity-logs/999999999");
check(4, "A missing entry is a 404", missing.status === 404, `status ${missing.status}`);
const metaKeys = items.flatMap((x) => Object.keys(x.metadata));
check(4, "Metadata exposes no hash, key, token or secret fields (and only plain values)", !metaKeys.some((k) => /hash|token|secret|password|otp|key|path|sha/i.test(k)) && items.every((x) => Object.values(x.metadata).every((v) => ["string", "number", "boolean"].includes(typeof v))), `keys=${[...new Set(metaKeys)].join(",")}`);
const badMod = await admin.call("/admin/activity-logs?module=nonsense");
const resLog = await r1.c.call("/admin/activity-logs");
const anonLog = await client().call("/admin/activity-logs");
check(4, "Unknown modules are refused; residents and signed-out callers cannot read the log", badMod.status === 422 && resLog.status === 403 && anonLog.status === 401, `${badMod.status}/${resLog.status}/${anonLog.status}`);

// ===== 5. Walk-in complaint evidence ==========================================================
const wf = new FormData();
for (const [k, v] of Object.entries({ user_id: String(r1.userId), category: "Infrastructure", subject: "Pothole", complaint_text: "SYNTHETIC walk-in: pothole near Purok Test." })) wf.append(k, v);
wf.append("image", new File([PNG as unknown as BlobPart], "evidence.png", { type: "image/png" }));
const wi = await admin.call("/admin/complaint/create", undefined, wf);
const wc = wi.data?.data?.complaint;
check(5, "Staff files a walk-in complaint with a photo for the resident", wi.status === 201 && wc?.request_source === "walk_in" && wc.user_id === r1.userId && !!wc.image, `status ${wi.status}`);
const own1 = await r1.c.call(`/complaint/image/${wc?.id}`);
const adm1 = await admin.call(`/complaint/image/${wc?.id}`);
const oth1 = await r2.c.call(`/complaint/image/${wc?.id}`);
const anon1 = await client().call(`/complaint/image/${wc?.id}`);
check(5, "The resident and staff can open the walk-in evidence; another resident and a signed-out caller cannot",
  own1.status === 200 && /^image\//.test(own1.data?.type ?? "") && adm1.status === 200 && [403, 404].includes(oth1.status) && anon1.status === 401, `own=${own1.status} admin=${adm1.status} other=${oth1.status} anon=${anon1.status}`);
const ownList = await r1.c.call("/complaint/mine");
check(5, "The walk-in complaint appears in the resident's own list with the protected image path", ownList.data?.data?.complaints?.some((x: any) => x.id === wc?.id && x.image === `complaint/image/${wc.id}`), `n=${ownList.data?.data?.complaints?.length}`);

// ===== 6. Totals the dashboard relies on ======================================================
const dbc = async (sql: string) => (await pool.query(sql)).rows[0].n as number;
const [docs, apps, cmps] = [await admin.call("/documents?page=1&page_size=1"), await admin.call("/appointments?page=1&page_size=1"), await admin.call("/complaints?page=1&page_size=1")];
const [dDocs, dApps, dCmps] = [await dbc("SELECT count(*)::int n FROM document_requests"), await dbc("SELECT count(*)::int n FROM appointments"), await dbc("SELECT count(*)::int n FROM complaints")];
check(6, "Admin list totals equal the database counts the dashboard summarises", docs.data?.data?.total === dDocs && apps.data?.data?.total === dApps && cmps.data?.data?.total === dCmps,
  `documents ${docs.data?.data?.total}/${dDocs} appointments ${apps.data?.data?.total}/${dApps} complaints ${cmps.data?.data?.total}/${dCmps}`);

// ===== 7. Read state is persisted across sessions =============================================
const nl = await r1.c.call("/notifications/my?limit=50");
const first = nl.data?.data?.notifications?.[0];
const mark = first ? await r1.c.call(`/notifications/my/${first.id}/read`, {}) : null;
const again = client(); await login(again, r1.email);
const uc = await again.call("/notifications/my/unread-count");
const dbUnread = await dbc(`SELECT count(*)::int n FROM user_notifications WHERE user_id=${r1.userId} AND read_at IS NULL`);
check(7, "Read state persists to a brand-new session and the badge count equals Neon's unread rows",
  !!first && mark?.status === 200 && uc.status === 200 && uc.data?.data?.unread_count === dbUnread && (nl.data.data.notifications.filter((n: any) => !n.read).length - 1) === dbUnread,
  `badge=${uc.data?.data?.unread_count} db=${dbUnread}`);

// ===== 8. Adding a masterlist record (shares its validation with the CSV importer) ==============
const newRes = { first_name: `SyntheticAdd${stamp}`, last_name: "Created", address: "SYNTHETIC address, Barangay 34", purok: "Purok Test", birthdate: "1991-05-06" };
const add1 = await admin.call("/admin/resident/create", newRes);
const add2 = await admin.call("/admin/resident/create", newRes);
const add3 = await admin.call("/admin/resident/create", { ...newRes, first_name: `SyntheticAddB${stamp}`, purok: "" });
const add4 = await admin.call("/admin/resident/create", { ...newRes, first_name: `SyntheticAddC${stamp}`, birthdate: "2999-01-01" });
const add5 = await r1.c.call("/admin/resident/create", { ...newRes, first_name: `SyntheticAddD${stamp}` });
check(8, "Adding a resident works; an identical name returns a duplicate warning; invalid input and non-admins are refused",
  add1.status === 201 && add2.data?.data?.duplicate_warning === true && add2.status !== 201 && add3.status === 422 && add4.status === 422 && add5.status === 403,
  `${add1.status}/${add2.status}/${add3.status}/${add4.status}/${add5.status}`);
const addedCount = (await pool.query(`SELECT count(*)::int n FROM residents WHERE first_name LIKE 'SyntheticAdd%${stamp}' OR first_name = 'SyntheticAdd${stamp}'`)).rows[0].n;
check(8, "Exactly one record was stored and it is an official, unlinked admin entry", addedCount === 1, `rows=${addedCount}`);
await pool.query(`DELETE FROM residents WHERE first_name LIKE 'SyntheticAdd%' AND user_id IS NULL AND record_source = 'admin_entry' AND last_name = 'Created' AND first_name LIKE '%${stamp}'`);

// ===== 9. Masterlist status change and edit from a list row (regression: list-row token + history SQL) ==
{
  const first = `SyntheticStatus${stamp}`;
  const created = await admin.call("/admin/resident/create", { first_name: first, last_name: "Created", address: "SYNTHETIC address, Barangay 34", purok: "Purok Test" });
  const rid = created.data?.data?.resident?.id as number;
  const listRow = async () => (await admin.call(`/residents?search=${first}`)).data?.data?.residents?.[0];
  let row = await listRow();
  const toInactive = await admin.call("/admin/resident/status", { id: rid, masterlist_status: "inactive", reason: "synthetic status test", update_token: row?.update_token });
  row = await listRow();
  const edit = await admin.call("/admin/resident/update", { id: rid, update_token: row?.update_token, occupation: "Synthetic" });
  const stale = await admin.call("/admin/resident/status", { id: rid, masterlist_status: "active", reason: "stale token", update_token: row?.update_token });
  const hist = (await pool.query(`SELECT count(*)::int n FROM resident_field_history WHERE resident_id = $1`, [rid])).rows[0].n;
  check(9, "Status change and edit work with the token from the Residents list; a stale token is refused; history recorded",
    created.status === 201 && toInactive.status === 200 && toInactive.data?.data?.resident?.masterlist_status === "inactive" && edit.status === 200 && stale.status === 409 && hist === 2,
    `${created.status}/${toInactive.status}/${edit.status}/${stale.status} history=${hist}`);
  await pool.query(`DELETE FROM residents WHERE id = $1 AND user_id IS NULL AND record_source = 'admin_entry' AND first_name = $2`, [rid, first]);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
if (failed.length) { console.log("FAILED:\n" + failed.map((f) => ` - [${f.n}] ${f.scenario}`).join("\n")); process.exit(1); }
