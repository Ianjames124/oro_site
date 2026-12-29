// Prints which database the current .env targets (host prefix, branch id) - never the credentials.
const url = new URL(process.env.DATABASE_URL ?? "http://x");
console.log("endpoint:", url.host.split(".")[0], "| branch:", process.env.NEON_BRANCH_ID ?? "(unset)");
const { pool } = await import("../src/database/pool.ts");
const r = await pool.query("SELECT current_database() AS db, (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM residents) AS residents, to_regclass('public.resident_verification_codes') AS codes_table, (SELECT string_agg(name, ',' ORDER BY name) FROM schema_migrations WHERE name >= '009') AS recent");
console.log(r.rows[0]);
await pool.end();
