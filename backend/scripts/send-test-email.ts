// Sends ONE controlled test email through the backend's own mail service (the same path OTP codes use).
//
//   node --experimental-strip-types --env-file=.env scripts/send-test-email.ts --to you@example.com --i-own-this-mailbox
//
// It refuses to run without --i-own-this-mailbox, refuses more than one recipient, and refuses any
// .invalid/.example address. The message is a plain notice with no code, no link and no personal data.
// It prints the provider outcome (accepted / rejected / unknown) and the provider's message id or error
// summary; it never prints the API key.
import { sendEmail, plainEmail } from "../src/services/mailService.ts";
import { env } from "../src/config/env.ts";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";

// Refuses anything but the clean development branch (server-verified identity). scripts/lib/targetGuard.ts
await assertMaintenanceTarget({ operation: "send-test-email", allow: ["development"] });

const i = process.argv.indexOf("--to");
const to = i === -1 ? "" : (process.argv[i + 1] ?? "").trim().toLowerCase();
if (!process.argv.includes("--i-own-this-mailbox")) throw new Error("Pass --i-own-this-mailbox to confirm the address belongs to you.");
if (!/^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(to)) throw new Error("--to must be exactly one email address.");
if (/\.(invalid|example|test|localhost)$/.test(to)) throw new Error("Refusing a reserved address; use a real mailbox you own.");

console.log(`provider=${env.mail.provider} sender="${env.mail.from}" recipient=${to}`);
if (env.mail.provider !== "brevo") throw new Error(`MAIL_PROVIDER resolves to "${env.mail.provider}", not brevo. Nothing was sent.`);

const body = plainEmail("OroConnect delivery test", "This is a single test message from the OroConnect development backend. If you can read it, Brevo delivery and the sender address are working. No action is needed.");
const outcome = await sendEmail({ to, ...body });
console.log(`outcome=${outcome.state} provider_response=${outcome.providerResponse}`);
process.exit(outcome.state === "accepted" ? 0 : 1);
