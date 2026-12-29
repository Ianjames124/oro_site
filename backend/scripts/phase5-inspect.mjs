// Catalogs and aggregate counts only. PostgreSQL enforces a read-only snapshot.
import { mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { verifiedIsolatedTarget } from './isolated-target.mjs';

const root = new URL('../', import.meta.url);
const out = new URL('../.cache/phase5/', root);
const quote = value => '"' + value.replaceAll('"', '""') + '"';
let client;
let stage = 'target identity';
try {
  const target = await verifiedIsolatedTarget();
  stage = 'database connection';
  client = new pg.Client({ connectionString: target.connectionString, connectionTimeoutMillis: 10000, statement_timeout: 30000 });
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const query = async (sql, params) => { stage = sql.replace(/\s+/g, ' ').slice(0, 110); return (await client.query(sql, params)).rows; };
  const identity = await query(`SELECT current_database() AS database, current_setting('server_version') AS version,
    current_setting('transaction_read_only') AS read_only`);
  const tables = await query(`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  const nonSystemTables = await query(`SELECT schemaname,tablename FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_toast%'
    ORDER BY schemaname,tablename`);
  const columns = await query(`SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,is_identity
    FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position`);
  const constraints = await query(`SELECT c.conrelid::regclass::text AS table_name,c.conname,c.contype,c.convalidated,
    pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
    WHERE n.nspname='public' ORDER BY table_name,c.conname`);
  const indexes = await query(`SELECT t.relname AS table_name,i.relname AS name,x.indisvalid,x.indisready,
    pg_get_indexdef(x.indexrelid) AS definition FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
    JOIN pg_class t ON t.oid=x.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname='public' ORDER BY t.relname,i.relname`);
  const triggers = await query(`SELECT c.relname AS table_name,t.tgname,pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`);
  const functions = await query(`SELECT p.proname,p.prosecdef AS security_definer,p.proconfig,pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind='f' ORDER BY p.proname`);
  const permissions = await query(`SELECT r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolbypassrls,
    has_schema_privilege(current_user,'public','CREATE') AS schema_create,
    has_table_privilege(current_user,'public.users','INSERT,UPDATE,DELETE') AS user_write
    FROM pg_roles r WHERE r.rolname=current_user`);
  const rowCounts = {};
  for (const { tablename } of tables) rowCounts[tablename] = Number((await query(`SELECT count(*)::text AS n FROM public.${quote(tablename)}`))[0].n);
  const nonSyntheticUsers = Number((await query("SELECT count(*)::text AS n FROM users WHERE email IS NULL OR email NOT LIKE '%@phase3.example.invalid'"))[0].n);
  const userStates = await query('SELECT role,verification_status,count(*)::int AS count FROM users GROUP BY role,verification_status ORDER BY role,verification_status');
  const ledger = tables.some(t => t.tablename === 'schema_migrations')
    ? await query('SELECT name,applied_at FROM public.schema_migrations ORDER BY name') : null;
  const fks = await query(`SELECT c.conname,src.relname AS source,dst.relname AS target,
    ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.ord) AS source_columns,
    ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.ord) AS target_columns
    FROM pg_constraint c JOIN pg_class src ON src.oid=c.conrelid JOIN pg_class dst ON dst.oid=c.confrelid
    WHERE c.contype='f' AND src.relnamespace='public'::regnamespace AND dst.relnamespace='public'::regnamespace ORDER BY src.relname,c.conname`);
  const orphans = [];
  for (const fk of fks) {
    const complete = fk.source_columns.map(c => `s.${quote(c)} IS NOT NULL`).join(' AND ');
    const match = fk.source_columns.map((c,i) => `s.${quote(c)}=d.${quote(fk.target_columns[i])}`).join(' AND ');
    const n = Number((await query(`SELECT count(*)::text AS n FROM public.${quote(fk.source)} s WHERE ${complete} AND NOT EXISTS (SELECT 1 FROM public.${quote(fk.target)} d WHERE ${match})`))[0].n);
    orphans.push({ constraint: fk.conname, table: fk.source, count: n });
  }
  const integrity = {
    residentDocumentUnlinked: await query(`SELECT count(*)::int AS count FROM resident_documents d WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text=d.user_id)`),
    masterlistStates: await query('SELECT masterlist_status,record_source,count(*)::int AS count FROM residents GROUP BY masterlist_status,record_source'),
    duplicateEmails: await query('SELECT count(*)::int AS groups FROM (SELECT lower(email) FROM users GROUP BY lower(email) HAVING count(*)>1) s'),
    ambiguousNames: await query("SELECT count(*)::int AS groups FROM (SELECT lower(coalesce(first_name,'')),lower(coalesce(middle_name,'')),lower(coalesce(last_name,'')),lower(coalesce(suffix,'')) FROM residents GROUP BY 1,2,3,4 HAVING count(*)>1) s"),
  };
  const plans = {};
  for (const [label, sql] of Object.entries({
    user_lookup: "SELECT id FROM users WHERE lower(email)=lower('phase5-plan@phase3.example.invalid')",
    masterlist_match: "SELECT id FROM residents WHERE lower(coalesce(first_name,''))='synthetic' AND lower(coalesce(middle_name,''))='' AND lower(coalesce(last_name,''))='phase5' AND lower(coalesce(suffix,''))=''",
    appointment_availability: "SELECT start_time,end_time FROM appointments WHERE appointment_date=DATE '2026-12-21' AND status IN ('pending','approved','completed') ORDER BY start_time",
  })) plans[label] = await query('EXPLAIN (FORMAT JSON) ' + sql);
  await client.query('COMMIT');
  const sourceTables = new Set();
  const sourceFiles = readdirSync(new URL('migrations/', root)).filter(f => /^\d{3}_.*\.sql$/.test(f));
  sourceFiles.push('proposed/009_auth_challenge_binding.sql');
  const hashes = {};
  for (const f of sourceFiles) {
    const sql = readFileSync(new URL('migrations/' + f, root), 'utf8');
    hashes[f] = createHash('sha256').update(sql).digest('hex');
    for (const m of sql.matchAll(/^CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_]+)/gm)) sourceTables.add(m[1]);
  }
  const liveTables = tables.map(t => t.tablename);
  const comparison = { expected: [...sourceTables].sort(), missing: [...sourceTables].filter(t => !liveTables.includes(t)), extra: liveTables.filter(t => !sourceTables.has(t)) };
  const { connectionString: _private, ...safeTarget } = target;
  const report = { target: safeTarget, identity, tables, nonSystemTables, columns, constraints, indexes, triggers, functions, permissions,
    rowCounts, nonSyntheticUsers, userStates, ledger, orphans, integrity, plans, sourceHashes: hashes, comparison };
  mkdirSync(out, { recursive: true });
  writeFileSync(new URL('schema-inspection.json', out), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ target: safeTarget, tableCount: tables.length, expectedTables: sourceTables.size,
    missing: comparison.missing, extra: comparison.extra, ledgerRows: ledger?.length ?? null,
    nonSyntheticUsers, populatedTables: Object.entries(rowCounts).filter(([,n]) => n),
    foreignKeys: orphans.length, orphanCount: orphans.reduce((n,r) => n+r.count,0),
    constraints: constraints.length, indexes: indexes.length, triggers: triggers.length, functions: functions.length,
    permissions, integrity, userStates }, null, 2));
} catch (error) { console.error(`Isolated inspection failed at ${stage}; code ${/^[A-Z0-9_]+$/.test(error?.code ?? '') ? error.code : 'unavailable'}. Details suppressed. No write statements issued.`); process.exitCode = 1; }
finally { if (client) { await client.query('ROLLBACK').catch(() => {}); await client.end().catch(() => {}); } }
