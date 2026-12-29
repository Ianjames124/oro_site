// Sends ONE real test text message through the application's own queue and Semaphore. It uses one credit.
//
//   node --experimental-strip-types --env-file=.env scripts/send-test-sms.ts --to 09171234567 --recipient-agreed
//
// It refuses to run without --recipient-agreed, takes exactly one number, and sends at most one message to a number on
// one day (Manila), however often it is started. Then it asks Semaphore for up to a minute what became of the message.
// It never prints the API key.
import { assertMaintenanceTarget, manilaDate } from "./lib/targetGuard.ts";

// Refuses anything but the clean development branch (server-verified identity).
await assertMaintenanceTarget({ operation: "send-test-sms", allow: ["development"] });

const { env } = await import("../src/config/env.ts");
const { closeDatabase, pool } = await import("../src/database/pool.ts");
const { philippineMobile } = await import("../src/middleware/validate.ts");
const sms = await import("../src/repositories/smsRepository.ts");
const { getSmsAccount, maskNumber, processSms } = await import("../src/services/smsService.ts");
const { fetchDelivery } = await import("../src/services/sms/semaphoreTransport.ts");

try {
  const at = process.argv.indexOf("--to");
  const to = at === -1 ? null : philippineMobile(process.argv[at + 1] ?? "");
  if (!to) throw new Error("--to must be exactly one Philippine mobile number, like 09171234567.");
  if (!process.argv.includes("--recipient-agreed")) throw new Error("Pass --recipient-agreed to confirm that the owner of this number agreed to one test message.");
  if (!env.sms.enabled) throw new Error("SMS_MODE is not live. Nothing was sent.");
  if (env.sms.onlyTo && !env.sms.onlyTo.has(to)) throw new Error("That number is not in SMS_ONLY_TO. Nothing was sent.");

  const account = await getSmsAccount();
  console.log(`sender=${account.sender_name} (${account.sender_status ?? "not confirmed"}) credits=${account.credits ?? "not known"}`);
  if (account.error || !account.sender_approved || (account.credits ?? 0) < 1) {
    throw new Error(`The account is not ready (${account.error ?? "check the sender name and the credits"}). Nothing was sent.`);
  }

  const id = await sms.insertSms(pool, {
    userId: null, residentId: null, recipient: to, message: "OroConnect: This is one test message from Barangay 34 Oro Site. No action is needed.",
    notificationType: "test", relatedType: "test", relatedId: null, idempotencyKey: `test:${to}:${manilaDate()}`, status: "pending", error: null,
  });
  if (id === null) throw new Error("A test message to this number was already made today. Nothing was sent.");

  // A running server may take it first; either way only one of them can.
  await processSms({ onlyId: id, max: 1 });
  for (let tries = 0; tries < 12; tries += 1) {
    const row = await sms.findSms(id);
    if (!row) break;
    if (row.status === "accepted") {
      const state = await fetchDelivery(row.provider_message_id!, env.sms);
      if (state === "delivered" || state === "failed") await sms.recordDelivery(id, row.provider_message_id!, state);
    } else if (row.status !== "processing") break;
    if (tries < 11) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  const row = await sms.findSms(id);
  console.log(`to=${maskNumber(to)} status=${row?.status} semaphore_id=${row?.provider_message_id ?? "none"} error=${row?.error ?? "none"}`);
  process.exitCode = row?.status === "accepted" || row?.status === "delivered" ? 0 : 1;
} finally {
  await closeDatabase();
}
