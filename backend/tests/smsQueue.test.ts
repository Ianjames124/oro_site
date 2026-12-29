/**
 * The SMS queue on a real PostgreSQL, driven through the real API routes. Nothing leaves this computer: Semaphore and
 * the file storage are stand-ins on loopback, and any other web request is refused.
 *
 * It needs an EMPTY throw-away PostgreSQL on this computer and is skipped without one:
 *   SMS_TEST_DATABASE_URL=postgres://user@127.0.0.1:54329/postgres
 * Any address other than 127.0.0.1 is refused, so it can never touch Neon.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

const url = process.env.SMS_TEST_DATABASE_URL;
const skip = url ? false : "SMS_TEST_DATABASE_URL is not set";
if (url && new URL(url).hostname !== "127.0.0.1") throw new Error("REFUSED: SMS_TEST_DATABASE_URL must be on 127.0.0.1");

type Sent = { number: string; message: string; sendername: string };
const semaphore = { sent: [] as Sent[], mode: "ok" as "ok" | "credits" | "key" | "hang" | "slow_down", status: "Pending", delayMs: 0 };
let nextId = 1000;
const files = new Map<string, Buffer>();
const standIn = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
    const path = (req.url ?? "").split("?")[0];
    const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body)); };
    if (path === "/sms/messages" && req.method === "POST") {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      if (semaphore.mode === "key") return json(200, { apikey: ["The selected apikey is invalid."] });
      if (semaphore.mode === "credits") return json(500, ["Your current balance of 0 credits is not sufficient."]);
      if (semaphore.mode === "slow_down") return json(429, { message: "Too Many Attempts." });
      semaphore.sent.push({ number: form.get("number")!, message: form.get("message")!, sendername: form.get("sendername")! });
      if (semaphore.mode === "hang") return;
      setTimeout(() => json(200, [{ message_id: nextId++, status: "Pending", recipient: form.get("number") }]), semaphore.delayMs);
    } else if (path.startsWith("/sms/messages/")) json(200, [{ message_id: Number(path.split("/").at(-1)), status: semaphore.status }]);
    else if (path === "/sms/account") json(200, { status: "Active", credit_balance: 7 });
    else if (path === "/sms/account/sendernames") json(200, [{ name: "MASLOGCARE", status: "Active" }]);
    else if (req.method === "PUT") { files.set(path, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"t"' }).end(); }
    else res.writeHead(404).end();
  });
});

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const password = `Synthetic-${randomBytes(6).toString("hex")}-Pw1!`;
const mail = new Map<string, string>();

const load = async () => ({
  ...(await import("../src/database/pool.ts")), ...(await import("../src/app.ts")), ...(await import("../src/services/smsService.ts")),
  ...(await import("../src/services/authMail.ts")), ...(await import("../src/utils/crypto.ts")), ...(await import("../src/config/env.ts")),
  ...(await import("../src/database/transaction.ts")), ...(await import("../src/utils/datetime.ts")), ...(await import("../src/services/smsWorker.ts")),
});
let m: Awaited<ReturnType<typeof load>>;
let admin: ReturnType<typeof browser>;
let ana: Resident;
let officialId = 0;

function browser() {
  const jar = new Map<string, string>(), peer = randomBytes(8).toString("hex");
  let csrf = "";
  const call = async (path: string, body?: unknown) => {
    const headers: Record<string, string> = { Origin: "http://localhost:5173", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
    if (body !== undefined) headers["X-CSRF-Token"] = csrf;
    if (body !== undefined && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
    const response = await m.app.request(path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) }, { trustedPeer: peer });
    for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(";", 1), at = pair.indexOf("="); jar.set(pair.slice(0, at), pair.slice(at + 1)); }
    const json = await response.json() as { success: boolean; message: string; data: any };
    if (path === "/csrf-token") csrf = json.data.csrf_token;
    return { status: response.status, ...json };
  };
  return { call };
}
async function signIn(email: string) {
  const session = browser();
  await session.call("/csrf-token");
  const first = await session.call("/login", { email, password });
  if (first.data?.challenge_id) assert.equal((await session.call("/admin/auth/verify-otp", { challenge_id: first.data.challenge_id, otp: mail.get(email) })).status, 200);
  else assert.equal(first.status, 200, first.message);
  return session;
}
async function register(name: string, phone: string, code?: string) {
  const c = browser(), email = `${name.toLowerCase()}@synthetic.invalid`;
  await c.call("/csrf-token");
  const issued = (await c.call("/register/email-otp/request", { email })).data;
  const bind = { registration_challenge_id: String(issued.registration_challenge_id), registration_attempt_id: issued.registration_attempt_id };
  assert.equal((await c.call("/register/email-otp/verify", { email, otp: mail.get(email), ...bind })).status, 200);
  const form = new FormData();
  for (const [key, value] of Object.entries({ name: `${name} Synthetic`, first_name: name, middle_name: "", last_name: "Synthetic", suffix: "", email, phone_number: phone, password, id_type: "national_id",
    id_number: "SYN-1", birthdate: "1990-01-01", place_of_birth: "Legazpi", gender: "Female", house_no: "1", address: "SYNTHETIC", purok: "Purok 1", ...(code ? { verification_code: code } : {}), ...bind })) form.append(key, value);
  form.append("government_id", new File([PNG], "id.png", { type: "image/png" }));
  const done = await c.call("/register", form);
  assert.equal(done.status, 201, done.message);
  const { rows } = await m.pool.query("SELECT u.id, f.id AS log FROM users u JOIN face_verification_logs f ON f.user_id = u.id WHERE u.email = $1", [email]);
  return { email, id: rows[0].id as number, log: rows[0].log as number };
}
type Resident = Awaited<ReturnType<typeof register>> & { web: ReturnType<typeof browser> };
const decide = (kind: "approve" | "reject", log: number) =>
  admin.call(`/face/review/${kind}`, { verification_log_id: log, expected_status: "pending", ...(kind === "approve" ? { create_resident: true } : { reason: "SECRET-REASON" }) });

const rows = async (where = "true", values: unknown[] = []) => (await m.pool.query(`SELECT * FROM sms_messages WHERE ${where} ORDER BY id`, values)).rows;
const types = async (relatedType: string, id: number) => (await rows("related_type = $1 AND related_id = $2", [relatedType, id])).map((row) => row.notification_type);
/** Empties the queue between tests, as this database is only for them. */
const clear = async () => { await m.pool.query("DELETE FROM sms_messages"); semaphore.sent = []; semaphore.mode = "ok"; semaphore.status = "Pending"; semaphore.delayMs = 0; };
let extra = 0;
const put = async (more: Record<string, unknown> = {}) => {
  const row = { user_id: ana.id, recipient: "09171234567", message: `OroConnect: synthetic ${extra}`, notification_type: "complaint_received", related_type: "complaint", related_id: 1, idempotency_key: `test-${extra++}`, ...more };
  return (await m.pool.query(`INSERT INTO sms_messages (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, Object.values(row))).rows[0].id as string;
};
/** The next day that is not a Sunday, at least two days ahead. */
const workday = (ahead = 2) => { let day = m.addDays(m.manilaDate(), ahead); if (m.isSunday(day)) day = m.addDays(day, 1); return day; };
const book = async (who: Resident, date: string) => {
  const made = await who.web.call("/appointment/create", { user_id: who.id, date, reason: `SECRET-VISIT ${date} ${extra++}`, official_id: officialId, request_key: randomBytes(12).toString("hex") });
  assert.equal(made.status, 201, made.message);
  return made.data.appointment as { id: number; appointment_date: string; start_time: string };
};
const at = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`);

before(async () => {
  if (skip) return;
  await new Promise<void>((done) => standIn.listen(0, "127.0.0.1", done));
  const local = `http://127.0.0.1:${(standIn.address() as { port: number }).port}`;
  for (const name of Object.keys(process.env)) if (/^(DATABASE_|DIRECT_|NEON_|AWS_|S3_|BREVO_|MAIL_|SMTP_|SMS_(?!TEST))/.test(name)) delete process.env[name];
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: url, APP_SECRET: randomBytes(32).toString("hex"), MAIL_PROVIDER: "none", OTP_MAX_REQUESTS: "200", ALLOWED_ORIGINS: "http://localhost:5173",
    AWS_ENDPOINT_URL_S3: local, AWS_ACCESS_KEY_ID: "isolated-test", AWS_SECRET_ACCESS_KEY: "isolated-test", AWS_REGION: "auto", S3_BUCKET: "uploads",
    SMS_MODE: "live", SMS_PROVIDER: "semaphore", SMS_API_KEY: "0123456789abcdef0123456789abcdef", SMS_SENDER_NAME: "MASLOGCARE", SMS_API_URL: `${local}/sms`, SMS_TIMEOUT_MS: "1000",
  });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).hostname !== "127.0.0.1") throw new Error("REFUSED: a test tried to leave this computer");
    return real(input, init);
  }) as typeof fetch;

  m = await load();
  // Only a database that this test found empty, and marked, is ever emptied again.
  const MARK = "OROCONNECT_SMS_TEST_ONLY";
  const { rows: [found] } = await m.pool.query(`SELECT (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
    shobj_description(oid, 'pg_database') AS mark, quote_ident(datname) AS name FROM pg_database WHERE datname = current_database()`);
  if (found.tables > 0 && found.mark !== MARK) throw new Error("REFUSED: SMS_TEST_DATABASE_URL is not an empty database");
  await m.pool.query(`COMMENT ON DATABASE ${found.name} IS '${MARK}'; DROP SCHEMA public CASCADE; CREATE SCHEMA public`);
  const folder = new URL("../migrations/", import.meta.url);
  const names = readdirSync(folder).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
  // 010 is a proposal that was never applied anywhere.
  for (const name of [...names, ...["009_auth_challenge_binding", "011_user_notification_read_state", "012_resident_verification_codes", "013_sms_messages"].map((one) => `proposed/${one}.sql`)]) {
    await m.pool.query(readFileSync(new URL(name, folder), "utf8"));
  }
  m.setAuthTestMailSink(async (letter: { to: string; text?: string }) => { mail.set(letter.to, letter.text!.match(/\b\d{6}\b/)![0]); return { state: "accepted", providerResponse: "test" }; });
  await m.pool.query("INSERT INTO users (name, email, phone_number, password, role, verification_status) VALUES ('Synthetic Admin', 'admin@synthetic.invalid', '09170000001', $1, 'admin', 'verified')", [await m.hashPassword(password)]);
  admin = await signIn("admin@synthetic.invalid");
  const official = await admin.call("/admin/officials/create", { full_name: "SYNTHETIC Official", position: "Secretary", is_active: true, appointment_eligible: true });
  officialId = official.data.official?.id ?? official.data.id;
  const registered = await register("Ana", "+63 917 123 4567");
  assert.equal((await decide("approve", registered.log)).status, 200);
  ana = { ...registered, web: await signIn(registered.email) };
});
after(async () => {
  if (skip) return;
  standIn.closeAllConnections();
  standIn.close();
  await m.closeDatabase();
});

const shortDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", year: "numeric", month: "short", day: "numeric" });

test("registration: approval and rejection each queue one text, to the number in the profile, without the reason", { skip }, async () => {
  const [approved] = await rows("related_type = 'registration' AND user_id = $1", [ana.id]);
  assert.deepEqual([approved.notification_type, approved.recipient, approved.status, approved.related_id], ["registration_approved", "09171234567", "pending", ana.log]);
  assert.ok(approved.resident_id > 0, "linked to the resident record");
  assert.notEqual((await decide("approve", ana.log)).status, 200);
  assert.equal((await rows("user_id = $1", [ana.id])).length, 1, "deciding again sends nothing more");
  const mail = await m.pool.query("SELECT count(*)::int AS n FROM scheduled_notifications WHERE user_id = $1 AND type = 'email'", [ana.id]);
  assert.equal(mail.rows[0].n, 1, "the approval email is still queued");

  const ben = await register("Ben", "09181234567");
  assert.equal((await rows("user_id = $1", [ben.id])).length, 0, "nothing before a decision");
  assert.equal((await decide("reject", ben.log)).status, 200);
  const [rejected] = await rows("user_id = $1", [ben.id]);
  assert.equal(rejected.notification_type, "registration_rejected");
  assert.doesNotMatch(rejected.message, /SECRET/);
});

test("registration: approval with a barangay code queues the same text, once", { skip }, async () => {
  const person = await m.pool.query("INSERT INTO residents (first_name, last_name, birthdate, gender, address, purok, masterlist_status, record_source, verification_status) VALUES ('Cara', 'Synthetic', '1990-01-01', 'Female', 'SYNTHETIC', 'Purok 1', 'active', 'admin_entry', 'pending') RETURNING id");
  const issued = await admin.call(`/admin/residents/${person.rows[0].id}/verification-code`, { id_checked_in_person: true });
  const code = Object.values(issued.data).find((value) => typeof value === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{2}$/i.test(value)) as string;
  assert.ok(code, "a code was issued");
  const cara = await register("Cara", "09191234567", code);
  const texts = await rows("user_id = $1", [cara.id]);
  assert.deepEqual(texts.map((row) => [row.notification_type, row.resident_id]), [["registration_approved", person.rows[0].id]]);
});

test("appointments: approved with the assigned time, cancelled, rejected; the in-app notices stay", { skip }, async () => {
  await clear();
  const visit = await book(ana, workday());
  const [text] = await rows("related_id = $1", [visit.id]);
  assert.equal(text.message, `OroConnect: Your appointment is confirmed for ${shortDate(visit.appointment_date)} at ${m.formatSlotLabel(visit.start_time)} at Barangay 34 Oro Site. Please arrive 10 minutes early.`);
  assert.equal((await ana.web.call("/appointment/cancel", { appointment_id: visit.id, id: visit.id })).status, 200);
  assert.deepEqual(await types("appointment", visit.id), ["appointment_approved", "appointment_cancelled"]);
  const notices = await m.pool.query("SELECT title FROM user_notifications WHERE user_id = $1 AND title LIKE 'Appointment%' ORDER BY id", [ana.id]);
  assert.deepEqual(notices.rows.map((row) => row.title), ["Appointment confirmed", "Appointment cancelled"]);

  // Only an older, pending appointment can still be rejected.
  const old = await m.pool.query("INSERT INTO appointments (user_id, reason, appointment_date, start_time, end_time, status) VALUES ($1, 'x', $2, '16:00', '16:30', 'pending') RETURNING id", [ana.id, workday(9)]);
  const { updateAppointmentStatus } = await import("../src/services/appointmentService.ts");
  await updateAppointmentStatus({ actor: { id: 1 } as never, appointmentId: old.rows[0].id, nextStatus: "rejected", expectedStatus: "pending", rejectionReason: "SECRET-REASON" });
  assert.deepEqual(await types("appointment", old.rows[0].id), ["appointment_rejected"]);
  assert.doesNotMatch((await rows()).map((row) => row.message).join(), /SECRET/);
});

test("documents: approved when submitted, ready for claiming; the release sends nothing", { skip }, async () => {
  await clear();
  const made = await ana.web.call("/documents/request", { document_type: "Certificate of Indigency", purpose: "SECRET-PURPOSE", request_key: randomBytes(12).toString("hex") });
  assert.equal(made.status, 201, made.message);
  const { rows: [request] } = await m.pool.query("SELECT id, status FROM document_requests WHERE user_id = $1", [ana.id]);
  const { updateRequestStatus } = await import("../src/services/documentService.ts");
  const move = (nextStatus: "ready_for_pickup" | "released", expectedStatus: "in_progress" | "ready_for_pickup") => updateRequestStatus({ actor: { id: 1 } as never, requestId: request.id, nextStatus, expectedStatus });
  await move("ready_for_pickup", "in_progress");
  await move("ready_for_pickup", "in_progress");
  await move("released", "ready_for_pickup");
  assert.deepEqual(await types("document", request.id), ["document_approved", "document_ready"]);
  assert.match((await rows())[1].message, /Your requested Certificate of Indigency is ready for claiming/);
});

test("complaints: received, answered, each status, resolved and closed, without a word of the complaint", { skip }, async () => {
  await clear();
  const made = await ana.web.call("/complaint/create", { user_id: ana.id, category: "Noise", subject: "SECRET-SUBJECT", complaint_text: "SECRET-TEXT about a neighbour", request_key: randomBytes(12).toString("hex") });
  assert.equal(made.status, 201, made.message);
  const { rows: [complaint] } = await m.pool.query("SELECT id FROM complaints WHERE user_id = $1", [ana.id]);
  const { respondToComplaint, updateComplaintStatus } = await import("../src/services/complaintService.ts");
  const actor = { id: 1 } as never;
  await respondToComplaint({ actor, complaintId: complaint.id, response: "SECRET-ANSWER", expected: {} });
  for (const nextStatus of ["in_progress", "resolved", "resolved", "closed"] as const) {
    await updateComplaintStatus({ actor, complaintId: complaint.id, nextStatus, expected: {}, resolution: "SECRET-RESOLUTION", closureReason: "SECRET-CLOSURE" });
  }
  assert.deepEqual(await types("complaint", complaint.id), ["complaint_received", "complaint_response", "complaint_status", "complaint_resolved", "complaint_closed"]);
  assert.doesNotMatch((await rows()).map((row) => row.message).join(), /SECRET|Noise/);
});

test("the worker sends each queued text once and records only an acceptance, then the delivery", { skip }, async () => {
  await clear();
  const id = await put();
  assert.equal((await m.processSms()).accepted, 1);
  assert.deepEqual(semaphore.sent, [{ number: "09171234567", message: semaphore.sent[0].message, sendername: "MASLOGCARE" }]);
  let [row] = await rows("id = $1", [id]);
  assert.deepEqual([row.status, row.attempt_count, row.delivered_at], ["accepted", 1, null]);
  assert.ok(row.provider_message_id && row.sent_at);

  await m.pool.query("UPDATE sms_messages SET sent_at = now() - interval '2 minutes'");
  await m.processSms();
  assert.equal((await rows("id = $1", [id]))[0].status, "accepted", "still on its way");
  semaphore.status = "Sent";
  await m.processSms();
  assert.equal((await rows("id = $1", [id]))[0].status, "accepted", "not asked again within a minute");
  await m.pool.query("UPDATE sms_messages SET checked_at = now() - interval '2 minutes'");
  await m.processSms();
  [row] = await rows("id = $1", [id]);
  assert.ok(row.status === "delivered" && row.delivered_at);
  assert.equal(semaphore.sent.length, 1);
});

test("four workers at once never send the same text twice", { skip }, async () => {
  await clear();
  for (let i = 0; i < 24; i += 1) await put({ message: `OroConnect: unique ${i}.` });
  semaphore.delayMs = 15;
  const runs = await Promise.all([1, 2, 3, 4].map(() => m.processSms()));
  assert.ok(runs.filter((run) => run.accepted > 0).length > 1, "more than one worker took part");
  assert.equal(runs.reduce((sum, run) => sum + run.accepted, 0), 24);
  assert.equal(new Set(semaphore.sent.map((one) => one.message)).size, 24);
  assert.equal(semaphore.sent.length, 24);
});

test("the same event queued many times at once is one text", { skip }, async () => {
  await clear();
  await Promise.all(Array.from({ length: 5 }, () => m.withTransaction((client) => m.queueSms(client, { userId: ana.id, type: "document_ready", relatedType: "document", relatedId: 77, details: ["Certificate"] }))));
  assert.equal((await rows()).length, 1);
});

test("a wrong key and missing credits fail once, are not tried again, and are sent when an administrator asks", { skip }, async () => {
  for (const [mode, kind] of [["key", /^invalid_api_key/], ["credits", /^insufficient_credits/]] as const) {
    await clear();
    const id = await put();
    semaphore.mode = mode;
    await m.processSms();
    await m.processSms();
    const [row] = await rows("id = $1", [id]);
    assert.deepEqual([row.status, row.attempt_count], ["failed", 1]);
    assert.match(row.error, kind);
    semaphore.mode = "ok";
    const answers = await Promise.all([1, 2, 3].map(() => admin.call("/notifications/sms/retry", { id: Number(id) })));
    assert.deepEqual(answers.map((one) => one.status).sort(), [200, 409, 409], "three clicks, one retry");
    await m.processSms();
    await m.processSms();
    assert.equal(semaphore.sent.length, 1);
    assert.equal((await rows("id = $1", [id]))[0].status, "accepted");
  }
});

test("when Semaphore asks to slow down, the text waits and is tried at most three times", { skip }, async () => {
  await clear();
  const id = await put();
  semaphore.mode = "slow_down";
  assert.equal((await m.processSms()).retrying, 1);
  assert.equal((await m.processSms()).retrying, 0, "not before its time");
  for (let i = 0; i < 2; i += 1) {
    await m.pool.query("UPDATE sms_messages SET scheduled_for = now()");
    await m.processSms();
  }
  const [row] = await rows("id = $1", [id]);
  assert.deepEqual([row.status, row.attempt_count], ["failed", 3]);
});

test("after a timeout the text may have arrived: never sent again by itself, only when confirmed", { skip }, async () => {
  await clear();
  const id = await put();
  semaphore.mode = "hang";
  assert.equal((await m.processSms()).unknown, 1);
  semaphore.mode = "ok";
  await m.processSms();
  assert.equal(semaphore.sent.length, 1);
  const refused = await admin.call("/notifications/sms/retry", { id: Number(id) });
  assert.deepEqual([refused.status, refused.data.uncertain_delivery], [409, true]);
  assert.equal((await admin.call("/notifications/sms/retry", { id: Number(id), confirm_uncertain: true })).status, 200);
  await m.processSms();
  assert.equal(semaphore.sent.length, 2);
  const audit = await m.pool.query("SELECT count(*)::int AS n FROM admin_action_audit_logs WHERE action_type = 'sms_retry_requested' AND metadata_json->>'sms_id' = $1", [id]);
  assert.equal(audit.rows[0].n, 1);
});

test("after a server stop: waiting texts go out, a cut-off one becomes unknown, a very old one is not sent", { skip }, async () => {
  await clear();
  const waiting = await put(), cutOff = await put({ status: "processing", claim_token: "x", claimed_at: new Date(Date.now() - 6 * 60_000), attempt_count: 1 });
  const busy = await put({ status: "processing", claim_token: "y", claimed_at: new Date(), attempt_count: 1 }), old = await put({ scheduled_for: new Date(Date.now() - 25 * 3_600_000) });
  await m.processSms();
  const state = Object.fromEntries((await rows()).map((row) => [row.id, row.status]));
  assert.deepEqual([state[waiting], state[cutOff], state[busy], state[old]], ["accepted", "unknown", "processing", "failed"]);
  assert.equal(semaphore.sent.length, 1);
});

test("the worker loop starts, sends and stops cleanly", { skip }, async () => {
  await clear();
  await put();
  const worker = m.startSmsWorker();
  for (let i = 0; i < 50 && semaphore.sent.length === 0; i += 1) await new Promise((done) => setTimeout(done, 50));
  await worker.stop();
  assert.equal((await rows())[0].status, "accepted");
  const { sms } = (await admin.call("/notifications/sms/status")).data;
  assert.deepEqual([sms.enabled, sms.worker.running, sms.account.credits, sms.account.sender_approved], [true, false, 7, true]);
  assert.ok(sms.worker.last_run_at);
});

test("reminders: once from 7:00 AM on the day, never for a visit that is cancelled, started, past or completed", { skip }, async () => {
  await clear();
  const day = workday(3), visit = await book(ana, day);
  await clear();
  assert.equal((await m.processSms({ at: at(m.addDays(day, -1), "12:00") })).queued_reminders, 0, "not the day before");
  assert.equal((await m.processSms({ at: at(day, "06:59") })).queued_reminders, 0, "not before 7:00");
  for (let i = 0; i < 3; i += 1) await m.processSms({ at: at(day, "07:00") });
  await Promise.all([1, 2, 3].map(() => m.processSms({ at: at(day, "07:01") })));
  assert.equal(semaphore.sent.length, 1, "once, however often the worker runs");
  assert.equal((await m.processSms({ at: at(day, "07:15") })).queued_reminders, 0, "already queued: the next run finds nothing to do");
  assert.equal(semaphore.sent[0].message, `OroConnect reminder: You have an appointment today, ${shortDate(day)} at ${m.formatSlotLabel(visit.start_time)} at Barangay 34 Oro Site.`);

  await clear();
  assert.equal((await m.processSms({ at: at(day, visit.start_time.slice(0, 5)) })).queued_reminders, 0, "it has started");
  assert.equal((await m.processSms({ at: at(m.addDays(day, 1), "08:00") })).queued_reminders, 0, "it is past");
  for (const status of ["cancelled", "rejected", "completed", "no_show", "pending"]) {
    await m.pool.query("UPDATE appointments SET status = $2 WHERE id = $1", [visit.id, status]);
    assert.equal((await m.processSms({ at: at(day, "07:30") })).queued_reminders, 0, status);
  }
  await m.pool.query("UPDATE appointments SET status = 'approved', created_at = $2 WHERE id = $1", [visit.id, at(day, "07:10")]);
  assert.equal((await m.processSms({ at: at(day, "07:30") })).queued_reminders, 0, "booked this morning: the confirmation was just sent");
  assert.equal(semaphore.sent.length, 0);
});

test("a reminder already queued is dropped when the visit is cancelled first", { skip }, async () => {
  await clear();
  const day = workday(5), visit = await book(ana, day);
  await clear();
  await m.processSms({ at: at(day, "07:05"), max: 0 });
  assert.equal((await rows("status = 'pending'")).length, 1);
  assert.equal((await ana.web.call("/appointment/cancel", { appointment_id: visit.id, id: visit.id })).status, 200);
  await m.processSms({ at: at(day, "07:06") });
  assert.deepEqual((await rows()).map((row) => [row.notification_type, row.status]), [["appointment_reminder", "cancelled"], ["appointment_cancelled", "accepted"]]);
  assert.equal(semaphore.sent.length, 1);
});

test("an SMS problem never undoes the change that caused it, and an undone change leaves no text", { skip }, async () => {
  await clear();
  await m.pool.query("ALTER TABLE sms_messages RENAME TO sms_messages_away");
  try {
    const visit = await book(ana, workday(7));
    assert.equal((await m.pool.query("SELECT status FROM appointments WHERE id = $1", [visit.id])).rows[0].status, "approved");
    const page = await admin.call("/notifications/sms");
    assert.equal(page.status, 503);
    assert.match(page.message, /Migration 013/);
  } finally {
    await m.pool.query("ALTER TABLE sms_messages_away RENAME TO sms_messages");
  }
  await assert.rejects(m.withTransaction(async (client) => {
    await m.queueSms(client, { userId: ana.id, type: "complaint_received", relatedType: "complaint", relatedId: 5, details: [] });
    throw new Error("undo");
  }), /undo/);
  assert.equal((await rows()).length, 0);
});

test("an account without a valid mobile number gives a failed text that can be sent once the number is corrected", { skip }, async () => {
  await clear();
  await m.pool.query("UPDATE users SET phone_number = '052-820-1234' WHERE id = $1", [ana.id]);
  await m.withTransaction((client) => m.queueSms(client, { userId: ana.id, type: "complaint_received", relatedType: "complaint", relatedId: 6, details: [] }));
  const [row] = await rows();
  assert.equal(row.status, "failed");
  assert.match(row.error, /^invalid_number/);
  assert.equal((await admin.call("/notifications/sms/retry", { id: Number(row.id) })).status, 409);
  await m.pool.query("UPDATE users SET phone_number = '09171234567' WHERE id = $1", [ana.id]);
  assert.equal((await admin.call("/notifications/sms/retry", { id: Number(row.id) })).status, 200);
  await m.processSms();
  assert.equal(semaphore.sent[0].number, "09171234567");
});

test("administrators see totals and masked numbers; nobody else sees anything", { skip }, async () => {
  await clear();
  await put();
  await put({ status: "failed", error: "refused: x", attempt_count: 6 });
  await put({ status: "delivered", provider_message_id: "5" });
  const page = await admin.call("/notifications/sms?limit=2");
  assert.deepEqual([page.data.totals.total, page.data.totals.pending, page.data.totals.failed, page.data.totals.delivered, page.data.totals.unknown], [3, 1, 1, 1, 0]);
  assert.deepEqual([page.data.messages.length, page.data.pagination.total], [2, 3]);
  assert.doesNotMatch(JSON.stringify(page.data), /09171234567|claim_token|idempotency/);
  assert.equal(page.data.messages[0].recipient, "0917***4567");
  const failed = (await admin.call("/notifications/sms?status=failed")).data.messages;
  assert.deepEqual([failed.length, failed[0].can_retry], [1, false], "every try is used up");
  assert.equal((await admin.call("/notifications/sms/retry", { id: failed[0].id })).status, 409);
  for (const path of ["/notifications/sms", "/notifications/sms/status"]) {
    assert.equal((await browser().call(path)).status, 401);
    assert.equal((await ana.web.call(path)).status, 403);
  }
  assert.equal((await ana.web.call("/notifications/sms/retry", { id: failed[0].id })).status, 403);
});
