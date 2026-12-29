import { transaction, withMigrationLock, catalogSnapshot, type Database } from './migration-core.ts';

export const OFFICIAL_FEES = [
  { name:'Barangay Business Clearance', amount:15000 },
  { name:'Barangay Certification', amount:7000 },
  { name:'Certificate of Indigency', amount:0 },
] as const;

export async function feeReadiness(db:Database) {
  const admins = Number((await db.query("SELECT count(*)::text AS n FROM users WHERE role='admin' AND verification_status='verified'")).rows[0].n);
  const types = (await db.query('SELECT name FROM document_types WHERE is_active=true')).rows.map(r=>r.name);
  const fees = (await db.query('SELECT DISTINCT ON (document_type) document_type,amount_centavos,currency FROM document_fee_versions ORDER BY document_type,sequence_id DESC')).rows;
  return { verifiedAdmins:admins, missingTypes:OFFICIAL_FEES.filter(f=>!types.includes(f.name)).map(f=>f.name),
    missingFees:OFFICIAL_FEES.filter(f=>!fees.some(row=>row.document_type===f.name)).map(f=>f.name),
    changedFees:OFFICIAL_FEES.filter(f=>fees.some(row=>row.document_type===f.name && (row.amount_centavos!==f.amount || row.currency!=='PHP'))).map(f=>f.name) };
}

/** Only explicit isolated approval may call this; preserves published fee versions. */
export async function seedOfficialFees(db:Database, actorId:number, expectedState?:string) {
  if(!Number.isSafeInteger(actorId)||actorId<=0)throw new Error('Explicit administrator actor required');
  return withMigrationLock(db,()=>transaction(db,async()=>{
    if(expectedState && (await catalogSnapshot(db)).stateFingerprint!==expectedState)throw new Error('Bootstrap target changed since review');
    const actor=(await db.query("SELECT id FROM users WHERE id=$1 AND role='admin' AND verification_status='verified' FOR UPDATE",[actorId])).rows[0];
    if(!actor)throw new Error('Approved actor must be a verified administrator');
    const before=await feeReadiness(db);
    if(before.missingTypes.length)throw new Error('Required active document types missing; review bootstrap order');
    if(before.changedFees.length)throw new Error('Existing published schedule differs; no overwrite or automatic policy reset');
    for(const fee of OFFICIAL_FEES.filter(f=>before.missingFees.includes(f.name))) {
      await db.query(`INSERT INTO document_fee_versions(id,document_type,amount_centavos,currency,policy_ref,actor_id,operation_key,payload_sha256,created_at)
        SELECT md5('official-fee-schedule-2026:'||$1::text),$1,$2,'PHP','OFFICIAL-SCHEDULE-2026',$3,
        encode(sha256(convert_to('official-fee-schedule-2026:operation:'||$1::text,'UTF8')),'hex'),
        encode(sha256(convert_to('official-fee-schedule-2026:'||$1::text||':'||$2::text,'UTF8')),'hex'),now()
        WHERE NOT EXISTS(SELECT 1 FROM document_fee_versions WHERE document_type=$1)`,[fee.name,fee.amount,actorId]);
    }
    const after=await feeReadiness(db);
    if(after.missingFees.length||after.changedFees.length)throw new Error('Fee bootstrap incomplete');
    return { inserted:before.missingFees.length,...after };
  }));
}
