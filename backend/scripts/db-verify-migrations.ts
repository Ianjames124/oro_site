// This rehearsal WRITES transactional DDL/DML, then rolls back. It is not a dry-run.
// Never runs without separate owner approval bound to the isolated target and SQL.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import pg from 'pg';
import { verifiedIsolatedTarget } from './isolated-target.mjs';
import { loadMigrations, validateApproval, catalogSnapshot, quote, withMigrationLock, type MutationApproval } from './migration-core.ts';
import { feeReadiness } from './bootstrap-core.ts';

let client:pg.Client|undefined;
try {
  const args=process.argv.slice(2);
  if(args.length!==1||!args[0].startsWith('--approval='))throw new Error('Rehearsal writes require separate owner approval');
  const approval:MutationApproval=JSON.parse(readFileSync(args[0].slice(11),'utf8'));
  if(approval.approved!==true)throw new Error('Unapproved rehearsal');
  const files=loadMigrations(join(import.meta.dirname,'../migrations'));
  const target=await verifiedIsolatedTarget();validateApproval(approval,target,'rehearse',files);
  client=new pg.Client({connectionString:target.connectionString,connectionTimeoutMillis:10000,statement_timeout:180000});
  await client.connect();const db=client;
  const schema='phase5_rehearsal_'+randomBytes(8).toString('hex');
  await withMigrationLock(db,async()=>{
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const before=await catalogSnapshot(db);
    if(before.stateFingerprint!==approval.state_fingerprint)throw new Error('Target changed since review');
    if(before.tables.includes('users')&&Number((await db.query("SELECT count(*)::text AS n FROM users WHERE email IS NULL OR email NOT LIKE '%@phase3.example.invalid'")).rows[0].n))throw new Error('Non-test users present');
    await db.query('COMMIT');
    await db.query('BEGIN');
    try {
      await db.query("SET LOCAL lock_timeout='5s'");
      await db.query(`CREATE SCHEMA ${quote(schema)}`);
      await db.query(`SET LOCAL search_path TO ${quote(schema)},pg_catalog`);
      for(const file of files) {
        for(const statement of file.statements)await db.query(statement);
        console.log(`rehearsed ${file.name}`);
      }
      const bootstrap=await feeReadiness(db);
      assert.equal(bootstrap.verifiedAdmins,0);assert.equal(bootstrap.missingFees.length,3);
      assert.equal(bootstrap.missingTypes.length,0);
      const failure=async(sql:string,code:string)=>{
        await db.query('SAVEPOINT negative_case');let found=false;
        try{await db.query(sql);}catch(error){found=true;assert.equal((error as {code?:string}).code,code);}
        finally{await db.query('ROLLBACK TO SAVEPOINT negative_case');await db.query('RELEASE SAVEPOINT negative_case');}
        assert.ok(found,`Expected SQLSTATE ${code}`);
      };
      await failure("INSERT INTO residents(masterlist_status) VALUES('unknown')",'23514');
      await failure("INSERT INTO residents(record_source) VALUES('  ')",'23514');
      await failure("INSERT INTO residents(user_id) VALUES(2147483647)",'23503');
      // Same names are legitimate: deliberately retain both synthetic rows.
      await db.query("INSERT INTO residents(first_name,last_name) VALUES('Synthetic','Namesake'),('Synthetic','Namesake')");
      assert.equal(Number((await db.query('SELECT count(*)::text AS n FROM residents')).rows[0].n),2);
      await db.query("INSERT INTO users(name,email,phone_number,password) VALUES('Synthetic','phase5@phase3.example.invalid','09170000000','not-a-login-hash')");
      await failure("INSERT INTO users(name,email,phone_number,password) VALUES('Synthetic','PHASE5@phase3.example.invalid','09170000000','not-a-login-hash')",'23505');
      await failure("INSERT INTO auth_session_revocations(token_hash,expires_at) VALUES('bad',now())",'23514');
      for(const name of ['ck_residents_masterlist_status','ck_residents_record_source_present'])
        await db.query(`ALTER TABLE residents VALIDATE CONSTRAINT ${quote(name)}`);
      const info=await catalogSnapshot(db,schema);
      assert.ok(info.tables.includes('auth_session_revocations'));
      console.log(`Fresh isolated rehearsal checks passed: ${info.tables.length} tables. Transaction will roll back.`);
    }finally{await db.query('ROLLBACK');}
    const left=(await db.query('SELECT count(*)::int AS n FROM pg_namespace WHERE nspname=$1',[schema])).rows[0].n;
    assert.equal(left,0);
    console.log('Rehearsal schema absent after rollback. This is not a backup/restore test or production verification.');
  });
}catch(error){const code=(error as {code?:string}).code;console.error(`Rehearsal stopped (${code&&/^[A-Z0-9_]+$/.test(code)?code:'approval/identity/assertion'}); details suppressed.`);process.exitCode=1;}
finally{if(client){await client.query('ROLLBACK').catch(()=>{});await client.end().catch(()=>{});}}
