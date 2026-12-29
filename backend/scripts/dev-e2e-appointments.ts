// End-to-end appointment scenarios, run in-process against a DISPOSABLE, marked Neon test branch ONLY.
// Nothing is emailed (NODE_ENV=test routes OTP mail to an in-memory sink, .invalid addresses only).
// Every row it creates is clearly synthetic.
//
//   NODE_ENV=test MAIL_PROVIDER=none OTP_MAX_REQUESTS=200 \
//     node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-appointments.ts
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
const rejd = await registerPending("rejected"); await decide("reject", rejd.logId); const rc = client(); const rl = await login(rc, rejd.email);

// -- official ------------------------------------------------------------------------
const off = await admin.call("/admin/officials/create", { full_name: `SYNTHETIC Official ${stamp}`, position: "Test Secretary", is_active: true, appointment_eligible: true });
const officialId: number = off.data?.data?.official?.id ?? off.data?.data?.id;
const offList = await r1.c.call("/appointment/officials");
check(2, "Resident can list appointment-eligible officials", offList.status === 200 && offList.data?.data?.officials?.some((o: any) => o.id === officialId), `status ${offList.status}, officialId=${officialId}, create=${off.status}`);

// -- dates: far-future, unique per run, never a Sunday -----------------------------------
function ymd(d: Date) { return d.toISOString().slice(0, 10); }
let seed = parseInt(stamp, 36) % 2000;
// Dates earlier runs touched (saved hours, closed-day notices, bookings) are never reused, so a run cannot collide with leftovers.
const usedDates = new Set<string>((await pool.query(
  `SELECT date::text d FROM appointment_settings UNION SELECT date::text FROM appointment_announcements UNION SELECT appointment_date::text FROM appointments`)).rows.map((r) => r.d));
function freshDate(): string {
  for (;;) {
    const d = new Date(Date.UTC(2031, 0, 1 + seed)); seed += 3;
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) {
      const s = ymd(d); const next = new Date(d.getTime() + 86400000); const after = new Date(d.getTime() + 2 * 86400000);
      if (next.getUTCDay() !== 0 && after.getUTCDay() !== 0 && !usedDates.has(s) && !usedDates.has(ymd(next)) && !usedDates.has(ymd(after))) return s;
    }
  }
}
const book = (r: { c: Client; userId: number }, date: string, reason: string, extra: Record<string, unknown> = {}) =>
  r.c.call("/appointment/create", { user_id: r.userId, date, reason, official_id: officialId, ...extra });
const appt = (res: any) => res.data?.data?.appointment;

// ===== 1/2. Create + automatic time assignment ======================================
const D1 = freshDate();
const av = await r1.c.call(`/appointment/availability?date=${D1}`);
check(3, "Availability lists 18 default slots (08:00-17:00, 30 min), all free", av.status === 200 && av.data.data.slots.length === 18 && av.data.data.available_count === 18 && av.data.data.auto_assign === true, `status ${av.status}, slots=${av.data?.data?.slots?.length}`);
const b1 = await book(r1, D1, "SYNTHETIC first booking");
check(1, "Resident books with only a date: saved as confirmed with no administrator approval, time auto-assigned", b1.status === 201 && appt(b1)?.status === "approved" && appt(b1)?.appointment_date === D1 && appt(b1)?.start_time === "08:00:00" && appt(b1)?.end_time === "08:30:00", `status ${b1.status}, ${appt(b1)?.appointment_date} ${appt(b1)?.start_time}-${appt(b1)?.end_time}`);
const row1 = (await pool.query(`SELECT id, status, start_time::text st FROM appointments WHERE id=$1`, [appt(b1)?.id])).rows[0];
check(1, "Appointment is stored in the Neon database", row1?.status === "approved" && row1.st === "08:00:00", JSON.stringify(row1));
const n1 = await r1.c.call("/notifications/my");
check(11, "Resident receives an immediate confirmation notification with the assigned time", n1.status === 200 && n1.data.data.notifications.some((n: any) => /08:00/.test(n.message) && /Appointment confirmed/.test(n.title) && /confirmed/i.test(n.message) && !/awaiting approval/i.test(n.message)), `status ${n1.status}, titles=${n1.data?.data?.notifications?.map((n: any) => n.title).join("|")}`);
const av2 = await r2.c.call(`/appointment/availability?date=${D1}`);
check(3, "Availability now reports the booked slot as taken", av2.data.data.available_count === 17 && av2.data.data.slots[0].available === false, `available=${av2.data?.data?.available_count}`);

// ===== 3. Several residents, same date: distinct times, no double booking ===============
const b2 = await book(r2, D1, "SYNTHETIC second booking"), b3 = await book(r3, D1, "SYNTHETIC third booking");
check(3, "Second and third residents get the next free times on the same date", appt(b2)?.start_time === "08:30:00" && appt(b3)?.start_time === "09:00:00", `${appt(b2)?.start_time}, ${appt(b3)?.start_time}`);

// concurrent submit on a fresh date
const D2 = freshDate();
const conc = await Promise.all([r1, r2, r3, r4].map((r, i) => book(r, D2, `SYNTHETIC concurrent ${i}`)));
const times = conc.map((x) => `${appt(x)?.appointment_date} ${appt(x)?.start_time}`);
check(3, "Four simultaneous bookings on one date all succeed with four different times", conc.every((x) => x.status === 201) && new Set(times).size === 4, `statuses=${conc.map((x) => x.status).join(",")} times=${times.join(" | ")}`);
const dup = await pool.query(`SELECT appointment_date, start_time, count(*) FROM appointments WHERE status IN ('pending','approved','completed') GROUP BY 1,2 HAVING count(*) > 1`);
check(3, "No two live appointments in the database share a date and time", dup.rowCount === 0, `duplicates=${dup.rowCount}`);

// ===== 4. Fully booked date rolls forward; admin hours setting =========================
const D3 = freshDate();
const hrs = await admin.call("/appointment/settings/update", { date: D3, start_working_time: "08:00", end_working_time: "09:00" });
check(4, "Admin sets short working hours for a date (2 slots)", hrs.status === 200, `status ${hrs.status}`);
const f1 = await book(r1, D3, "SYNTHETIC full-1"), f2 = await book(r2, D3, "SYNTHETIC full-2"), f3 = await book(r3, D3, "SYNTHETIC full-3");
const avFull = await r4.c.call(`/appointment/availability?date=${D3}`);
check(4, "A fully booked date reports zero available slots", avFull.data?.data?.available_count === 0, `available=${avFull.data?.data?.available_count}`);
check(4, "Third booking on a full date is placed on the next open day and the response says so", f1.status === 201 && f2.status === 201 && f3.status === 201 && appt(f3)?.appointment_date > D3 && /next open slot/i.test(f3.data?.message ?? ""), `f3 date=${appt(f3)?.appointment_date}, msg="${f3.data?.message}"`);
const widen = await admin.call("/appointment/settings/update", { date: D3, start_working_time: "08:30", end_working_time: "09:00" });
check(4, "Admin cannot shrink hours so that an existing appointment is stranded", widen.status === 409, `status ${widen.status}`);

// closed day
const D4 = freshDate();
const ann = await admin.call("/appointment/announcement/create", { date: D4, message: "SYNTHETIC closed for training", type: "unavailable" });
const avClosed = await r1.c.call(`/appointment/availability?date=${D4}`);
const bc = await book(r4, D4, "SYNTHETIC closed day");
check(5, "An 'unavailable' notice closes the day and bookings roll to the next open day", ann.status === 201 && avClosed.data?.data?.settings?.is_unavailable === true && avClosed.data?.data?.available_count === 0 && appt(bc)?.appointment_date > D4, `notice ${ann.status}, closed=${avClosed.data?.data?.settings?.is_unavailable}, booked on ${appt(bc)?.appointment_date}`);

// invalid dates
const past = await book(r1, "2020-01-06", "SYNTHETIC past"), sun = await book(r1, "2031-01-05", "SYNTHETIC sunday"),
  bad = await book(r1, "not-a-date", "SYNTHETIC bad"), noReason = await book(r1, D1, "   "), noOfficial = await r1.c.call("/appointment/create", { user_id: r1.userId, date: D1, reason: "x" });
check(5, "Past, Sunday, malformed date, blank reason and missing official are refused", [past, sun, bad, noReason, noOfficial].every((x) => x.status === 422), [past, sun, bad, noReason, noOfficial].map((x) => x.status).join(","));
const avPast = await r1.c.call(`/appointment/availability?date=2020-01-06`);
check(5, "Availability for a past date has no bookable slots", avPast.status === 200 ? avPast.data.data.available_count === 0 : avPast.status === 422, `status ${avPast.status}, available=${avPast.data?.data?.available_count}`);
const other = await r1.c.call("/appointment/create", { user_id: r2.userId, date: D1, reason: "SYNTHETIC for another account", official_id: officialId });
check(5, "A resident cannot book on behalf of another account", other.status === 403, `status ${other.status}`);
const retryKey = randomBytes(8).toString("hex"), D5 = freshDate();
const k1 = await book(r4, D5, "SYNTHETIC keyed", { request_key: retryKey }), k2 = await book(r4, D5, "SYNTHETIC keyed", { request_key: retryKey });
check(5, "Re-sending the same booking (retry) returns the same appointment, not a second one", appt(k1)?.id === appt(k2)?.id && k2.data?.data?.replayed === true, `ids ${appt(k1)?.id}/${appt(k2)?.id}`);

// ===== 6. History and details ======================================================
const hist = await r1.c.call(`/appointment/user/${r1.userId}`);
check(6, "Resident history lists own appointments with date, time, status, official", hist.status === 200 && hist.data.data.appointments.length >= 3 && hist.data.data.appointments.every((a: any) => a.user_id === r1.userId && a.start_time && a.status) && hist.data.data.appointments.some((a: any) => a.official_name_snapshot), `status ${hist.status}, count=${hist.data?.data?.appointments?.length}`);
const peek = await r2.c.call(`/appointment/user/${r1.userId}`);
check(6, "A resident cannot read another resident's appointment history", peek.status === 403, `status ${peek.status}`);

// ===== 7. Admin listing and filters ====================================================
const list = await admin.call(`/appointments?page=1&page_size=50&from=${D1}&to=${D1}`);
const onD1 = list.data?.data?.items ?? [];
check(7, "Admin lists appointments (date filter) with resident name/email, date, assigned time", list.status === 200 && onD1.length === 3 && onD1.every((a: any) => a.user_name && a.user_email && a.start_time), `status ${list.status}, count=${onD1.length}, total=${list.data?.data?.total}`);
const bySearch = await admin.call(`/appointments?search=${encodeURIComponent(r2.email)}&page_size=50`);
check(7, "Admin search by resident email finds only that resident's appointments", bySearch.status === 200 && bySearch.data.data.items.length >= 1 && bySearch.data.data.items.every((a: any) => a.user_email === r2.email), `status ${bySearch.status}, hits=${bySearch.data?.data?.items?.length}`);
const byStatus = await admin.call(`/appointments?status=approved&from=${D1}&to=${D1}`);
check(7, "Admin status filter works (confirmed appointments)", byStatus.status === 200 && byStatus.data.data.items.length >= 1 && byStatus.data.data.items.every((a: any) => a.status === "approved"), `status ${byStatus.status}`);
const resAdmin = await admin.call(`/appointments?status=approved&page=1&page_size=5`);
check(7, "Admin list honours pagination size", resAdmin.status === 200 && resAdmin.data.data.items.length <= 5, `returned ${resAdmin.data?.data?.items?.length}`);
const deny = await r1.c.call("/appointments");
check(10, "Residents cannot use the admin appointment list", deny.status === 401 || deny.status === 403, `status ${deny.status}`);

// ===== 8/9/11. Status updates, resident visibility, notifications =======================
const id1 = appt(b1).id, id2 = appt(b2).id, id3 = appt(b3).id;
const seen = await r1.c.call(`/appointment/user/${r1.userId}`);
const adminActs = (await pool.query(`SELECT count(*)::int n FROM admin_action_audit_logs WHERE action_type = 'appointment_status_changed' AND metadata_json->>'appointment_id' = $1`, [String(id1)])).rows[0].n;
check(8, "No administrator approval step: the confirmed appointment has no status-change audit entry yet", adminActs === 0, `entries=${adminActs}`);
check(9, "Resident sees the appointment confirmed in their history immediately", seen.data?.data?.appointments?.find((a: any) => a.id === id1)?.status === "approved", `status=${seen.data?.data?.appointments?.find((a: any) => a.id === id1)?.status}`);
const done = await admin.call("/appointment/update-status", { id: id1, status: "completed", expected_status: "approved" });
check(8, "Admin marks a confirmed appointment completed", done.status === 200 && done.data.data.appointment.status === "completed", `status ${done.status}`);
const n1b = await r1.c.call("/notifications/my");
check(11, "Resident is notified when the appointment is completed", n1b.data?.data?.notifications?.some((n: any) => /Appointment completed/.test(n.title) && /08:00/.test(n.message)), `titles=${n1b.data?.data?.notifications?.map((n: any) => n.title).join("|")}`);
const back = await admin.call("/appointment/update-status", { id: id1, status: "approved", expected_status: "completed" });
check(8, "A completed appointment cannot be moved back", back.status === 422, `status ${back.status}`);
const rjNo = await admin.call("/appointment/update-status", { id: id2, status: "rejected", expected_status: "approved", rejection_reason: "SYNTHETIC: not allowed" });
const rj = await admin.call("/appointment/update-status", { id: id2, status: "cancelled", expected_status: "approved" });
const n2 = await r2.c.call("/notifications/my"), h2 = await r2.c.call(`/appointment/user/${r2.userId}`);
check(8, "A confirmed appointment cannot be rejected; staff can cancel it for an exceptional reason and the resident is told", rjNo.status === 422 && rj.status === 200 && h2.data.data.appointments.find((a: any) => a.id === id2)?.status === "cancelled" && n2.data.data.notifications.some((n: any) => /Appointment cancelled/.test(n.title)), `reject ${rjNo.status}, cancel ${rj.status}`);
const reuse = await book(r4, D1, "SYNTHETIC reuse of rejected slot");
check(3, "A cancelled appointment frees its time for the next resident", appt(reuse)?.appointment_date === D1 && appt(reuse)?.start_time === "08:30:00", `${appt(reuse)?.appointment_date} ${appt(reuse)?.start_time}`);
const staleRes = await admin.call("/appointment/update-status", { id: id3, status: "completed", expected_status: "pending" });
check(8, "A stale or wrong expected status is refused", staleRes.status === 409 || staleRes.status === 422, `status ${staleRes.status}`);
const cn = await r3.c.call("/appointment/cancel", { id: id3 });
const h3 = await admin.call(`/appointments?search=${encodeURIComponent(r3.email)}&page_size=50`);
check(8, "Resident cancels their own confirmed appointment (app-checked id/status returned); admin list reflects it", cn.status === 200 && cn.data?.data?.id === id3 && cn.data?.data?.status === "cancelled" && h3.data.data.items.find((a: any) => a.id === id3)?.status === "cancelled", `cancel ${cn.status}`);
const cnOther = await r1.c.call("/appointment/cancel", { id: appt(f2).id });
check(8, "A resident cannot cancel someone else's appointment", cnOther.status === 403, `status ${cnOther.status}`);
const free = await r1.c.call(`/appointment/availability?date=${D1}`);
check(3, "Cancelled slot is available again", free.data.data.slots[1].available === false /* reused */ && free.data.data.slots[2].available === true, `slot2=${free.data?.data?.slots?.[2]?.available}`);
const wi = await admin.call("/appointment/walk-in", { user_id: r2.userId, date: D1, reason: "SYNTHETIC walk-in", official_id: officialId });
check(8, "Staff can record a walk-in appointment (auto-assigned)", wi.status === 201 && appt(wi)?.request_source === "walk_in" && appt(wi)?.start_time === "09:00:00", `status ${wi.status}, ${appt(wi)?.start_time}`);

// ===== One active appointment per resident per day ========================================================
const LIMIT_MSG = "You already have an active appointment for this date. Please select another available date or cancel your existing appointment.";
const L1 = freshDate();
const activeOn = async (userId: number, date: string) => (await pool.query(`SELECT count(*)::int n FROM appointments WHERE user_id=$1 AND appointment_date=$2 AND status IN ('pending','approved')`, [userId, date])).rows[0].n as number;
const lm1 = await book(r1, L1, "SYNTHETIC limit first");
const lm2 = await book(r1, L1, "SYNTHETIC limit second, different reason");
check(12, "A second booking by the same resident on the same date is refused with the clear message", lm1.status === 201 && lm2.status === 409 && lm2.data?.message === LIMIT_MSG, `first ${lm1.status}, second ${lm2.status} "${lm2.data?.message}"`);
check(12, "Only one active appointment exists for that resident and date, and the refused request stored nothing", (await activeOn(r1.userId, L1)) === 1, `active=${await activeOn(r1.userId, L1)}`);
const lmOther = await book(r2, L1, "SYNTHETIC limit other resident");
check(12, "Another resident can still book the same date (limit is per resident)", lmOther.status === 201 && appt(lmOther)?.start_time !== appt(lm1)?.start_time, `status ${lmOther.status}`);
const L1b = freshDate();
const lmDiff = await book(r1, L1b, "SYNTHETIC limit different date");
check(12, "The same resident can book a different available date", lmDiff.status === 201 && appt(lmDiff)?.appointment_date === L1b, `status ${lmDiff.status}, date ${appt(lmDiff)?.appointment_date}`);
const lmReplay = await book(r3, L1, "SYNTHETIC limit replay", { request_key: "limit-replay-" + stamp + "-key1" });
const lmReplay2 = await book(r3, L1, "SYNTHETIC limit replay", { request_key: "limit-replay-" + stamp + "-key1" });
check(12, "Retrying the same request (same key) still returns the original appointment instead of the limit error", lmReplay.status === 201 && lmReplay2.status === 201 && lmReplay2.data?.data?.replayed === true && appt(lmReplay)?.id === appt(lmReplay2)?.id, `${lmReplay.status}/${lmReplay2.status} replayed=${lmReplay2.data?.data?.replayed}`);
// cancelled and completed appointments do not count
const cn1 = await r1.c.call("/appointment/cancel", { id: appt(lm1).id });
const lm3 = await book(r1, L1, "SYNTHETIC limit after cancel");
check(12, "After the resident cancels, the same date can be booked again (cancelled is not active)", cn1.status === 200 && lm3.status === 201, `cancel ${cn1.status}, rebook ${lm3.status}`);
const comp = await admin.call("/appointment/update-status", { id: appt(lm3).id, status: "completed", expected_status: "approved" });
const lm4 = await book(r1, L1, "SYNTHETIC limit after completed");
check(12, "After staff mark the appointment completed, the same date can be booked again (completed is not active)", comp.status === 200 && lm4.status === 201, `complete ${comp.status}, rebook ${lm4.status}`);
// simultaneous requests
const L2 = freshDate();
const sim = await Promise.all([1, 2, 3, 4, 5].map((i) => book(r4, L2, "SYNTHETIC simultaneous same date " + i)));
check(12, "Five simultaneous requests for one date by one resident: exactly one succeeds, four are refused, one active row", sim.filter((x) => x.status === 201).length === 1 && sim.filter((x) => x.status === 409).length === 4 && (await activeOn(r4.userId, L2)) === 1, `statuses=${sim.map((x) => x.status).join(",")} active=${await activeOn(r4.userId, L2)}`);
const L3 = freshDate(), L4 = freshDate();
const simDiff = await Promise.all([book(r3, L3, "SYNTHETIC simultaneous date A"), book(r3, L4, "SYNTHETIC simultaneous date B")]);
check(12, "Simultaneous requests for two different dates by one resident both succeed (one per day)", simDiff.every((x) => x.status === 201) && appt(simDiff[0])?.appointment_date === L3 && appt(simDiff[1])?.appointment_date === L4, `statuses=${simDiff.map((x) => x.status).join(",")}`);
// automatic move: a full day rolls forward but must skip a day where the resident already has an appointment
const L5 = freshDate();
const nextOf = (d: string) => ymd(new Date(Date.parse(d + "T00:00:00Z") + 86400000)), afterNext = (d: string) => nextOf(nextOf(d));
await admin.call("/appointment/settings/update", { date: L5, start_working_time: "08:00", end_working_time: "08:30" });
const fullA = await book(r1, L5, "SYNTHETIC move filler one");          // takes the only slot on L5
const onNext = await book(r2, nextOf(L5), "SYNTHETIC move resident has next-day appointment");
const moved = await book(r2, L5, "SYNTHETIC move request on the full day");
check(12, "When a full day rolls the booking forward it skips a day where the resident already has an appointment", fullA.status === 201 && onNext.status === 201 && moved.status === 201 && appt(moved)?.appointment_date === afterNext(L5), `landed ${appt(moved)?.appointment_date} (expected ${afterNext(L5)})`);
check(12, "The moved booking left the resident with one active appointment per day", (await activeOn(r2.userId, nextOf(L5))) === 1 && (await activeOn(r2.userId, afterNext(L5))) === 1, "one on each day");
const wiLimit = await admin.call("/appointment/walk-in", { user_id: r1.userId, date: L1b, reason: "SYNTHETIC walk-in same day as an existing appointment", official_id: officialId });
check(12, "Staff-recorded walk-ins follow the same one-per-day rule", wiLimit.status === 409 && wiLimit.data?.message === LIMIT_MSG, `status ${wiLimit.status}`);
const lmNoUser = await r1.c.call("/appointment/create", { user_id: r2.userId, date: freshDate(), reason: "SYNTHETIC identity from client", official_id: officialId });
check(12, "Identity comes from the session: booking for another user id is refused", lmNoUser.status === 403, `status ${lmNoUser.status}`);
const pendLimit = await pc.call("/appointment/create", { user_id: pend.userId, date: freshDate(), reason: "SYNTHETIC pending account", official_id: officialId });
check(12, "A pending (not yet approved) account still cannot book", pendLimit.status === 403, `status ${pendLimit.status}`);

// ===== Admin working-hours editor contract (revision + existing bookings) =============
// Pick a date no earlier run has saved custom hours or bookings for (dates derive from the clock, so runs can collide).
let D6 = freshDate();
let sg = await admin.call(`/appointment/settings?date=${D6}`);
for (let i = 0; i < 30 && !(sg.data?.data?.settings?.uses_default === true && sg.data?.data?.settings?.existing_bookings === 0); i++) { D6 = freshDate(); sg = await admin.call(`/appointment/settings?date=${D6}`); }
const st = sg.data?.data?.settings;
check(4, "Settings read returns hours, default flag, existing bookings and a revision", sg.status === 200 && /^[a-f0-9]{64}$/.test(st?.revision) && st.uses_default === true && st.existing_bookings === 0 && st.start_working_time === "08:00:00", `status ${sg.status}`);
const sv = await admin.call("/appointment/settings/update", { date: D6, start_working_time: "09:00:00", end_working_time: "12:00:00", expected_revision: st.revision });
check(4, "Admin saves custom hours with the reviewed revision", sv.status === 200 && sv.data?.data?.settings?.start_working_time === "09:00:00" && /^[a-f0-9]{64}$/.test(sv.data.data.settings.revision) && sv.data.data.settings.revision !== st.revision, `status ${sv.status}`);
const svStale = await admin.call("/appointment/settings/update", { date: D6, start_working_time: "10:00:00", end_working_time: "12:00:00", expected_revision: st.revision });
check(4, "Saving with an outdated revision is refused (no overwrite)", svStale.status === 409, `status ${svStale.status}`);
const bh = await book(r1, D6, "SYNTHETIC custom hours");
check(1, "Booking honours the saved working hours (first slot 09:00)", appt(bh)?.appointment_date === D6 && appt(bh)?.start_time === "09:00:00", `${appt(bh)?.start_time}`);
const noSlot = await admin.call("/appointment/settings/update", { date: D6, start_working_time: "10:00", end_working_time: "10:10" });
check(4, "Hours with no complete 30-minute slot are refused", noSlot.status === 422, `status ${noSlot.status}`);

// ===== 10. Restricted accounts ==========================================================
const pcreate = await pc.call("/appointment/create", { user_id: pend.userId, date: D1, reason: "SYNTHETIC pending acct", official_id: officialId });
const pav = await pc.call(`/appointment/availability?date=${D1}`);
const phist = await pc.call(`/appointment/user/${pend.userId}`);
check(10, "Pending account (login status=" + pl.status + ") cannot book, see availability or history", [pcreate, pav, phist].every((x) => x.status === 403 || x.status === 401), [pcreate, pav, phist].map((x) => x.status).join(","));
const rcreate = await rc.call("/appointment/create", { user_id: rejd.userId, date: D1, reason: "SYNTHETIC rejected acct", official_id: officialId });
const rav = await rc.call(`/appointment/availability?date=${D1}`);
check(10, "Rejected account (login status=" + rl.status + ") cannot book or see availability", [rcreate, rav].every((x) => x.status === 403 || x.status === 401), [rcreate, rav].map((x) => x.status).join(","));
const anon = await client().call(`/appointment/availability?date=${D1}`);
check(10, "Signed-out caller cannot read availability", anon.status === 401, `status ${anon.status}`);
const none = await pool.query(`SELECT count(*)::int n FROM appointments WHERE user_id = ANY($1)`, [[pend.userId, rejd.userId]]);
check(10, "No appointment rows exist for pending/rejected accounts", none.rows[0].n === 0, `rows=${none.rows[0].n}`);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await pool.end();
if (failed.length) { console.log("FAILED:\n" + failed.map((f) => ` - [${f.n}] ${f.scenario}`).join("\n")); process.exit(1); }
