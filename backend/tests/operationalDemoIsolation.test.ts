import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AppEnv } from '../src/middleware/auth.ts';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/not_a_database';
process.env.APP_SECRET = randomBytes(32).toString('hex');
process.env.MAIL_PROVIDER = 'none';
const { Hono } = await import('hono');
const { registerRoutes } = await import('../src/routes.ts');
const { getAllResidents } = await import('../src/http/controllers/residentController.ts');
const { errorHandler } = await import('../src/middleware/security.ts');
const { pool } = await import('../src/database/pool.ts');
const { listMasterlist } = await import('../src/services/residentService.ts');

test('operational route table has no DEMO endpoint; direct requests return 404', async () => {
  const app = new Hono<AppEnv>(); registerRoutes(app);
  assert.equal(app.routes.some(route => /demo|synthetic/i.test(route.path)), false);
  assert.equal((await app.request('/admin/demo-batches')).status, 404);
  assert.equal((await app.request('/demo-accounts')).status, 404);
});

test('include_demo=true is rejected before database access', async () => {
  const app = new Hono<AppEnv>(); app.onError(errorHandler); app.get('/residents', getAllResidents);
  assert.equal((await app.request('/residents?include_demo=true')).status, 422);
});

test('operational masterlist always sends the synthetic exclusion, including untyped legacy callers', async () => {
  const original = pool.query;
  const queries: { sql: string; values: unknown[] }[] = [];
  // Substitute only the database boundary. No socket or record is used.
  pool.query = (async (sql: string, values: unknown[]) => {
    queries.push({ sql, values });
    return { rows: sql.includes('count(*)') ? [{ total: '0' }] : [] };
  }) as typeof pool.query;
  try {
    const filters = { limit: 10, offset: 0, includeDemo: true };
    const result = await listMasterlist(filters);
    assert.deepEqual(result, { residents: [], total: 0 });
    assert.equal(queries.length, 2);
    for (const query of queries) {
      assert.match(query.sql, /NOT EXISTS[\s\S]*synthetic_demo_accounts/);
      assert.equal(query.values[4], true);
    }
  } finally { pool.query = original; }
});
