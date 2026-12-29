// Run only with: node --experimental-strip-types scripts/phase4-manual.mjs --check|--prepare|--serve
// No migrations, provider mail, operational .env loading, or production fallback.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { approved, validateTarget } from './phase4-isolation.mjs';

const root = new URL('../', import.meta.url);
const privateDir = new URL('../.cache/phase4/manual/', root);
const mode = process.argv[2];
function stop(message) { console.error(message); process.exit(1); }
if (!['--check', '--prepare', '--serve'].includes(mode) || process.argv.length !== 3)
  stop('Use exactly one of --check, --prepare, --serve.');
// Allow only OS variables, so inherited mail/storage/database secrets cannot reach the application.
const osKeys = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|USERNAME|PROCESSOR_ARCHITECTURE|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i;
for (const key of Object.keys(process.env)) if (!osKeys.test(key)) delete process.env[key];
let connection;
try {
  const config = parseEnv(readFileSync(new URL('.env.auth-test', root), 'utf8'));
  // Used ONLY for endpoint inequality. Never imported into process.env or connected.
  const operational = parseEnv(readFileSync(new URL('.env', root), 'utf8'));
  const receipt = JSON.parse(readFileSync(new URL('.env.auth-test-target.json', root), 'utf8'));
  const cli = `${process.env.LOCALAPPDATA}/npm-cache/_npx/0420300aae12f08f/node_modules/neon/dist/cli.js`;
  const result = spawnSync(process.execPath, [cli, 'branches', 'get', approved.branch,
    '--project-id', approved.project, '--output', 'json'], { encoding: 'utf8', timeout: 30000 });
  if (result.status !== 0) throw new Error('Metadata unavailable');
  connection = validateTarget(config.AUTH_TEST_DATABASE_URL, operational.DATABASE_URL, receipt, JSON.parse(result.stdout));
} catch { stop('BLOCKED: approved branch metadata/login/expiry or local identity check failed. Raw output suppressed. No database connection made.'); }

const client = new pg.Client({ connectionString: connection, connectionTimeoutMillis: 10000, statement_timeout: 15000 });
let userCount;
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const { rows } = await client.query(`SELECT current_database() AS db,
    to_regclass('auth_session_revocations') AS migration009,
    (SELECT count(*)::int FROM users) AS users,
    (SELECT count(*)::int FROM users WHERE email IS NULL OR email NOT LIKE '%@phase3.example.invalid') AS unexpected`);
  if (rows[0].db !== 'neondb' || !rows[0].migration009 || rows[0].unexpected !== 0) throw new Error('Preflight failed');
  userCount = rows[0].users;
  await client.query('COMMIT');
} catch {
  await client.query('ROLLBACK').catch(() => {});
  await client.end().catch(() => {});
  stop('BLOCKED: isolated read-only schema/account preflight failed. No migration or fixture writes attempted.');
}
console.log(`Verified ${approved.project} / ${approved.branch}; migration 009 present; ${userCount} synthetic accounts; expires ${approved.expires}.`);
if (mode === '--check') { await client.end(); process.exit(0); }

mkdirSync(privateDir, { recursive: true });
const secretFile = new URL('session-secret.txt', privateDir);
if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: connection,
  APP_SECRET: readFileSync(secretFile, 'utf8'), MAIL_PROVIDER: 'none',
  PORT: '3000', DEV_API_HOST: '127.0.0.1', DEV_API_ALLOW_LAN: 'false',
  ALLOWED_ORIGINS: 'http://localhost:5173', COOKIE_SECURE: 'false', COOKIE_SAME_SITE: 'Lax',
  OTP_MAX_REQUESTS: '5', AUTH_TEST_VERIFIED_TARGET: approved.branch });

if (mode === '--prepare') {
  const accountsFile = new URL('accounts.json', privateDir);
  if (existsSync(accountsFile)) {
    await client.end();
    console.log('Private accounts file already exists; no account or password changed.');
    process.exit(0);
  }
  try {
    const { hashPassword } = await import('../src/utils/crypto.ts');
    const run = randomBytes(6).toString('hex');
    const password = randomBytes(18).toString('base64url') + '!A7';
    const hashed = await hashPassword(password);
    const accounts = [];
    await client.query('BEGIN');
    for (const label of ['admin', 'full', 'name_only', 'pending', 'rejected', 'suspended', 'unverified']) {
      const email = `phase4-${run}-${label}@phase3.example.invalid`;
      const status = ['admin', 'full', 'name_only'].includes(label) ? 'verified' : label;
      const { rows } = await client.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
        VALUES ($1,$2,'09170000000',$3,$4,$5) RETURNING id`,
      [`Synthetic Phase 4 ${label}`, email, hashed, label === 'admin' ? 'admin' : 'resident', status]);
      accounts.push({ label, id: rows[0].id, email, password });
    }
    await client.query(`INSERT INTO face_verification_logs(user_id,verification_status,reviewed_by,reviewed_at)
      VALUES ($1,'manually_approved',$2,now()),($3,'auto_approved',NULL,NULL)`,
    [accounts[1].id, accounts[0].id, accounts[2].id]);
    writeFileSync(accountsFile, JSON.stringify({ branch: approved.branch, created_at: new Date().toISOString(), accounts }, null, 2), { flag: 'wx', mode: 0o600 });
    await client.query('COMMIT');
    console.log('Seven synthetic accounts created only on the isolated branch. Open .cache/phase4/manual/accounts.json locally; do not share it.');
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    stop('Fixture preparation failed. Do not use any partial accounts file; reconcile isolated fixtures before retrying. Details suppressed.');
  } finally { await client.end(); }
  process.exit(0);
}
await client.end();
const { setAuthTestMailSink } = await import('../src/services/authMail.ts');
setAuthTestMailSink(async message => {
  if (!message.to.endsWith('@phase3.example.invalid')) throw new Error('Only isolated synthetic addresses permitted');
  const code = message.text?.match(/\b[0-9]{6}\b/)?.[0];
  if (!code) throw new Error('OTP missing');
  writeFileSync(new URL('latest-mail.json', privateDir), JSON.stringify({ to: message.to, subject: message.subject,
    code, captured_at: new Date().toISOString() }, null, 2), { mode: 0o600 });
  console.log('Synthetic OTP captured in .cache/phase4/manual/latest-mail.json (not sent).');
  return { state: 'accepted', providerResponse: 'isolated_manual_sink' };
});
console.log('Isolated manual test server only; no production secrets/providers loaded. Ctrl+C stops it.');
process.chdir(fileURLToPath(root));
await import('./serve.ts');
setTimeout(() => { console.error('Isolated branch approval expired; stopping.'); process.exit(1); }, Date.parse(approved.expires) - Date.now()).unref();
