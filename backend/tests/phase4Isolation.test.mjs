import test from 'node:test';
import assert from 'node:assert/strict';
import { approved, validateTarget } from '../scripts/phase4-isolation.mjs';
const connection = `postgresql://synthetic:fixture@${approved.host}/neondb?sslmode=require`;
const original = 'postgresql://synthetic:fixture@ep-patient-bonus-bit1z6o9.c-5.ap-southeast-1.aws.neon.tech/neondb';
const receipt = { schema_only: true, approval: 'phase3-isolated-only', project_id: approved.project,
  branch_id: approved.branch, endpoint_id: approved.endpoint, host: approved.host,
  init_source: 'parent-schema', expires_at: approved.expires };
const live = { id: approved.branch, project_id: approved.project, name: approved.name,
  primary: false, default: false, init_source: 'parent-schema', current_state: 'ready', expires_at: approved.expires };
const now = Date.parse('2026-12-18T00:00:00Z');
test('approved direct and pooled URLs require certificate validation', () => {
  for (const url of [connection, connection.replace('.c-5.', '-pooler.c-5.')])
    assert.equal(new URL(validateTarget(url, original, receipt, live, now)).searchParams.get('sslmode'), 'verify-full');
});
test('operational endpoint and alternate connection overrides are refused', () => {
  for (const url of [original, connection + '&host=production', connection.replace('sslmode=require', 'sslmode=disable'), connection.replace('/neondb', '/other')])
    assert.throws(() => validateTarget(url, original, receipt, live, now));
  assert.throws(() => validateTarget(connection, connection.replace('.c-5.', '-pooler.c-5.'), receipt, live, now));
});
test('wrong project, branch, schema provenance, or expired approval fail closed', () => {
  for (const patch of [{ project_id: 'other' }, { id: 'br-production' }, { primary: true }, { default: true },
    { init_source: 'parent-data' }, { expires_at: '2027-01-01T00:00:00Z' }])
    assert.throws(() => validateTarget(connection, original, receipt, { ...live, ...patch }, now));
  assert.throws(() => validateTarget(connection, original, { ...receipt, schema_only: false }, live, now));
  assert.throws(() => validateTarget(connection, original, receipt, live, Date.parse(approved.expires)));
});
