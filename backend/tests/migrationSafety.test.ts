import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { checksum, splitSql, prepareMigration, validateOrder, planHistory, dryRun, withMigrationLock,
  transaction, applyMigrations, baselineHistory, catalogSnapshot, validateApproval, loadMigrations, type Database } from '../scripts/migration-core.ts';
import { feeReadiness,seedOfficialFees,OFFICIAL_FEES } from '../scripts/bootstrap-core.ts';

const files=[prepareMigration('001_first.sql','CREATE TABLE first(id integer PRIMARY KEY);'),prepareMigration('002_second.sql','CREATE TABLE second(id integer PRIMARY KEY);')];
function fake(options:{tables?:string[];rows?:Record<string,any>[];modern?:boolean;fail?:string;locked?:boolean}={}) {
  const sqls:string[]=[];const writes:string[]=[];
  const db:Database={async query(sql,values){
    sqls.push(sql);
    if(/^(CREATE|ALTER|INSERT|UPDATE|DELETE)\b/.test(sql))writes.push(sql);
    if(options.fail&&sql.includes(options.fail))throw Object.assign(new Error('injected failure'),{code:'23514'});
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:options.locked??true}]};
    if(sql.includes('FROM pg_tables'))return {rows:(options.tables??[]).map(tablename=>({tablename}))};
    if(sql.includes('to_regclass'))return {rows:[{ledger:options.rows===undefined?null:'schema_migrations'}]};
    if(sql.includes("table_name='schema_migrations'"))return {rows:['name','applied_at',...(options.modern?['source_sha256','evidence_kind','reviewed_at']:[])].map(column_name=>({column_name}))};
    if(sql.includes('SELECT name,applied_at'))return {rows:options.rows??[]};
    if(sql.startsWith('SELECT count(*)'))return {rows:[{n:'0'}]};
    if(sql.startsWith('INSERT INTO public.schema_migrations'))options.rows?.push({name:values![0],source_sha256:values![1],evidence_kind:'executed'});
    return {rows:[]};
  }};
  return {db,sqls,writes};
}
test('SQL lexer preserves function bodies, nested comments, escaped quotes and string semicolons',()=>{
  const sql="/* outer /* inner */ comment */ CREATE FUNCTION f() RETURNS text AS $$ BEGIN RETURN 'a;--b'; END; $$ LANGUAGE plpgsql; SELECT 'a'';b'; -- end";
  assert.equal(splitSql(sql).length,2);assert.match(splitSql(sql)[0],/BEGIN RETURN 'a;--b'; END;/);
  assert.equal(splitSql("SELECT E'a\\';b'; SELECT 2;").length,2);
  for(const s of ["SELECT 'open",'/* open','SELECT $$open'])assert.throws(()=>splitSql(s));
});
test('migration 009 outer wrapper is removed in memory; file remains unchanged and no nested commit survives',()=>{
  const p=join(import.meta.dirname,'../migrations/proposed/009_auth_challenge_binding.sql');const raw=readFileSync(p,'utf8');
  const m=prepareMigration(p,raw);assert.ok(m.statements.some(s=>s.startsWith('ALTER TABLE')));
  assert.ok(m.statements.every(s=>! /^(BEGIN|COMMIT)\b/.test(s)));assert.equal(readFileSync(p,'utf8'),raw);
});
test('unsupported transaction control/session escapes and nontransactional DDL fail before connection',()=>{
  for(const sql of ['CREATE TABLE a(x int); COMMIT;','ROLLBACK;','SET search_path TO other;','CREATE INDEX CONCURRENTLY a ON t(x);','CREATE TABLE x(id INT AUTO_INCREMENT);'])
    assert.throws(()=>prepareMigration('001_bad.sql',sql));
});
test('ordering refuses duplicate versions and missing predecessors',()=>{
  assert.deepEqual(validateOrder([...files].reverse()).map(f=>f.version),[1,2]);
  assert.throws(()=>validateOrder([files[0],{...files[1],version:1}]));assert.throws(()=>validateOrder([files[1]]));
});
test('checksum is stable across LF/CRLF but detects content edits',()=>{
  assert.equal(checksum('a\r\nb\r\n'),checksum('a\nb\n'));assert.notEqual(checksum('SELECT 1;'),checksum('SELECT 2;'));
});
test('legacy history is unverified; checksum mismatch, unknown names and ordering gaps stop planning',()=>{
  assert.deepEqual(planHistory(files,{exists:true,modern:false,rows:[{name:files[0].name}]}).unverified,[files[0].name]);
  for(const rows of [[{name:files[0].name,source_sha256:'0'.repeat(64)}],[{name:'099_unknown.sql'}],[{name:files[1].name}]])
    assert.throws(()=>planHistory(files,{exists:true,modern:true,rows}));
});
test('dry-run with absent ledger is one read-only transaction with no DDL, DML or advisory lock',async()=>{
  const f=fake();const result=await dryRun(f.db,files);assert.deepEqual(result.pending,files.map(f=>f.name));
  assert.equal(f.sqls[0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');assert.equal(f.sqls.at(-1),'COMMIT');
  assert.deepEqual(f.writes,[]);assert.ok(f.sqls.every(s=>!s.includes('advisory')));
});
test('dry-run does not retrofit a legacy ledger and rolls back on checksum failure',async()=>{
  const f=fake({tables:['schema_migrations'],rows:[{name:files[0].name}]});assert.equal((await dryRun(f.db,files)).baselineRequired,true);assert.deepEqual(f.writes,[]);
  const bad=fake({rows:[{name:files[0].name,source_sha256:'bad'}],modern:true});await assert.rejects(dryRun(bad.db,files));assert.equal(bad.sqls.at(-1),'ROLLBACK');
});
test('concurrent migration lock refusal occurs before BEGIN or DDL',async()=>{
  const f=fake({locked:false});await assert.rejects(withMigrationLock(f.db,async()=>{throw Error('must not run');}));
  assert.equal(f.sqls.length,1);assert.deepEqual(f.writes,[]);
});
test('apply holds the lock before creating history and records SQL and checksum in one transaction',async()=>{
  const f=fake();const snapshot=await catalogSnapshot(f.db);f.sqls.length=0;
  assert.deepEqual(await applyMigrations(f.db,files,snapshot.stateFingerprint),files.map(f=>f.name));
  assert.match(f.sqls[0],/pg_try_advisory_lock/);assert.equal(f.sqls[1],'BEGIN');
  assert.ok(f.sqls.findIndex(s=>s==='CREATE TABLE first(id integer PRIMARY KEY)')<f.sqls.findIndex(s=>s.startsWith('INSERT INTO public.schema_migrations')));
  assert.equal(f.sqls.at(-2),'COMMIT');assert.match(f.sqls.at(-1)!,/pg_advisory_unlock/);
});
test('failed migration rolls back history and earlier SQL and releases advisory lock',async()=>{
  const f=fake({fail:'CREATE TABLE second'});const snapshot=await catalogSnapshot(f.db);
  await assert.rejects(applyMigrations(f.db,files,snapshot.stateFingerprint));
  assert.ok(!f.sqls.includes('COMMIT'));assert.equal(f.sqls.at(-2),'ROLLBACK');assert.match(f.sqls.at(-1)!,/pg_advisory_unlock/);
});
test('repeat with checked history executes no migration or ledger DDL; changed target and unbaselined schema fail',async()=>{
  const f=fake({tables:['schema_migrations'],modern:true,rows:files.map(f=>({name:f.name,source_sha256:f.sha256,evidence_kind:'executed'}))});
  const snapshot=await catalogSnapshot(f.db);assert.deepEqual(await applyMigrations(f.db,files,snapshot.stateFingerprint),[]);assert.deepEqual(f.writes,[]);
  await assert.rejects(applyMigrations(f.db,files,'0'.repeat(64)));
  const untrusted=fake({tables:['users']});const before=await catalogSnapshot(untrusted.db);
  await assert.rejects(applyMigrations(untrusted.db,files,before.stateFingerprint));assert.deepEqual(untrusted.writes,[]);
});
test('baseline is explicit and records reviewed evidence without rewriting original applied timestamps',async()=>{
  const f=fake({tables:['users','schema_migrations'],rows:[{name:files[0].name,applied_at:'old'}]});const state=await catalogSnapshot(f.db);
  await baselineHistory(f.db,files,state.stateFingerprint);
  for(const sql of f.writes.filter(s=>s.startsWith('INSERT INTO public.schema_migrations'))){assert.match(sql,/'reviewed_baseline'/);assert.doesNotMatch(sql,/applied_at\s*=/);}
});
test('transaction helper preserves original error when rollback fails',async()=>{
  const original=Error('original');const f=fake({fail:'ROLLBACK'});await assert.rejects(transaction(f.db,async()=>{throw original;}),e=>e===original);
});
test('approval binds action, exact source hashes, project/branch/endpoint, reviewed snapshot and expiration',()=>{
  const target={project:'p',branch:'b',endpoint:'e',expires:'2026-12-25T12:00:00Z'};
  const approval={approved:true,action:'apply',...target,expires_at:'2026-12-20T00:00:00Z',state_fingerprint:'a'.repeat(64),sources:files.map(({name,sha256})=>({name,sha256})),review_reference:'owner review'};
  const now=Date.parse('2026-12-18T00:00:00Z');validateApproval(approval,target,'apply',files,now);
  for(const patch of [{approved:false},{action:'baseline'},{branch:'production'},{endpoint:'other'},{sources:[]},{expires_at:'2027-01-01'},{expires_at:'2026-01-01'},{state_fingerprint:''}])
    assert.throws(()=>validateApproval({...approval,...patch},target,'apply',files,now));
});
test('actual source manifest retains 001-009 and adds only the explicit 010 proposal',()=>{
  const all=loadMigrations(join(import.meta.dirname,'../migrations'));assert.equal(all.length,10);assert.equal(all[8].name,'009_auth_challenge_binding.sql');
  const sql=all[9].statements.join(';');assert.equal(all[9].statements.length,2);assert.match(sql,/NOT VALID/);assert.doesNotMatch(sql,/DELETE|TRUNCATE|DROP|UNIQUE|UPDATE|INSERT/i);
});
test('mutating CLIs reject missing approval before target discovery or network',()=>{
  for(const [file,args] of [['migrate.ts',['--apply']],['migrate.ts',['--baseline']],['seed-fees.ts',['--apply']],['db-verify-migrations.ts',[]]] as const){
    const run=spawnSync(process.execPath,['--experimental-strip-types',join(import.meta.dirname,'../scripts',file),...args],{encoding:'utf8',timeout:15000,env:{...process.env,DATABASE_URL:'postgres://should-not-connect.invalid/nope'}});
    assert.equal(run.status,1);assert.doesNotMatch(run.stdout,/applied|completed|rehearsed/);
  }
});

function feeFake({actor=true,missingType=false,changed=false,initial=false}={}){
  const log:string[]=[];const fees:{document_type:string;amount_centavos:number;currency:string}[]=initial?OFFICIAL_FEES.map(f=>({document_type:f.name,amount_centavos:f.amount,currency:'PHP'})):[];
  if(changed)fees.push({document_type:OFFICIAL_FEES[0].name,amount_centavos:1,currency:'PHP'});
  const db:Database={async query(sql,values){log.push(sql);
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};
    if(sql.includes('SELECT id FROM users'))return {rows:actor?[{id:1}]:[]};
    if(sql.includes('count(*)'))return {rows:[{n:actor?'1':'0'}]};
    if(sql.includes('SELECT name FROM document_types'))return {rows:missingType?[]:OFFICIAL_FEES.map(f=>({name:f.name}))};
    if(sql.includes('SELECT DISTINCT ON'))return {rows:fees};
    if(sql.startsWith('INSERT INTO document_fee_versions'))fees.push({document_type:values![0] as string,amount_centavos:values![1] as number,currency:'PHP'});
    return {rows:[]};
  }};return {db,log,fees};
}
test('fee readiness reports missing admin/types/fees without writes',async()=>{
  const f=feeFake({actor:false,missingType:true});const r=await feeReadiness(f.db);assert.equal(r.verifiedAdmins,0);assert.equal(r.missingFees.length,3);assert.equal(r.missingTypes.length,3);assert.ok(f.log.every(s=>s.startsWith('SELECT')));
});
test('fee bootstrap requires verified explicit actor and catalogue; never overwrites changed policy',async()=>{
  for(const options of [{actor:false},{missingType:true},{changed:true}]){const f=feeFake(options);await assert.rejects(seedOfficialFees(f.db,1));assert.ok(!f.log.some(s=>s.startsWith('INSERT')));assert.ok(f.log.includes('ROLLBACK'));}
});
test('fee bootstrap serializes inserts, uses explicit actor and repeat preserves existing fees',async()=>{
  const f=feeFake();assert.equal((await seedOfficialFees(f.db,1)).inserted,3);assert.equal((await seedOfficialFees(f.db,1)).inserted,0);assert.equal(f.fees.length,3);
  assert.match(f.log[0],/advisory_lock/);assert.ok(f.log.every(s=>!/^UPDATE|^DELETE/.test(s)));
});
