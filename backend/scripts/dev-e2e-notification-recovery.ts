// Interrupted and uncertain email deliveries, run in-process against a DISPOSABLE, marked Neon test branch ONLY.
// No email can leave the machine: the Brevo transport runs for real, but every network request it makes is answered
// by the stub below, the key is not a key, and all recipients are .invalid addresses.
//
//   NODE_ENV=test node --experimental-strip-types --env-file=.env.test scripts/dev-e2e-notification-recovery.ts
import { randomBytes } from "node:crypto";
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

await assertDisposableTestTarget();
if (process.env.NODE_ENV !== "test") throw new Error("NODE_ENV=test is required.");
Object.assign(process.env, {
  MAIL_PROVIDER: "brevo", BREVO_API_KEY: "synthetic-not-a-key", BREVO_FROM_EMAIL: "synthetic@example.invalid",
  MAIL_FROM_EMAIL: "synthetic@example.invalid", MAIL_TIMEOUT_MS: "3000",
});

type Sent = { to: string; subject: string; text: string };
const sent: Sent[] = [];
let behave: (m: Sent) => Promise<Response> | Response = () => accepted();
const accepted = () => new Response(JSON.stringify({ messageId: "synthetic" }), { status: 201 });
globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
  const b = JSON.parse(init.body);
  const m = { to: b.to[0].email, subject: b.subject, text: b.textContent };
  sent.push(m);
  return behave(m);
}) as unknown as typeof fetch;

const { pool } = await import("../src/database/pool.ts");
const { withTransaction } = await import("../src/database/transaction.ts");
const { createApp } = await import("../src/app.ts");
const { hashPassword } = await import("../src/utils/crypto.ts");
const { issueSessionToken } = await import("../src/services/sessionService.ts");
const repo = await import("../src/repositories/notificationRepository.ts");
const { queueEmail, processScheduledNotifications } = await import("../src/services/notificationService.ts");

let failures = 0, total = 0;
function check(scenario: string, pass: boolean, detail: unknown) {
  total += 1; if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${scenario} — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}
const stamp = randomBytes(5).toString("hex");
const { rows: [admin] } = await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
  VALUES ('Synthetic Recovery Admin',$1,'09170000012',$2,'admin','verified') RETURNING id, auth_version`,
  [`recovery-admin-${stamp}@example.invalid`, await hashPassword(randomBytes(12).toString("hex"))]);
const app = createApp();
const session = "oroconnect_session=" + issueSessionToken(admin.id, Number(admin.auth_version), 3600, "full", "admin");
const boot = await app.request("/csrf-token", { headers: { Origin: "http://localhost:5173", Cookie: session } });
const csrfCookie = boot.headers.getSetCookie().findLast((v) => v.startsWith("oroconnect_csrf="))?.split(";")[0] ?? "";
const csrf = ((await boot.json()) as any).data.csrf_token;
async function call(path: string, body?: unknown) {
  const r = await app.request(path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: "http://localhost:5173", Cookie: `${session}; ${csrfCookie}`, "X-CSRF-Token": csrf, "Content-Type": "application/json" } });
  return { status: r.status, data: (await r.json()) as any };
}
const to = (label: string) => `recovery-${label}-${stamp}@example.invalid`;
const queue = (label: string) => withTransaction((c) => queueEmail(c, { userId: null, recipient: to(label), subject: `SYNTHETIC ${label}`,
  body: `SYNTHETIC body of ${label}`, templateType: "synthetic", sendAt: new Date(Date.now() - 86400e3) }));
const run = () => processScheduledNotifications(admin.id, 500);
const count = (label: string) => sent.filter((m) => m.to === to(label)).length;
const logs = async (label: string) => (await pool.query("SELECT * FROM notification_logs WHERE recipient=$1 ORDER BY id", [to(label)])).rows;
const state = async (id: number) => (await pool.query(`SELECT s.status, d.state FROM scheduled_notifications s
  LEFT JOIN scheduled_email_dispatches d ON d.schedule_id=s.id WHERE s.id=$1`, [id])).rows[0];
const claim = async (id: number) => {
  // Claims exactly this row, as a worker does before it is killed.
  for (;;) {
    const row = await withTransaction((c) => repo.claimDueNotification(c, admin.id));
    if (!row) throw new Error("row not claimable");
    if (row.id === id) return row;
    await withTransaction((c) => repo.settleDispatch(c, row.id, row.claim_token, "rejected", "synthetic_cleanup"));
  }
};
const age = (id: number, minutes: number) =>
  pool.query("UPDATE scheduled_email_dispatches SET started_at_utc = now() - make_interval(mins => $2) WHERE schedule_id=$1", [id, minutes]);

await run(); // whatever earlier runs left on this branch

// 1. Normal delivery is unchanged.
const ok = await queue("ok"); await run(); await run();
const okLog = await logs("ok");
check("A due message is delivered once and recorded as sent", count("ok") === 1 && (await state(ok.id)).status === "sent" && okLog.length === 1 && okLog[0].status === "success" && okLog[0].payload_json.state === "accepted", await state(ok.id));

// 2. The server stopped after claiming.
const crash = await queue("crash"); await claim(crash.id); await age(crash.id, 5);
await run();
check("A send started 5 minutes ago is left alone", (await state(crash.id)).state === "dispatching" && (await logs("crash")).length === 0, await state(crash.id));
let listed = (await call("/notifications/scheduled")).data.data.notifications.find((n: any) => n.id === crash.id);
check("The administrator sees it as being sent", listed?.delivery_state === "dispatching", listed?.delivery_state);
await age(crash.id, 16);
listed = (await call("/notifications/scheduled")).data.data.notifications.find((n: any) => n.id === crash.id);
check("Past the limit it reads as uncertain even before the delivery loop runs", listed?.delivery_state === "unknown" && listed?.status === "pending", listed?.delivery_state);
const [ra, rb] = await Promise.all([run(), run()]);
const crashLog = await logs("crash");
check("Two workers at once record it as uncertain exactly once, and nothing is sent",
  count("crash") === 0 && ra.interrupted + rb.interrupted === 1 && crashLog.length === 1 && crashLog[0].status === "failed" && crashLog[0].payload_json.state === "unknown", { a: ra.interrupted, b: rb.interrupted, ...(await state(crash.id)) });
await run();
check("Later runs never send it either", count("crash") === 0 && (await logs("crash")).length === 1, `sends=${count("crash")}`);

// 3. What administrators see.
const list = await call(`/notifications?status=uncertain&search=${stamp}`);
check("The log can be filtered to uncertain deliveries", list.status === 200 && list.data.data.notifications.length === 1 && list.data.data.notifications[0].delivery_state === "unknown", list.data.data.notifications.map((n: any) => n.delivery_state));
const failedList = await call(`/notifications?status=failed&search=${stamp}`);
check("They are still part of 'failed'", failedList.data.data.notifications.some((n: any) => n.id === crashLog[0].id), `rows=${failedList.data.data.notifications.length}`);
const analytics = (await call("/notifications/analytics")).data.data.analytics;
const dbUnknown = (await pool.query("SELECT count(*)::int n FROM notification_logs WHERE status='failed' AND payload_json->>'state'='unknown'")).rows[0].n;
check("Analytics count them", analytics.uncertain === dbUnknown && dbUnknown >= 1, `uncertain=${analytics.uncertain} db=${dbUnknown}`);
const detail = await call(`/notifications/detail/${crashLog[0].id}`);
check("The detail dialog says so", detail.data.data.notification.delivery_state === "unknown" && detail.data.data.timeline[0].delivery_state === "unknown", detail.data.data.notification.provider_response);

// 4. Sending an uncertain message again is the administrator's explicit decision.
const refused = await call("/notifications/retry", { notification_id: crashLog[0].id });
check("A retry without confirmation is refused and sends nothing", refused.status === 409 && refused.data.data?.uncertain_delivery === true && count("crash") === 0, refused.data.message);
const both = await Promise.all([1, 2, 3].map(() => call("/notifications/retry", { notification_id: crashLog[0].id, confirm_uncertain: true })));
check("Three confirmed retries at once send exactly one email", count("crash") === 1 && both.filter((r) => r.status === 200).length === 1 && both.filter((r) => r.status === 409).length === 2, both.map((r) => r.status));
const resent = sent.find((m) => m.to === to("crash"));
check("The retry carries the original subject and text", resent?.subject === "SYNTHETIC crash" && resent.text.includes("SYNTHETIC body of crash"), resent?.subject ?? "none");
const chain = await logs("crash");
check("Its outcome is on the retry's own row", chain.length === 2 && chain[1].status === "success" && chain[1].payload_json.state === "accepted" && chain[1].retry_of_id === chain[0].id, chain.map((l) => l.status));

// 5. A worker that was only paused reports back late.
const late = await queue("late"); const held = await claim(late.id); await age(late.id, 20); await run();
const verdict = await withTransaction((c) => repo.settleDispatch(c, late.id, held.claim_token, "accepted", "late"));
const lateLog = await logs("late");
check("The real outcome replaces the uncertain one, without a second entry", verdict === "corrected" && (await state(late.id)).status === "sent" && lateLog.length === 1 && lateLog[0].status === "success" && lateLog[0].payload_json.state === "accepted", { verdict, ...(await state(late.id)) });
const stranger = await withTransaction((c) => repo.settleDispatch(c, late.id, "0".repeat(64), "rejected", "x"));
check("Another claim cannot change it", stranger === "ignored" && (await state(late.id)).state === "accepted", stranger);

// 6. The provider answers ambiguously.
const vague = await queue("vague"), down = await queue("down");
behave = (m) => { if (m.to === to("down")) throw new TypeError("network"); return new Response("{}", { status: 502 }); };
await run(); await run(); behave = accepted;
check("A provider error or lost connection is uncertain and is not sent again", count("vague") === 1 && count("down") === 1 && (await state(vague.id)).state === "unknown" && (await state(down.id)).state === "unknown", [await state(vague.id), await state(down.id)]);

// 7. The server stopped during a retry.
const no = await queue("retrycrash"); behave = () => new Response(JSON.stringify({ code: "invalid_parameter" }), { status: 400 }); await run();
const [noLog] = await logs("retrycrash");
let release = () => {}; const gate = new Promise<void>((r) => { release = r; });
behave = async () => { await gate; return accepted(); };
const pending = call("/notifications/retry", { notification_id: noLog.id });
for (let i = 0; i < 200 && count("retrycrash") < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
const during = (await logs("retrycrash"))[1];
check("A retry is on record before it is sent", during?.payload_json.state === "dispatching" && during.status === "failed", during?.payload_json.state);
const nested = await call("/notifications/retry", { notification_id: during.id, confirm_uncertain: true });
check("A retry that is still being sent cannot itself be retried", nested.status === 409 && count("retrycrash") === 2, nested.data.message);
await pool.query("UPDATE notification_logs SET created_at = now() - interval '16 minutes' WHERE id=$1", [during.id]);
await run();
const closed = (await logs("retrycrash"))[1];
check("If the server had stopped there, it becomes uncertain and is not sent again", closed.payload_json.state === "unknown" && count("retrycrash") === 2, closed.provider_response);
release(); const settled = await pending;
check("The late answer still corrects it", settled.status === 200 && settled.data.data.notification.status === "success" && (await logs("retrycrash"))[1].payload_json.state === "accepted", settled.data.message);
behave = accepted;

console.log(`\n${total - failures}/${total} checks passed`);
await pool.end();
process.exitCode = failures ? 1 : 0;
