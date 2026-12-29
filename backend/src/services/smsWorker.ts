/**
 * The loop that sends queued text messages, inside the API server process. Both servers start it (scripts/serve.ts and
 * scripts/serve-production.ts). It runs only with SMS_MODE=live. Two servers on one database are safe: each message is
 * claimed by one of them.
 */
import { env } from "../config/env.ts";
import { tableExists } from "../repositories/smsRepository.ts";
import { getSmsAccount, processSms, setWorkerState } from "./smsService.ts";

export type SmsWorker = { /** Finishes the message in hand and claims no other. */ stop: () => Promise<void> };

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Says at start whether Semaphore accepts the key and has approved the sender name. A problem is reported, not fatal. */
async function reportAccount(): Promise<void> {
  const account = await getSmsAccount();
  if (account.error) console.warn(`[sms] WARNING: Semaphore could not confirm the account (${account.error})`);
  else if (account.sender_approved) console.log(`[sms] sender name ${account.sender_name} is approved`);
  else console.warn(`[sms] WARNING: sender name ${account.sender_name} is not approved by Semaphore (${account.sender_status}); messages will be refused`);
  if (account.credits !== null) console.log(`[sms] credits left: ${account.credits}`);
}

export function startSmsWorker(): SmsWorker {
  if (!env.sms.enabled) {
    console.log("text messages: off");
    return { stop: async () => {} };
  }

  let stopping = false;
  let current: Promise<void> | null = null;
  let ready = false;
  let lastError = "";

  const run = async () => {
    try {
      if (!ready && !(ready = await tableExists())) throw new Error("the table sms_messages does not exist; apply migration 013");
      const done = await processSms({ stopping: () => stopping });
      const counts = Object.entries(done).filter(([, count]) => count > 0).map(([name, count]) => `${name}=${count}`);
      if (counts.length > 0) console.log(`[sms] ${counts.join(" ")}`);
      lastError = "";
      setWorkerState({ last_run_at: new Date().toISOString(), last_error: null });
    } catch (err) {
      // The same problem every few seconds is written once.
      if (reason(err) !== lastError) console.error("[sms] run failed:", reason(err));
      lastError = reason(err);
      setWorkerState({ last_error: "The last run failed. See the server log." });
    }
  };
  const tick = () => {
    if (!stopping && !current) current = run().finally(() => { current = null; });
  };

  console.log(`text messages: on, sender ${env.sms.senderName}, every ${env.sms.workerIntervalMs / 1000}s${env.sms.onlyTo ? `, only to ${env.sms.onlyTo.size} allowed number(s)` : ""}`);
  setWorkerState({ running: true });
  reportAccount().catch((err: unknown) => console.warn("[sms] account check failed:", reason(err)));
  const timer = setInterval(tick, env.sms.workerIntervalMs);
  tick();

  return {
    async stop() {
      stopping = true;
      clearInterval(timer);
      setWorkerState({ running: false });
      await current;
    },
  };
}
