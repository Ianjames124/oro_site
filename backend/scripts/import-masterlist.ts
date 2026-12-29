// Imports the barangay masterlist from a CSV file. The full guide is docs/MASTERLIST_IMPORT.md.
//
//   1. Check (changes NOTHING; this is the default). Prints a report and a confirmation code:
//        node --experimental-strip-types --env-file=.env scripts/import-masterlist.ts --file ../private-masterlist/list.csv
//   2. Import exactly what was checked:
//        ... --file ../private-masterlist/list.csv --actor-id <administrator user id> --apply --confirm <code>
//
//   --add-rows 4,7,20-35   rows held for review that you compared and know to be OTHER people. Give it in both steps.
//
// All rows are saved in one transaction or none are. The rules are in src/services/masterlistImport.ts.
// Prints row numbers, column names and record numbers only, never what a cell holds.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { parseArgs } from "node:util";
import { locationProblem, REPORT_FOLDER } from "./lib/masterlistFiles.ts";
import { assertDisposableTestTarget, assertMaintenanceTarget } from "./lib/targetGuard.ts";

const USAGE = "Usage: scripts/import-masterlist.ts --file <csv> [--add-rows 4,7,20-35] [--actor-id <administrator user id> --apply --confirm <code>]";
function readOptions() {
  try {
    return parseArgs({ options: {
      file: { type: "string" }, "actor-id": { type: "string" }, "add-rows": { type: "string" }, confirm: { type: "string" }, apply: { type: "boolean", default: false },
    } }).values;
  } catch {
    return null;
  }
}
const options = readOptions();
const actorId = Number(options?.["actor-id"]);
if (!options?.file || (options.apply && (!Number.isInteger(actorId) || actorId < 1 || !options.confirm))) {
  console.error(USAGE);
  if (options?.apply) console.error("--apply needs --actor-id and the --confirm code printed by the check.");
  process.exit(2);
}

const problem = locationProblem(options.file, options.apply);
if (problem) { console.error(`REFUSED: ${problem}`); process.exit(1); }

// Server-verified target. Development is allowed; production needs OROCONNECT_APPROVED_PRODUCTION_OPERATION=import-masterlist:<today, Manila>.
// See scripts/lib/targetGuard.ts and docs/ENVIRONMENT_SWITCH.md.
// NODE_ENV=test is stricter: only a marked disposable branch, never development or production.
const target = process.env.NODE_ENV === "test"
  ? await assertDisposableTestTarget().then(() => "disposable test branch")
  : await assertMaintenanceTarget({ operation: "import-masterlist", allow: ["development", "production"] });

const importer = await import("../src/services/masterlistImport.ts");
const { pool } = await import("../src/database/pool.ts");
const { withTransaction } = await import("../src/database/transaction.ts");
const residents = await import("../src/repositories/residentRepository.ts");
const { AppError } = await import("../src/errors/AppError.ts");
const { sha256Hex } = await import("../src/utils/crypto.ts");
type Plan = ReturnType<typeof importer.planImport>;

const SHOWN = 50;
function show(plan: Plan): void {
  for (const [label, count] of importer.summarize(plan)) console.log(`  ${label.padEnd(48, ".")} ${count}`);
  const rows = importer.attention(plan);
  if (rows.length) console.log("\nRows to look at:");
  for (const row of rows.slice(0, SHOWN)) console.log(`  ${importer.describeRow(row)}`);
  if (rows.length > SHOWN) console.log(`  ... and ${rows.length - SHOWN} more in the report.`);
}

try {
  if (statSync(options.file).size > importer.MAX_BYTES) throw new importer.ImportRefused(`The file is larger than ${importer.MAX_BYTES / 1_000_000} MB.`);
  const bytes = readFileSync(options.file);
  const fileHash = sha256Hex(bytes);
  const approved = importer.readRowList(options["add-rows"] ?? "");
  console.log(`Database: ${target.toUpperCase()}\nReading the file...`);
  const rows = importer.readImportFile(bytes);
  console.log(`Comparing ${rows.length} rows with the masterlist...`);

  if (!options.apply) {
    const existing = await withTransaction(async (client) => {
      // The database itself refuses any change during a check.
      await client.query("SET TRANSACTION READ ONLY");
      return residents.listForComparison(client);
    });
    const plan = importer.planImport({ rows, existing, approved, fileHash });
    show(plan);
    mkdirSync(REPORT_FOLDER, { recursive: true });
    const report = `${REPORT_FOLDER}/check-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}-${plan.code}.csv`;
    writeFileSync(report, importer.reportCsv(plan));
    console.log(`\nFull report: ${relative(process.cwd(), report)}`);
    if (plan.rows.some((row) => row.result === "invalid")) {
      console.log("CHECK FAILED. Correct the invalid rows and check again. Nothing was changed.");
      process.exitCode = 1;
    } else if (plan.toAdd.length === 0) console.log("NOTHING TO ADD. Nothing was changed.");
    else console.log(`CHECK DONE. Nothing was changed. To add these (${plan.toAdd.length}), run it again with:\n  --actor-id <administrator user id> --apply --confirm ${plan.code}`);
  } else {
    const { rows: found } = await pool.query<{ id: number; name: string; email: string; role: "admin"; verification_status: string; auth_version: string }>(
      "SELECT id, name, email, role, verification_status, auth_version::text AS auth_version FROM users WHERE id = $1 AND role = 'admin'", [actorId]);
    if (!found[0]) throw new importer.ImportRefused(`There is no administrator with id ${actorId}.`);
    const { verification_status, auth_version, ...person } = found[0];
    const actor = { ...person, verificationStatus: verification_status, authVersion: auth_version } as Parameters<typeof importer.saveImport>[1]["actor"];
    const { added, plan } = await withTransaction((client) => importer.saveImport(client, {
      actor, rows, approved, fileHash, code: options.confirm!.trim().toUpperCase(),
      onProgress: (done, total) => console.log(`  ${done} of ${total} prepared`),
    }));
    show(plan);
    console.log(added ? `\nIMPORTED: ${added} added, all together.` : "\nNOTHING TO ADD. Nothing was changed.");
  }
} catch (error) {
  // A database error can quote a resident's details, so only its code is shown.
  const known = error instanceof importer.ImportRefused || error instanceof AppError;
  const { code, name } = error as { code?: string; name?: string };
  console.error(known ? `REFUSED: ${(error as Error).message}` : `FAILED (${code ?? name}). ${code === "55P03" ? "The masterlist is in use; try again in a minute. " : ""}`);
  if (options.apply) console.error("The import is undone as a whole. If the connection was lost, run the check again: it shows whether the residents are there.");
  process.exitCode = 1;
}
await pool.end();
