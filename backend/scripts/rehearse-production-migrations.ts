// Rehearses migrations 009, 011 and 012 on a DISPOSABLE branch cloned from production. Never touches production.
//
//   $env:NODE_ENV='test'; $env:MAIL_PROVIDER='none'
//   node --experimental-strip-types --env-file=.env.test scripts/rehearse-production-migrations.ts
//
// Safety, in order:
//   1. assertDisposableTestTarget(): NODE_ENV=test, the SERVER reports a non-registry endpoint, the URL names that same
//      endpoint, NEON_BRANCH_ID is not a known real branch, and the database carries the disposable marker.
//   2. The target identity is verified AGAIN immediately before each migration (a fresh connection each time).
//   3. Each migration runs in its own transaction together with its ledger row. 010 is never applied (separate approval).
// Prints checksums, ledger state and counts only; no connection string, credential or row content.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

const FILES = ["009_auth_challenge_binding.sql", "011_user_notification_read_state.sql", "012_resident_verification_codes.sql"] as const;

function shape(client: pg.Client) {
  return client.query(`
    SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE')::int AS tables,
           (SELECT count(*) FROM information_schema.columns WHERE table_schema='public')::int AS columns,
           (SELECT count(*) FROM pg_indexes WHERE schemaname='public')::int AS indexes,
           (SELECT count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace)::int AS constraints,
           (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE NOT t.tgisinternal AND n.nspname='public')::int AS triggers,
           (SELECT count(*) FROM schema_migrations)::int AS ledger`).then((r) => r.rows[0] as Record<string, number>);
}

console.log("target check before anything else...");
await assertDisposableTestTarget();
console.log("  OK: disposable, marked, server-verified target (not production, not clean development).");

for (const name of FILES) {
  await assertDisposableTestTarget(); // identity verified again right before every migration
  const sql = readFileSync(new URL("../migrations/proposed/" + name, import.meta.url), "utf8");
  const sha = createHash("sha256").update(sql).digest("hex");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL, statement_timeout: 60_000 });
  await client.connect();
  try {
    const before = await shape(client);
    const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
    if (done.rowCount) { console.log(`${name}: already recorded, skipped`); continue; }
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
    const after = await shape(client);
    const delta = Object.fromEntries(Object.keys(after).map((k) => [k, `${before[k]} -> ${after[k]}`]));
    console.log(`${name}: APPLIED  sha256=${sha}`);
    console.log(`   ${Object.entries(delta).map(([k, v]) => `${k} ${v}`).join(" | ")}`);
  } finally { await client.end(); }
}
console.log("done. Migration 010 was NOT applied (it needs separate approval).");
process.exit(0);
