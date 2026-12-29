// Default: read-only readiness report. Approved isolated bootstrap is explicit and actor-bound.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { verifiedIsolatedTarget } from './isolated-target.mjs';
import { checksum, catalogSnapshot, validateApproval, type MutationApproval } from './migration-core.ts';
import { feeReadiness, seedOfficialFees } from './bootstrap-core.ts';

let client:pg.Client|undefined;
try {
  const args=process.argv.slice(2), apply=args.includes('--apply');
  if(args.some(a=>a!=='--apply'&&a!=='--dry-run'&&!a.startsWith('--approval=')&&!/^--actor=\d+$/.test(a))
    || new Set(args.map(a=>a.split('=')[0])).size!==args.length || (apply&&args.includes('--dry-run')))
    throw new Error('Invalid bootstrap options');
  let approval:(MutationApproval & {actor_id:number})|undefined;
  const actor=Number(args.find(a=>a.startsWith('--actor='))?.split('=')[1]);
  if(apply) {
    const path=args.find(a=>a.startsWith('--approval='))?.slice(11);
    if(!path)throw new Error('Separate bootstrap approval required');
    approval=JSON.parse(readFileSync(path,'utf8'));
    if(approval?.approved!==true||approval.actor_id!==actor)throw new Error('Explicit actor-bound approval required');
  } else if(args.some(a=>a.startsWith('--actor=')||a.startsWith('--approval=')))throw new Error('Read-only mode takes no mutation options');
  const target=await verifiedIsolatedTarget();
  const sources=['bootstrap-core.ts','seed-fees.ts'].map(name=>({name,sha256:checksum(readFileSync(new URL(name,import.meta.url),'utf8'))}));
  if(approval) validateApproval(approval,target,'seed-fees',sources);
  client=new pg.Client({connectionString:target.connectionString,connectionTimeoutMillis:10000}); await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  if(Number((await client.query("SELECT count(*)::text AS n FROM users WHERE email IS NULL OR email NOT LIKE '%@phase3.example.invalid'")).rows[0].n))throw new Error('Non-test users present');
  const snapshot=await catalogSnapshot(client); const readiness=await feeReadiness(client);
  await client.query('COMMIT');
  if(approval) {
    if(snapshot.stateFingerprint!==approval.state_fingerprint)throw new Error('Bootstrap target changed since review');
    console.log(JSON.stringify(await seedOfficialFees(client,actor,approval.state_fingerprint)));
  } else console.log(JSON.stringify({branch:target.branch,readOnly:true,...readiness,stateFingerprint:snapshot.stateFingerprint,sources},null,2));
}catch{console.error('Fee bootstrap stopped; review isolated identity, explicit approval, actor, reference data and published schedule. Details suppressed.');process.exitCode=1;}
finally{if(client){await client.query('ROLLBACK').catch(()=>{});await client.end().catch(()=>{});}}
