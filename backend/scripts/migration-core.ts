import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Database {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, any>[] }>;
}
export type Migration = { name: string; version: number; path: string; sha256: string; sql: string; statements: string[] };
export const checksum = (sql: string) => createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
export const quote = (identifier: string) => '"' + identifier.replaceAll('"', '""') + '"';
export const LOCK_ID = 8070421;
const NAME = /^(\d{3})_[a-z0-9_]+\.sql$/;

/** Split trusted migration SQL without confusing PL/pgSQL bodies, quoted strings or comments for transaction control. */
export function splitSql(sql: string): string[] {
  const parts: string[] = []; let part = ''; let i = 0;
  while (i < sql.length) {
    if (sql.startsWith('--', i)) { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; part += ' '; continue; }
    if (sql.startsWith('/*', i)) {
      let depth = 1; i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; } else i++;
      }
      if (depth) throw new Error('Unclosed SQL comment'); part += ' '; continue;
    }
    const dollar = sql.slice(i).match(/^\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$/)?.[0];
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      if (end < 0) throw new Error('Unclosed dollar-quoted SQL body');
      part += sql.slice(i, end + dollar.length); i = end + dollar.length; continue;
    }
    if (sql[i] === "'" || sql[i] === '"') {
      const mark = sql[i]; const start = i++; let closed = false;
      const escaped = mark === "'" && /(?:^|\W)E$/i.test(part);
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') { i += 2; continue; }
        if (sql[i++] === mark) { if (sql[i] === mark) i++; else { closed = true; break; } }
      }
      if (!closed) throw new Error('Unclosed SQL quote'); part += sql.slice(start, i); continue;
    }
    if (sql[i] === ';') { if (part.trim()) parts.push(part.trim()); part = ''; i++; } else part += sql[i++];
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}

export function prepareMigration(path: string, sql: string): Migration {
  const name = path.split(/[\\/]/).at(-1)!; const match = name.match(NAME);
  if (!match || Number(match[1]) < 1) throw new Error('Invalid migration name');
  const statements = splitSql(sql);
  // 009's already-reviewed SQL has its own wrapper. Keep the file byte-identical,
  // but let the runner own that single outer transaction so history is atomic.
  if (/^BEGIN$/i.test(statements[0] ?? '') && /^COMMIT$/i.test(statements.at(-1) ?? '')) { statements.shift(); statements.pop(); }
  for (const statement of statements) {
    if (/^(BEGIN|COMMIT|END|ROLLBACK|START\s+TRANSACTION|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/i.test(statement)
      || /^(SET|RESET)\b/i.test(statement) && !/^SET\s+LOCAL\s+(lock_timeout|statement_timeout)\s*=/i.test(statement)
      || /^(VACUUM|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|COPY)\b/i.test(statement)
      || /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(statement))
      throw new Error(`Unsupported transaction/session operation in ${name}`);
    if (/\bENGINE\s*=\s*InnoDB|\bAUTO_INCREMENT\b|^DELIMITER\b|\bON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(statement))
      throw new Error(`Non-PostgreSQL migration: ${name}`);
  }
  if (!statements.length) throw new Error(`Empty migration: ${name}`);
  return { name, version: Number(match[1]), path, sql, sha256: checksum(sql), statements };
}

export function loadMigrations(dir: string): Migration[] {
  const paths = readdirSync(dir).filter(f => NAME.test(f)).map(f => join(dir, f));
  // Explicit reviewed proposal list: never discover arbitrary proposed SQL automatically.
  paths.push(join(dir, 'proposed', '009_auth_challenge_binding.sql'), join(dir, 'proposed', '010_masterlist_integrity.sql'));
  return validateOrder(paths.map(p => prepareMigration(p, readFileSync(p, 'utf8'))));
}
export function validateOrder(files: Migration[]): Migration[] {
  const sorted = [...files].sort((a,b) => a.version - b.version);
  sorted.forEach((m,i) => { if (m.version !== i+1) throw new Error('Migration versions must be unique and contiguous starting at 001'); });
  return sorted;
}

export async function readHistory(db: Database, schema = 'public') {
  const table = `${quote(schema)}.schema_migrations`;
  const exists = (await db.query('SELECT to_regclass($1) AS ledger', [table])).rows[0]?.ledger;
  if (!exists) return { exists: false, modern: false, rows: [] as Record<string, any>[] };
  const columns = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='schema_migrations'`, [schema])).rows.map(r => r.column_name);
  if (!columns.includes('name') || !columns.includes('applied_at')) throw new Error('Unrecognized migration ledger');
  const modern = ['source_sha256','evidence_kind','reviewed_at'].every(c => columns.includes(c));
  const rows = (await db.query(`SELECT name,applied_at${modern ? ',source_sha256,evidence_kind,reviewed_at' : ''} FROM ${table} ORDER BY name`)).rows;
  return { exists: true, modern, rows };
}

export function planHistory(files: Migration[], history: Awaited<ReturnType<typeof readHistory>>) {
  const byName = new Map(files.map(m => [m.name,m]));
  const applied = new Set<string>(); const unverified: string[] = [];
  for (const row of history.rows) {
    const file = byName.get(row.name);
    if (!file || applied.has(row.name)) throw new Error('Unknown or duplicate migration history');
    applied.add(row.name);
    if (!row.source_sha256) unverified.push(row.name);
    else if (row.source_sha256 !== file.sha256) throw new Error(`Migration checksum mismatch: ${file.name}`);
    else if (!['executed','reviewed_baseline'].includes(row.evidence_kind)) throw new Error('Unrecognized migration evidence');
  }
  let gap = false;
  for (const file of files) {
    if (!applied.has(file.name)) gap = true;
    else if (gap) throw new Error('Migration history has a gap or out-of-order version');
  }
  return { applied: [...applied], unverified, pending: files.filter(f => !applied.has(f.name)).map(f => f.name) };
}

export async function catalogSnapshot(db: Database, schema = 'public') {
  const tables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename`, [schema])).rows.map(r => String(r.tablename));
  const columns = (await db.query(`SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,is_identity
    FROM information_schema.columns WHERE table_schema=$1 ORDER BY table_name,ordinal_position`, [schema])).rows;
  const constraints = (await db.query(`SELECT t.relname,c.conname,c.contype,c.convalidated,pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=$1 ORDER BY t.relname,c.conname`, [schema])).rows;
  const indexes = (await db.query(`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=$1 ORDER BY tablename,indexname`, [schema])).rows;
  const triggers = (await db.query(`SELECT t.relname,g.tgname,pg_get_triggerdef(g.oid) AS definition FROM pg_trigger g
    JOIN pg_class t ON t.oid=g.tgrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=$1 AND NOT g.tgisinternal ORDER BY t.relname,g.tgname`, [schema])).rows;
  const functions = (await db.query(`SELECT p.proname,pg_get_functiondef(p.oid) AS definition FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.prokind='f' ORDER BY p.proname,p.oid`, [schema])).rows;
  const counts: Record<string,string> = {};
  for (const table of tables) counts[table] = String((await db.query(`SELECT count(*)::text AS n FROM ${quote(schema)}.${quote(table)}`)).rows[0].n);
  const history = await readHistory(db, schema);
  const structure = { tables, columns, constraints, indexes, triggers, functions };
  return { ...structure, counts, history, fingerprint: checksum(JSON.stringify(structure)), stateFingerprint: checksum(JSON.stringify({ structure,counts,history })) };
}

export async function dryRun(db: Database, files: Migration[]) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const snapshot = await catalogSnapshot(db);
    const plan = planHistory(files, snapshot.history);
    await db.query('COMMIT');
    return { ...plan, fingerprint: snapshot.fingerprint, stateFingerprint: snapshot.stateFingerprint,
      tables: snapshot.tables.length, baselineRequired: plan.unverified.length > 0 || (!plan.applied.length && snapshot.tables.length > 0),
      sources: files.map(({ name,sha256 }) => ({ name,sha256 })), snapshot };
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
}

async function ledgerDDL(db: Database, schema: string) {
  const table = `${quote(schema)}.schema_migrations`;
  await db.query(`CREATE TABLE IF NOT EXISTS ${table} (name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now(),
    source_sha256 text CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
    evidence_kind text CHECK(evidence_kind IN ('executed','reviewed_baseline')),reviewed_at timestamptz)`);
  await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS source_sha256 text CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
    ADD COLUMN IF NOT EXISTS evidence_kind text CHECK(evidence_kind IN ('executed','reviewed_baseline')),
    ADD COLUMN IF NOT EXISTS reviewed_at timestamptz`);
}
export async function withMigrationLock<T>(db: Database, work: () => Promise<T>): Promise<T> {
  const lock = (await db.query(`SELECT pg_try_advisory_lock(${LOCK_ID}) AS locked`)).rows[0]?.locked;
  if (!lock) throw new Error('Another migration operation holds the lock');
  try { return await work(); } finally { await db.query(`SELECT pg_advisory_unlock(${LOCK_ID})`); }
}
export async function transaction<T>(db: Database, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='120s'");
    const result = await work(); await db.query('COMMIT'); return result;
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
}

/** Call only after independently validated target and explicit mutation approval. */
export async function applyMigrations(db: Database, files: Migration[], expectedState: string) {
  return withMigrationLock(db, () => transaction(db, async () => {
    const snapshot = await catalogSnapshot(db);
    if (snapshot.stateFingerprint !== expectedState) throw new Error('Target changed since reviewed plan');
    const plan = planHistory(files,snapshot.history);
    if (plan.unverified.length || (!plan.applied.length && snapshot.tables.length)) throw new Error('Explicit reviewed baseline required; existing schema is never replayed automatically');
    if (!plan.pending.length) return [];
    await ledgerDDL(db, 'public');
    await db.query('SET LOCAL search_path TO public, pg_catalog');
    for (const file of files.filter(f => plan.pending.includes(f.name))) {
      for (const statement of file.statements) await db.query(statement);
      await db.query(`INSERT INTO public.schema_migrations(name,source_sha256,evidence_kind) VALUES($1,$2,'executed')`, [file.name,file.sha256]);
    }
    return plan.pending;
  }));
}

/** Attests reviewed current schema equivalence, never fabricates an original execution checksum/date. */
export async function baselineHistory(db: Database, files: Migration[], expectedState: string) {
  return withMigrationLock(db, () => transaction(db, async () => {
    const snapshot = await catalogSnapshot(db);
    if (snapshot.stateFingerprint !== expectedState) throw new Error('Target changed since baseline review');
    planHistory(files, snapshot.history);
    if (!snapshot.tables.length) throw new Error('Cannot baseline an empty schema');
    await ledgerDDL(db,'public');
    for (const file of files) {
      await db.query(`INSERT INTO public.schema_migrations(name,source_sha256,evidence_kind,reviewed_at)
        VALUES($1,$2,'reviewed_baseline',now()) ON CONFLICT(name) DO UPDATE SET
        source_sha256=EXCLUDED.source_sha256,evidence_kind='reviewed_baseline',reviewed_at=now()
        WHERE schema_migrations.source_sha256 IS NULL`, [file.name,file.sha256]);
    }
    return files.map(f => f.name);
  }));
}

export type MutationApproval = { approved: boolean; action: string; project: string; branch: string; endpoint: string;
  expires_at: string; state_fingerprint: string; sources: {name: string; sha256: string}[]; review_reference: string };
export function validateApproval(value: MutationApproval, target: {project:string;branch:string;endpoint:string;expires:string}, action: string, files: {name:string;sha256:string}[], now=Date.now()) {
  if (value?.approved !== true || value.action !== action || value.project !== target.project || value.branch !== target.branch
    || value.endpoint !== target.endpoint || !value.review_reference?.trim() || !/^[a-f0-9]{64}$/.test(value.state_fingerprint)
    || !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at)<=now || Date.parse(value.expires_at)>Date.parse(target.expires)
    || JSON.stringify(value.sources) !== JSON.stringify(files.map(({name,sha256})=>({name,sha256}))))
    throw new Error('Explicit matching, unexpired migration/test approval required');
  return value;
}
