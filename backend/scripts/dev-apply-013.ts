// Applies migration 013 (sms_messages), once the owner has approved it, to the oroconnect-development branch ONLY.
// Refuses any other target. Idempotent (IF NOT EXISTS); records the ledger row once.
import { readFileSync } from "node:fs";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";

// Refuses anything but the clean development branch (server-verified identity). scripts/lib/targetGuard.ts
await assertMaintenanceTarget({ operation: "dev-apply-013", allow: ["development"] });
const { pool } = await import("../src/database/pool.ts");
const NAME = "013_sms_messages.sql";
const sql = readFileSync(new URL("../migrations/proposed/" + NAME, import.meta.url), "utf8");
const client = await pool.connect();
try {
  await client.query("BEGIN");
  const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [NAME]);
  if (done.rowCount) { console.log("013 already recorded; nothing to do."); await client.query("ROLLBACK"); }
  else {
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [NAME]);
    await client.query("COMMIT");
    console.log("013 applied to oroconnect-development.");
  }
} catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
finally { client.release(); await pool.end(); }
