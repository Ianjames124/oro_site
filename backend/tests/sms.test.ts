/** SMS without a network or a database: the settings, the words, the numbers and every answer of Semaphore. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSmsConfig } from "../src/config/smsProvider.ts";
import { philippineMobile } from "../src/middleware/validate.ts";
import { MAX_SMS_LENGTH, plainText, smsText } from "../src/services/sms/messages.ts";
import { fetchAccount, fetchDelivery, sendViaSemaphore } from "../src/services/sms/semaphoreTransport.ts";
import { maskNumber } from "../src/services/smsService.ts";
import { answerQuestion, liveSources } from "../src/services/orobotService.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const live = { SMS_MODE: "live", SMS_PROVIDER: "semaphore", SMS_API_KEY: KEY, SMS_SENDER_NAME: "MASLOGCARE" };

test("SMS is off by default, and live needs a complete configuration", () => {
  assert.equal(resolveSmsConfig({}).enabled, false);
  assert.equal(resolveSmsConfig({ SMS_MODE: "off", SMS_API_KEY: "" }).enabled, false);
  const config = resolveSmsConfig(live);
  assert.deepEqual([config.enabled, config.senderName, config.apiUrl, config.sameDayReminder, config.workerIntervalMs],
    [true, "MASLOGCARE", "https://api.semaphore.co/api/v4", true, 15000]);
  for (const [change, says] of [
    [{ SMS_MODE: "demo" }, /SMS_MODE/], [{ SMS_PROVIDER: "" }, /SMS_PROVIDER/], [{ SMS_PROVIDER: "twilio" }, /SMS_PROVIDER/],
    [{ SMS_API_KEY: "" }, /SMS_API_KEY/], [{ SMS_API_KEY: "<YOUR_SEMAPHORE_API_KEY>" }, /SMS_API_KEY/],
    [{ SMS_SENDER_NAME: "" }, /SMS_SENDER_NAME/], [{ SMS_SENDER_NAME: "TWELVELETTER" }, /SMS_SENDER_NAME/],
    [{ SMS_WORKER_INTERVAL_MS: "100" }, /SMS_WORKER_INTERVAL_MS/], [{ SMS_WORKER_INTERVAL_MS: "soon" }, /SMS_WORKER_INTERVAL_MS/],
    [{ SMS_SAME_DAY_REMINDER: "maybe" }, /SMS_SAME_DAY_REMINDER/],
  ] as const) assert.throws(() => resolveSmsConfig({ ...live, ...change }), says);
});

test("the key can only be sent to Semaphore, and never appears in a configuration error", () => {
  for (const url of ["http://api.semaphore.co/api/v4", "https://semaphore.co.evil.invalid", "https://evilsemaphore.co", "http://127.0.0.1:9", "nonsense"]) {
    assert.throws(() => resolveSmsConfig({ ...live, SMS_API_URL: url }), (err: Error) => /SMS_API_URL/.test(err.message) && !err.message.includes(KEY), url);
  }
  assert.throws(() => resolveSmsConfig({ ...live, SMS_API_KEY: "secret-with-dashes" }), (err: Error) => !err.message.includes("secret-with-dashes"));
});

test("SMS_ONLY_TO takes valid numbers and is refused in production", () => {
  assert.deepEqual([...resolveSmsConfig({ ...live, SMS_ONLY_TO: "09171234567, 09181234567" }).onlyTo!], ["09171234567", "09181234567"]);
  assert.equal(resolveSmsConfig({ ...live, SMS_ONLY_TO: "" }).onlyTo, null);
  assert.throws(() => resolveSmsConfig({ ...live, SMS_ONLY_TO: "+639171234567" }), /SMS_ONLY_TO/);
  assert.throws(() => resolveSmsConfig({ ...live, NODE_ENV: "production", SMS_ONLY_TO: "09171234567" }), /production/);
});

test("Philippine mobile numbers become one form; anything else is refused", () => {
  for (const typed of ["09171234567", "+639171234567", "639171234567", "00639171234567", "0917 123 4567", "0917-123-4567", "+63 (917) 123.4567"]) assert.equal(philippineMobile(typed), "09171234567", typed);
  for (const typed of ["", "0917123456", "091712345678", "0521234567", "+14155550123", "0917123456a", "9171234567,09181234567", "N/A"]) assert.equal(philippineMobile(typed), null, typed);
  assert.equal(maskNumber("09171234567"), "0917***4567");
  assert.equal(maskNumber("123"), "***");
});

test("every text says the right thing, costs one credit and is never dropped as a test", () => {
  const visit = { date: "2027-09-30", time: "12:30:00" };
  const all = [
    smsText("registration_approved"), smsText("registration_rejected"), smsText("appointment_approved", visit), smsText("appointment_rejected", visit),
    smsText("appointment_cancelled", visit), smsText("appointment_reminder", visit), smsText("document_approved", "Barangay Business Clearance"),
    smsText("document_ready", "X".repeat(90)), smsText("document_approved", "X".repeat(90)), smsText("complaint_received"), smsText("complaint_response"),
    smsText("complaint_status", "under_review"), smsText("complaint_status", "in_progress"), smsText("complaint_resolved"), smsText("complaint_closed"),
  ];
  for (const text of all) {
    assert.ok(text.length <= MAX_SMS_LENGTH && !text.endsWith("..."), `${text.length}: ${text}`);
    assert.match(text, /^OroConnect[ :][\x20-\x7e]+$/);
  }
  assert.equal(smsText("appointment_approved", { date: "2027-01-15", time: "09:00:00" }),
    "OroConnect: Your appointment is confirmed for Fri, Jan 15, 2027 at 9:00 AM at Barangay 34 Oro Site. Please arrive 10 minutes early.");
  assert.equal(smsText("appointment_reminder", { date: "2027-01-15", time: "10:00:00" }),
    "OroConnect reminder: You have an appointment today, Fri, Jan 15, 2027 at 10:00 AM at Barangay 34 Oro Site.");
  assert.equal(smsText("document_ready", "Barangay Clearance"), "OroConnect: Your requested Barangay Clearance is ready for claiming at the barangay hall.");
  assert.match(smsText("complaint_status", "under_review"), /is now under review\./);
  assert.equal(plainText("Señor’s “ID” – ready ✅"), "Senor's \"ID\" - ready");
});

// -- Semaphore -------------------------------------------------------------------

const config = { apiKey: KEY, senderName: "MASLOGCARE", apiUrl: "https://api.semaphore.co/api/v4", timeoutMs: 1000 };
const message = { to: "09171234567", text: "OroConnect: hello" };
const answer = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
const fails = (error: unknown) => (async () => { throw error; }) as unknown as typeof fetch;
const taken = (status: string) => [{ message_id: 9876, recipient: "639171234567", status, sender_name: "MASLOGCARE" }];

test("a message goes out as a form with the four documented fields", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  await sendViaSemaphore(message, config, (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(JSON.stringify(taken("Pending"))); }) as unknown as typeof fetch);
  assert.equal(seen!.url, "https://api.semaphore.co/api/v4/messages");
  assert.equal(seen!.init.method, "POST");
  assert.deepEqual(Object.fromEntries(seen!.init.body as URLSearchParams), { apikey: KEY, number: "09171234567", message: "OroConnect: hello", sendername: "MASLOGCARE" });
});

test("only a message number counts as accepted", async () => {
  assert.deepEqual(await sendViaSemaphore(message, config, answer(200, taken("Pending"))), { state: "accepted", messageId: "9876" });
  const refused = await sendViaSemaphore(message, config, answer(200, taken("Failed")));
  assert.equal(refused.state, "rejected");
  for (const body of ["", "<html>ok</html>", [], {}, null, { status: "ok" }]) assert.equal((await sendViaSemaphore(message, config, answer(200, body))).state, "unknown", JSON.stringify(body));
});

test("HTTP 200 with an error, as Semaphore really answers a wrong key, is a refusal", async () => {
  const outcome = await sendViaSemaphore(message, config, answer(200, { apikey: ["The selected apikey is invalid."] }));
  assert.ok(outcome.state === "rejected" && !outcome.retryable && outcome.error.startsWith("invalid_api_key"));
});

test("credits, sender name and number problems are named, whatever the HTTP status", async () => {
  for (const [status, body, kind] of [
    [200, ["Your current balance of 0 credits is not sufficient."], "insufficient_credits"], [500, ["Your current balance of 0 credits is not sufficient."], "insufficient_credits"],
    [403, { message: "Insufficient credits" }, "insufficient_credits"], [200, [{ senderName: "The selected senderName is invalid." }], "invalid_sender_name"],
    [422, { number: ["The number format is invalid."] }, "invalid_number"], [400, "", "refused"],
  ] as const) {
    const outcome = await sendViaSemaphore(message, config, answer(status, body));
    assert.ok(outcome.state === "rejected" && !outcome.retryable && outcome.error.startsWith(`${kind}:`), `${status} ${JSON.stringify(body)} -> ${JSON.stringify(outcome)}`);
  }
});

test("only what certainly sent nothing may be tried again by itself; a timeout or server error is unknown", async () => {
  const slow = await sendViaSemaphore(message, config, answer(429, "Too Many Requests"));
  assert.ok(slow.state === "rejected" && slow.retryable);
  for (const code of ["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"]) {
    const outcome = await sendViaSemaphore(message, config, fails(new TypeError("fetch failed", { cause: { code } })));
    assert.ok(outcome.state === "rejected" && outcome.retryable, code);
  }
  for (const code of ["ECONNRESET", "UND_ERR_SOCKET"]) assert.equal((await sendViaSemaphore(message, config, fails(new TypeError("fetch failed", { cause: { code } })))).state, "unknown", code);
  for (const status of [500, 502, 504]) assert.equal((await sendViaSemaphore(message, config, answer(status, "Bad gateway"))).state, "unknown", String(status));

  const never = ((_: string, init: RequestInit) => new Promise((_resolve, reject) => { init.signal!.addEventListener("abort", () => reject(init.signal!.reason)); })) as unknown as typeof fetch;
  const keepAlive = setTimeout(() => {}, 5000);
  const timeout = await sendViaSemaphore(message, { ...config, timeoutMs: 30 }, never);
  clearTimeout(keepAlive);
  assert.ok(timeout.state === "unknown" && timeout.error.startsWith("timeout"));
});

test("neither the key nor a phone number is written into an error", async () => {
  const outcome = await sendViaSemaphore(message, config, answer(400, { message: `key ${KEY} may not text 639171234567` }));
  assert.ok(outcome.state === "rejected" && !outcome.error.includes(KEY) && !outcome.error.includes("9171234567"));
});

test("delivery: Sent is delivered to the network, Failed and Refunded are failures, the rest waits", async () => {
  for (const [status, state] of [["Sent", "delivered"], ["Queued", "waiting"], ["Pending", "waiting"], ["Failed", "failed"], ["Refunded", "failed"]] as const) {
    assert.equal(await fetchDelivery("9876", config, answer(200, taken(status))), state);
  }
  assert.equal(await fetchDelivery("1111", config, answer(200, taken("Sent"))), null, "an answer about another message");
  assert.equal(await fetchDelivery("9876", config, answer(200, { apikey: ["The selected apikey is invalid."] })), null);
  assert.equal(await fetchDelivery("9876", config, fails(new Error("x"))), null);
});

test("the account check reads the credits and whether the sender name is approved", async () => {
  const semaphore = (account: unknown, senders: unknown) => (async (url: string) => new Response(JSON.stringify(url.includes("/sendernames") ? senders : account))) as unknown as typeof fetch;
  const account = { account_id: 1, account_name: "x", status: "Active", credit_balance: 42 };
  const good = await fetchAccount(config, semaphore(account, [{ name: "maslogcare", status: "Active" }]));
  assert.deepEqual([good.credits, good.sender_approved, good.error], [42, true, null]);
  assert.equal((await fetchAccount(config, semaphore(account, [{ name: "MASLOGCARE", status: "Pending" }]))).sender_approved, false);
  assert.equal((await fetchAccount(config, semaphore(account, []))).sender_status, "not found");
  const wrong = { apikey: ["The selected apikey is invalid."] };
  const bad = await fetchAccount(config, semaphore(wrong, wrong));
  assert.deepEqual([bad.credits, bad.sender_approved], [null, null]);
  assert.match(bad.error!, /^invalid_api_key/);
});

test("OroBot mentions SMS only when this server sends it", async () => {
  const ask = (sms: boolean, q: string) => answerQuestion(q, null, { ...liveSources, sms });
  assert.match((await ask(false, "Will I get an SMS notification?")).answer, /SMS text messages are not offered/);
  for (const q of ["Will I get an SMS notification?", "May SMS notification ba?", "May SMS notification ba, will I get it?"]) {
    const { answer: said } = await ask(true, q);
    assert.match(said, /SMS/);
    assert.doesNotMatch(said, /not offered|Walang SMS/);
    assert.ok(said.length <= 400, `${said.length}`);
  }
});
