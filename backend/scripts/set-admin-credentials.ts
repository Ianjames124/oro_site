// Changes the sign-in email and password of ONE existing administrator, on a server-verified development branch (production only with the dated approval variable).
//
// Why a separate script: create-admin.ts refuses an existing account on purpose, and no API route can set
// an administrator's password without the old one. This is the explicit, console-only path.
//
//   Preview (changes nothing, no password needed):
//     node --experimental-strip-types --env-file=.env scripts/set-admin-credentials.ts --id 1 --email you@example.com --dry-run
//   Apply (prompts for the new password with echo off; run it in your own terminal):
//     node --experimental-strip-types --env-file=.env scripts/set-admin-credentials.ts --id 1 --email you@example.com
//
// What it does, in one transaction: sets the email (and optionally --name), replaces the password hash
// (bcrypt cost 12, the application's own factor), bumps auth_version so every existing session for the
// account ends, and writes one audit row. It never changes the role, never creates an account, and
// refuses if the new email already belongs to a different account. Email OTP at sign-in is untouched.
// The password is never printed, logged, or accepted as an argument.
import { createInterface } from "node:readline/promises";
import bcrypt from "bcryptjs";
import pg from "pg";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
// Server-verified target. Development is allowed; production needs ${OROCONNECT_APPROVED_PRODUCTION_OPERATION}=set-admin-credentials:<today, Manila>.
// See scripts/lib/targetGuard.ts and docs/ENVIRONMENT_SWITCH.md.
const targetRole = await assertMaintenanceTarget({ operation: "set-admin-credentials", allow: ["development", "production"] });

const id = Number(arg("id"));
const email = arg("email")?.trim().toLowerCase();
const name = arg("name")?.trim();
if (!Number.isInteger(id) || id < 1 || !email) {
  console.error("Usage: scripts/set-admin-credentials.ts --id <admin user id> --email <new email> [--name <name>] [--dry-run]");
  process.exit(2);
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("--email is not a valid email address");
if (name !== undefined && (name.length < 1 || name.length > 120)) throw new Error("--name must be 1 to 120 characters");

/** Reads a password without echoing it. */
async function promptPassword(label: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("No terminal available. Run this script in your own terminal window so the password can be typed privately.");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const output = process.stdout as NodeJS.WriteStream & { muted?: boolean };
  const originalWrite = output.write.bind(output);
  const question = rl.question(`${label}: `);
  output.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
    output.muted ? true : originalWrite(chunk as never, ...(rest as []))) as typeof output.write;
  output.muted = true;
  try { return await question; } finally { output.muted = false; output.write = originalWrite; rl.close(); originalWrite("\n"); }
}

const client = new pg.Client({ connectionString: url.replace("sslmode=require", "sslmode=verify-full"), statement_timeout: 30_000 });
await client.connect();
try {
  const target = (await client.query<{ id: number; name: string; email: string; role: string; verification_status: string; auth_version: string }>(
    "SELECT id, name, email, role, verification_status, auth_version::text AS auth_version FROM users WHERE id = $1", [id])).rows[0];
  if (!target) throw new Error(`No account with id ${id}.`);
  if (target.role !== "admin") throw new Error(`Account ${id} is a ${target.role}, not an administrator. Nothing was changed.`);
  const clash = (await client.query<{ id: number }>("SELECT id FROM users WHERE lower(email) = lower($1) AND id <> $2", [email, id])).rows[0];
  if (clash) throw new Error(`Another account (id ${clash.id}) already uses ${email}. Nothing was changed.`);

  console.log(`database: ${targetRole} branch (server-verified)`);
  console.log(`account:  id=${target.id} name="${target.name}" role=${target.role} status=${target.verification_status}`);
  console.log(`email:    ${target.email}  ->  ${email}`);
  if (name !== undefined) console.log(`name:     "${target.name}"  ->  "${name}"`);
  console.log(`effects:  password replaced, all existing sessions for this account ended, role unchanged, email OTP unchanged`);
  if (flag("dry-run")) { console.log("dry run: nothing was changed."); process.exit(0); }

  const password = await promptPassword("New administrator password");
  const again = await promptPassword("Repeat the password");
  if (password !== again) throw new Error("The two passwords do not match. Nothing was changed.");
  if (password.length < 10) throw new Error("Use at least 10 characters. Nothing was changed.");
  if (password.length > 200) throw new Error("Use at most 200 characters. Nothing was changed.");
  const hash = await bcrypt.hash(password, 12);

  await client.query("BEGIN");
  try {
    const updated = await client.query(
      `UPDATE users SET email = $2, name = COALESCE($3, name), password = $4, auth_version = auth_version + 1,
              verification_status = 'verified', verification_updated_at = now()
        WHERE id = $1 AND role = 'admin'`,
      [id, email, name ?? null, hash]);
    if (updated.rowCount !== 1) throw new Error("The update did not apply to exactly one administrator.");
    await client.query(
      `INSERT INTO admin_action_audit_logs (action_type, actor_user_id, target_user_id, metadata_json)
       VALUES ('admin_credentials_changed', $1, $1, $2::jsonb)`,
      [id, JSON.stringify({ method: "server_console", email_changed: target.email.toLowerCase() !== email, password_changed: true })]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; }

  const after = (await client.query<{ email: string; auth_version: string; n: string }>(
    "SELECT email, auth_version::text AS auth_version, (SELECT count(*) FROM users WHERE role='admin')::text AS n FROM users WHERE id = $1", [id])).rows[0];
  console.log(`done: id=${id} email=${after.email} auth_version ${target.auth_version} -> ${after.auth_version}; administrators in database: ${after.n}`);
} finally {
  await client.end();
}
