// Read-only Phase 2 verification. Starts and stops only its own local processes.
// Run from backend/: node scripts/verify-development.mjs
// Optional NEON_RUNTIME_PATH points to the approved cached Neon dev/runtime.js.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveApiBaseUrl } from '../../frontend/src/api/stagingApiConfig.js';
import axios from '../../frontend/node_modules/axios/index.js';

const backend = fileURLToPath(new URL('../', import.meta.url));
const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));
const env = { ...process.env, NODE_ENV: 'development', PORT: '3000', DEV_API_HOST: '127.0.0.1',
  DEV_API_ALLOW_LAN: 'false', PGOPTIONS: '-c default_transaction_read_only=on' };
const children = new Set();
const evidence = [];

async function freePort(port, host) {
  const server = createServer();
  await new Promise((yes, no) => {
    server.once('error', () => no(new Error(`Port ${port} is occupied; verification will not reuse or stop an existing process.`)));
    server.listen(port, host, yes);
  });
  await new Promise((yes) => server.close(yes));
}
function start(command, args, cwd = backend, childEnv = env) {
  const child = spawn(command, args, { cwd, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', (data) => { child.output += data; });
  child.stderr.on('data', (data) => { child.output += data; });
  child.on('error', () => { child.failed = true; });
  children.add(child);
  return child;
}
function npmDev(cwd = backend, childEnv = env) {
  return process.platform === 'win32'
    ? start(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd run dev'], cwd, childEnv)
    : start('npm', ['run', 'dev'], cwd, childEnv);
}
async function stop(child) {
  if (child.exitCode === null && child.pid) {
    // The PID comes only from a child spawned above, never a listener lookup.
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGTERM');
    for (let i = 0; i < 40 && child.exitCode === null; i++) await delay(100);
  }
  children.delete(child);
}
async function ready(child, url) {
  let lastStatus = 'no HTTP response';
  for (let i = 0; i < 60; i++) {
    if (child.failed || child.exitCode !== null) throw new Error('Verification child exited before readiness (output withheld to protect environment values).');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      lastStatus = `HTTP ${response.status}`;
      if (response.status === 200) return response;
    } catch { /* Allow startup and Neon cold-start time. */ }
    await delay(250);
  }
  const listening = /development\) on|neon-dev:ready|Local:/.test(child.output);
  throw new Error(`Local readiness/health timed out (${lastStatus}; startup banner=${listening}); child output withheld to protect environment values.`);
}
async function checkApi(child, label) {
  const response = await ready(child, 'http://127.0.0.1:3000/health');
  const health = await response.json();
  assert.equal(health.ok, true);
  assert.equal(health.postgres.ok, true);
  if (process.platform === 'win32') {
    const inspection = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      'Get-NetTCPConnection -State Listen -LocalPort 3000 -ErrorAction Stop | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress'],
    { windowsHide: true, encoding: 'utf8' });
    assert.equal(inspection.status, 0, 'Windows listener inspection must succeed');
    const result = JSON.parse(inspection.stdout);
    const listeners = Array.isArray(result) ? result : [result];
    assert.equal(listeners.length, 1, 'Exactly one port 3000 listener expected');
    assert.equal(listeners[0].LocalAddress, '127.0.0.1');
    evidence.push(`${label}: Windows reports exactly one loopback listener on port 3000`);
  }
  evidence.push(`${label}: port 3000 health HTTP 200; Neon PostgreSQL read-only health query passed`);
}

try {
  await freePort(3000, '127.0.0.1');
  const server = npmDev();
  await checkApi(server, 'npm run dev');
  assert.match(server.output, /http:\/\/127\.0\.0\.1:3000/);
  const duplicate = npmDev();
  for (let i = 0; i < 100 && duplicate.exitCode === null; i++) await delay(200);
  assert.notEqual(duplicate.exitCode, null, 'Duplicate startup must terminate');
  assert.notEqual(duplicate.exitCode, 0);
  assert.match(duplicate.output, /Port 3000 is already occupied/);
  await stop(duplicate);
  await checkApi(server, 'original listener after duplicate attempt');
  evidence.push('Duplicate startup refused with clear error; original listener stayed healthy');

  const base = resolveApiBaseUrl({ mode: 'development', configured: '' });
  assert.equal(base, 'http://localhost:3000');
  const webResponse = await axios.get(`${base}/health`, { headers: { Origin: 'http://localhost:5173' }, withCredentials: true, proxy: false });
  assert.equal(webResponse.status, 200);
  assert.equal(webResponse.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(webResponse.headers['access-control-allow-credentials'], 'true');
  assert.equal(webResponse.headers['x-content-type-options'], 'nosniff');
  assert.equal(webResponse.headers['cache-control'], 'no-store');
  const denied = await fetch(`${base}/health`, { headers: { Origin: 'https://unapproved.invalid' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const preflight = await fetch(`${base}/login`, { method: 'OPTIONS', headers: {
    Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-csrf-token',
  } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-CSRF-Token/i);
  const csrf = await fetch(`${base}/csrf-token`, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(csrf.status, 200);
  assert.equal(typeof (await csrf.json()).data.csrf_token, 'string');
  assert.match(csrf.headers.get('set-cookie'), /oroconnect_csrf=/);
  evidence.push('Web resolver + Axios reached backend; exact credentialed CORS, denied foreign origin, CSRF-header preflight passed');

  await freePort(5173, 'localhost');
  const web = npmDev(frontend, { ...process.env, NODE_ENV: 'development' });
  await ready(web, 'http://localhost:5173');
  const module = await fetch('http://localhost:5173/src/api/stagingApiConfig.js');
  assert.match(await module.text(), /http:\/\/localhost:3000/);
  evidence.push('npm run dev in frontend served HTTP 200 on localhost:5173 and the port 3000 configuration module');
  await stop(web);
  await stop(server);
  await freePort(3000, '127.0.0.1');

  if (process.env.NEON_RUNTIME_PATH) {
    const runtimeUrl = pathToFileURL(process.env.NEON_RUNTIME_PATH).href;
    const source = `import { startRuntime } from ${JSON.stringify(runtimeUrl)}; await startRuntime({source:'./src/index.ts',port:{mode:'explicit',port:3000},hostname:'127.0.0.1'});`;
    const neon = start(process.execPath, ['--experimental-strip-types', '--env-file=.env', '--input-type=module', '-e', source]);
    await checkApi(neon, 'Neon native runtime with explicit loopback binding');
    assert.match(neon.output, /neon-dev:ready 3000/);
    await stop(neon);
    await freePort(3000, '127.0.0.1');
  }
  for (const item of evidence) console.log(`PASS: ${item}`);
} catch (error) {
  for (const item of evidence) console.log(`PASS: ${item}`);
  console.error(`FAIL: ${error instanceof assert.AssertionError ? 'A verification assertion failed: ' + error.message : error.message}`);
  process.exitCode = 1;
} finally {
  for (const child of children) await stop(child);
}
