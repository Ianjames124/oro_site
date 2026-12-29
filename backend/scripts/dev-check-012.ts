const { pool } = await import("../src/database/pool.ts");
const t = await pool.query("SELECT to_regclass('public.resident_verification_codes') AS t");
const i = await pool.query("SELECT indexname FROM pg_indexes WHERE tablename='resident_verification_codes' ORDER BY 1");
const g = await pool.query("SELECT tgname FROM pg_trigger WHERE tgrelid='resident_verification_codes'::regclass AND NOT tgisinternal");
const m = await pool.query("SELECT name FROM schema_migrations WHERE name LIKE '012%'");
console.log(t.rows[0], i.rows.map(r => r.indexname), g.rows.map(r => r.tgname), m.rows);
await pool.end();
