// Isolated-only CLI. Default planning is database-enforced read-only.
// Mutations require a separate reviewed approval manifest; backend/.env is never a target.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { verifiedIsolatedTarget } from './isolated-target.mjs';
import { loadMigrations, dryRun, applyMigrations, baselineHistory, validateApproval, type MutationApproval } from './migration-core.ts';

let client: pg.Client | undefined;
try {
  const args = process.argv.slice(2);
  const modes = args.filter(a => ['--dry-run','--apply','--baseline'].includes(a));
  if (modes.length > 1 || args.some(a => !['--dry-run','--apply','--baseline'].includes(a) && !a.startsWith('--approval=') && !/^--through=\d{3}$/.test(a)))
    throw new Error('Usage: migrate.ts [--dry-run|--apply|--baseline] [--through=NNN] [--approval=path]');
  if (args.filter(a => a.startsWith('--approval=')).length>1 || args.filter(a => a.startsWith('--through=')).length>1) throw new Error('Duplicate options');
  const mode = modes[0] ?? '--dry-run';
  const all = loadMigrations(join(import.meta.dirname,'../migrations'));
  const through = Number(args.find(a => a.startsWith('--through='))?.split('=')[1] ?? all.length);
  if (through<1 || through>all.length) throw new Error('Unknown migration version');
  const files = all.slice(0,through);
  let approval: MutationApproval | undefined;
  if (mode !== '--dry-run') {
    const path = args.find(a => a.startsWith('--approval='))?.slice('--approval='.length);
    if (!path) throw new Error('Separate owner approval required before any Phase 5 database mutation');
    approval = JSON.parse(readFileSync(path,'utf8'));
    if (approval?.approved !== true) throw new Error('Approval manifest is not authorized');
  } else if (args.some(a => a.startsWith('--approval='))) throw new Error('Dry-run does not accept mutation approval');
  const target = await verifiedIsolatedTarget();
  if (approval) validateApproval(approval,target,mode.slice(2),files);
  client = new pg.Client({ connectionString: target.connectionString, connectionTimeoutMillis:10000, statement_timeout:120000 });
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const hasUsers = (await client.query("SELECT to_regclass('public.users') AS users")).rows[0].users;
  if (hasUsers && Number((await client.query("SELECT count(*)::text AS n FROM public.users WHERE email IS NULL OR email NOT LIKE '%@phase3.example.invalid'")).rows[0].n))
    throw new Error('Non-test accounts present');
  await client.query('COMMIT');
  if (mode === '--dry-run') {
    const result = await dryRun(client,files);
    mkdirSync(new URL('../../.cache/phase5/',import.meta.url),{recursive:true});
    const {connectionString: _private,...identity} = target;
    writeFileSync(new URL('../../.cache/phase5/migration-plan.json',import.meta.url),JSON.stringify({ identity,...result },null,2));
    console.log(JSON.stringify({identity,pending:result.pending,unverified:result.unverified,baselineRequired:result.baselineRequired,
      fingerprint:result.fingerprint,stateFingerprint:result.stateFingerprint,readOnly:true},null,2));
  } else {
    const result = mode==='--baseline'
      ? await baselineHistory(client,files,approval!.state_fingerprint)
      : await applyMigrations(client,files,approval!.state_fingerprint);
    console.log(`${mode.slice(2)} completed on ${target.branch}: ${result.join(', ') || 'no pending migrations'}`);
  }
} catch (error) {
  const code = (error as {code?:string}).code;
  console.error(code ? `Migration operation stopped (code ${/^[A-Z0-9_]+$/.test(code)?code:'suppressed'}); details suppressed.`
    : 'Migration operation stopped: validate options, explicit approval, identity, ledger/checksums and reviewed plan. No automatic fallback.');
  process.exitCode=1;
} finally { if(client){await client.query('ROLLBACK').catch(()=>{});await client.end().catch(()=>{});} }
