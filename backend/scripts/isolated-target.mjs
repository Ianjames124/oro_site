// Read-only target discovery. No operational environment is imported into the process.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { approved, validateTarget } from './phase4-isolation.mjs';

export async function verifiedIsolatedTarget() {
  const root = new URL('../', import.meta.url);
  try {
    const config = parseEnv(readFileSync(new URL('.env.auth-test', root), 'utf8'));
    const original = parseEnv(readFileSync(new URL('.env', root), 'utf8'));
    const receipt = JSON.parse(readFileSync(new URL('.env.auth-test-target.json', root), 'utf8'));
    const osKeys = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|USERNAME|PROGRAMDATA)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => osKeys.test(key)));
    const cli = `${env.LOCALAPPDATA}/npm-cache/_npx/0420300aae12f08f/node_modules/neon/dist/cli.js`;
    const run = spawnSync(process.execPath, [cli, 'branches', 'get', approved.branch,
      '--project-id', approved.project, '--output', 'json'], { env, encoding: 'utf8', timeout: 30000 });
    if (run.status !== 0) throw new Error('Metadata unavailable');
    const live = JSON.parse(run.stdout);
    const connectionString = validateTarget(config.AUTH_TEST_DATABASE_URL, original.DATABASE_URL, receipt, live);
    if (new URL(connectionString).hostname.includes('-pooler.')) throw new Error('Direct connection required');
    return { connectionString, project: approved.project, branch: approved.branch, endpoint: approved.endpoint,
      expires: approved.expires, verifiedAt: new Date().toISOString() };
  } catch { throw new Error('BLOCKED: isolated identity/login/expiry verification failed; no database connection permitted. Details suppressed.'); }
}
