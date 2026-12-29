// Explicitly approved isolated target only. Never falls back to backend/.env.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const root = new URL('../', import.meta.url);
function stop(message) { console.error(message); process.exit(1); }
const suiteArg = process.argv.find(arg => arg.startsWith('--suite=')) ?? '--suite=all';
const suites = {
  '--suite=core': ['tests/authDatabase.test.ts'],
  '--suite=http': ['tests/authDatabaseHttp.test.ts'],
  '--suite=all': ['tests/authDatabase.test.ts', 'tests/authDatabaseHttp.test.ts'],
};
if (!Object.hasOwn(suites, suiteArg)) stop('Unknown isolated test suite; use core, http or all.');
let config, operational, target;
try {
  config = parseEnv(readFileSync(new URL('.env.auth-test', root), 'utf8'));
  operational = parseEnv(readFileSync(new URL('.env', root), 'utf8'));
  target = JSON.parse(readFileSync(new URL('.env.auth-test-target.json', root), 'utf8'));
} catch { stop('BLOCKED: approved isolated test connection and verified branch metadata are required. No database connection made.'); }
let url, original;
try { url = new URL(config.AUTH_TEST_DATABASE_URL); original = new URL(operational.DATABASE_URL); }
catch { stop('BLOCKED: invalid isolated database configuration.'); }
const canonicalHost = host => host.replace('-pooler.', '.');
if (canonicalHost(url.hostname) === canonicalHost(original.hostname) || !url.hostname.endsWith('.neon.tech') ||
  target.schema_only !== true || target.approval !== 'phase3-isolated-only' ||
  !/^br-/.test(target.branch_id) || target.branch_id === operational.NEON_BRANCH_ID ||
  !/^ep-/.test(target.endpoint_id) || !canonicalHost(url.hostname).startsWith(target.endpoint_id + '.') ||
  canonicalHost(url.hostname) !== target.host || !target.project_id || !target.verified_at) {
  stop('BLOCKED: isolated target identity has not been verified or matches the operational endpoint.');
}
const client = new pg.Client({ connectionString: url.toString().replace('sslmode=require','sslmode=verify-full'), connectionTimeoutMillis: 10000 });
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const schema = await client.query("SELECT to_regclass('registration_email_otps') AS otp, to_regclass('auth_session_revocations') AS revocations");
  if (!schema.rows[0].otp) throw new Error('Required schema absent');
  const populated = await client.query("SELECT count(*)::int AS n FROM users WHERE email NOT LIKE '%@phase3.example.invalid'");
  await client.query('COMMIT');
  if (populated.rows[0].n !== 0) throw new Error('Non-test accounts present');
  if (!schema.rows[0].revocations) {
    if (!process.argv.includes('--apply-approved-migration')) throw new Error('Approved isolated migration has not been applied');
    await client.query(readFileSync(new URL('migrations/proposed/009_auth_challenge_binding.sql', root), 'utf8'));
    console.log('Approved migration applied to verified isolated branch.');
  }
} catch {
  await client.query('ROLLBACK').catch(() => {});
  await client.end().catch(() => {});
  stop('BLOCKED: isolated target preflight or migration failed. Details suppressed to protect credentials.');
}
await client.end();
const run = spawnSync(process.execPath, ['--experimental-strip-types','--test','--test-concurrency=1', ...suites[suiteArg]], {
  cwd: root, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: url.toString(),
    APP_SECRET: randomBytes(32).toString('hex'), MAIL_PROVIDER: 'none', BREVO_API_KEY: '', SMTP_HOST: '',
    OTP_MAX_REQUESTS: '5', AUTH_TEST_VERIFIED_TARGET: target.branch_id,
    ALLOWED_ORIGINS: 'http://localhost:5173', COOKIE_SECURE: 'false', COOKIE_SAME_SITE: 'Lax' },
});
process.exit(run.status ?? 1);
