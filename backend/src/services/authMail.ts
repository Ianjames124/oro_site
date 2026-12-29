import { env } from "../config/env.ts";
import { otpEmail, sendEmail, type MailMessage, type DeliveryOutcome } from "./mailService.ts";

let testSink: ((message: MailMessage) => Promise<DeliveryOutcome>) | undefined;
/** Only test processes may install an in-memory sink; tests never use a provider. */
export function setAuthTestMailSink(sink: (message: MailMessage) => Promise<DeliveryOutcome>) {
  if (env.nodeEnv !== "test") throw new Error("Test mail capture requires NODE_ENV=test");
  testSink = sink;
}
export async function deliverAuthCode(email: string, code: string, purpose: string) {
  const message = { to: email, ...otpEmail(code, purpose, 10) };
  if (env.nodeEnv === "test") {
    if (!email.endsWith(".invalid") || !testSink) throw new Error("Isolated auth mail sink required");
    return testSink(message);
  }
  return sendEmail(message);
}
