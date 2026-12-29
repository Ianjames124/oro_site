import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

test('restored operational API serves guarded routes on loopback port 3000 without a database', { timeout: 45000 }, async () => {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', () => reject(new Error('Port 3000 unavailable; no existing process will be reused or stopped.')));
    probe.listen(3000, '127.0.0.1', resolve);
  });
  await new Promise<void>(resolve => probe.close(() => resolve()));
  // No --env-file and no inherited application secrets. The database address is deliberately unusable.
  const child = spawn(process.execPath, ['--experimental-strip-types', 'scripts/serve.ts'], {
    cwd: new URL('../', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
      NODE_ENV: 'test', PORT: '3000', DEV_API_HOST: '127.0.0.1', DEV_API_ALLOW_LAN: 'false',
      DATABASE_URL: 'postgres://test:test@127.0.0.1:1/not_a_database', APP_SECRET: randomBytes(32).toString('hex'),
      MAIL_PROVIDER: 'none', ALLOWED_ORIGINS: 'http://localhost:5173' },
  });
  let output = '', launchError = false;
  child.stdout.on('data', value => { output += value; });
  child.stderr.on('data', value => { output += value; });
  child.on('error', () => { launchError = true; });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const base = 'http://127.0.0.1:3000';
  try {
    for (let i = 0; i < 150 && !output.includes('on http://127.0.0.1:3000'); i++) {
      if (launchError || child.exitCode !== null) throw new Error('Isolated local test server failed to start; output withheld.');
      await delay(200);
    }
    assert.match(output, /on http:\/\/127\.0\.0\.1:3000/);
    const csrf = await fetch(base + '/csrf-token', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(csrf.status, 200);
    assert.equal(csrf.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(csrf.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(csrf.headers.get('cache-control'), 'no-store');
    assert.equal((await csrf.json()).success, true);
    assert.equal((await fetch(base + '/me')).status, 401);
    assert.equal((await fetch(base + '/admin/demo-batches')).status, 404);
    const denied = await fetch(base + '/csrf-token', { headers: { Origin: 'https://unapproved.invalid' } });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(base + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
});
