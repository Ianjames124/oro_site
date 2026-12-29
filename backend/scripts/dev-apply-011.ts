// Applies approved migration 011 (user_notifications.read_at) to the oroconnect-development branch ONLY.
// Refuses any other target. Idempotent (IF NOT EXISTS); records the ledger row once.
import { readFileSync } from "node:fs";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";

// Refuses anything but the clean development branch (server-verified identity). scripts/lib/targetGuard.ts
await assertMaintenanceTarget({ operation: "dev-apply-011", allow: ["development"] });
const { pool } = await import("../src/database/pool.ts");
const NAME = "011_user_notification_read_state.sql";
const sql = readFileSync(new URL("../migrations/proposed/" + NAME, import.meta.url), "utf8");
const client = await pool.connect();
try {
  await client.query("BEGIN");
  const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [NAME]);
  if (done.rowCount) { console.log("011 already recorded; nothing to do."); await client.query("ROLLBACK"); }
  else {
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [NAME]);
    await client.query("COMMIT");
    console.log("011 applied to oroconnect-development.");
  }
} catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
finally { client.release(); await pool.end(); }
