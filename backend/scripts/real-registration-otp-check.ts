// Real registration-email OTP check against the RUNNING backend (http://127.0.0.1:3000), development branch only.
// Sends ONE real OTP email to the mailbox you name, then:
//   1. proves a wrong code is rejected,
//   2. asks you to type the code from the email (private prompt, echo off) and proves the right code is accepted.
// It creates no account and touches no resident data; it only exercises /register/email-otp/request and /verify.
//
//   (backend must be running with MAIL_PROVIDER=brevo)
//   node --experimental-strip-types --env-file=.env scripts/real-registration-otp-check.ts --email you@example.com --i-own-this-mailbox
import { createInterface } from "node:readline/promises";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";

const BASE = "http://127.0.0.1:3000";
const ORIGIN = "http://localhost:5173";
function arg(n: string) { const i = process.argv.indexOf(`--${n}`); return i === -1 ? undefined : process.argv[i + 1]; }
const email = (arg("email") ?? "").trim().toLowerCase();
if (!process.argv.includes("--i-own-this-mailbox")) throw new Error("Pass --i-own-this-mailbox to confirm the address belongs to you.");
if (!/^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(email) || /\.(invalid|example|test|localhost)$/.test(email)) throw new Error("--email must be one real mailbox you own.");
// Refuses anything but the clean development branch (server-verified identity). scripts/lib/targetGuard.ts
await assertMaintenanceTarget({ operation: "real-registration-otp-check", allow: ["development"] });

const jar = new Map<string, string>();
let csrf = "";
async function call(path: string, body?: unknown) {
  const headers: Record<string, string> = { Origin: ORIGIN, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
  const init: RequestInit = body === undefined ? { headers } : { method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) };
  const res = await fetch(BASE + path, init);
  for (const c of res.headers.getSetCookie()) { const p = c.split(";", 1)[0], i = p.indexOf("="), v = p.slice(i + 1); if (v) jar.set(p.slice(0, i), v); else jar.delete(p.slice(0, i)); }
  const data = await res.json().catch(() => null) as any;
  if (path === "/csrf-token" && res.ok) csrf = data.data.csrf_token;
  return { status: res.status, data };
}
async function secret(label: string) {
  if (!process.stdin.isTTY) throw new Error("Run this in your own terminal so you can type the code privately.");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = process.stdout as NodeJS.WriteStream & { muted?: boolean }; const w = out.write.bind(out);
  const q = rl.question(`${label}: `);
  out.write = ((c: string | Uint8Array, ...r: unknown[]) => (out.muted ? true : w(c as never, ...(r as [])))) as typeof out.write; out.muted = true;
  try { return (await q).trim(); } finally { out.muted = false; out.write = w; rl.close(); w("\n"); }
}

const results: [string, boolean, string][] = [];
const record = (name: string, pass: boolean, detail: string) => { results.push([name, pass, detail]); console.log(`${pass ? "PASS" : "FAIL"}  ${name} — ${detail}`); };

await call("/csrf-token");
const req = await call("/register/email-otp/request", { email });
const b = req.data?.data;
record("Real OTP email requested through the backend", req.status === 200 && !!b?.registration_challenge_id, `status ${req.status} ${req.data?.message ?? ""}`);
if (!b?.registration_challenge_id) process.exit(1);
const bind = { registration_challenge_id: String(b.registration_challenge_id), registration_attempt_id: b.registration_attempt_id };

const wrong = await call("/register/email-otp/verify", { email, otp: "000000", ...bind });
record("An incorrect code is rejected", wrong.status >= 400 && wrong.status < 500, `status ${wrong.status} ${wrong.data?.message ?? ""}`);

console.log(`\nA code was emailed to ${email}. Check the inbox (and Spam), then type the 6-digit code below.`);
const code = await secret("Registration code");
const good = await call("/register/email-otp/verify", { email, otp: code, ...bind });
record("The correct code is accepted", good.status === 200, `status ${good.status} ${good.data?.message ?? ""}`);

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
