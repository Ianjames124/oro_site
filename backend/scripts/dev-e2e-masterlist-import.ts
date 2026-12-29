// The real importer (scripts/import-masterlist.ts) against real PostgreSQL, with made-up people only.
// DISPOSABLE, marked Neon test branch only. Start it with:
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-masterlist-import.ts
//
// It first removes official records without an account, which on that branch are leftovers of an earlier run.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refusedRequests } from "./lib/isolatedTest.ts";
import { REPORT_FOLDER } from "./lib/masterlistFiles.ts";
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

await assertDisposableTestTarget();
const { pool } = await import("../src/database/pool.ts");
const { withTransaction } = await import("../src/database/transaction.ts");
const importer = await import("../src/services/masterlistImport.ts");
const { createResidentRecord } = await import("../src/services/residentService.ts");
const { sha256Hex, hashPassword } = await import("../src/utils/crypto.ts");
type Client = Parameters<typeof importer.saveImport>[0];
type Actor = Parameters<typeof importer.saveImport>[1]["actor"];

let passed = 0, failed = 0;
function check(area: string, expected: string, ok: boolean, actual: string) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  [${area}] ${expected} | actual: ${actual}`);
}

const stamp = Date.now().toString(36);
const reportsBefore = new Set(existsSync(REPORT_FOLDER) ? readdirSync(REPORT_FOLDER) : []);
const folder = mkdtempSync(join(tmpdir(), "oroconnect-import-test-"));

async function makeAdmin(label: string): Promise<Actor> {
  const { rows } = await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status)
    VALUES ($1,$2,'09170000012',$3,'admin','verified') RETURNING id, name, email, role, verification_status AS "verificationStatus", auth_version::text AS "authVersion"`,
  [`Made-up ${label}`, `${label}-${stamp}@oroconnect-test.example.invalid`, await hashPassword("Synthetic-" + stamp + "-Pw1!")]);
  return rows[0];
}
const admin = await makeAdmin("import-admin");
const ids: Record<string, number> = {};

/** Runs the real command in its own process, as an administrator would. */
function command(...args: string[]): Promise<{ exit: number | null; text: string; code: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", "--import", "./scripts/lib/isolatedTest.ts", "scripts/import-masterlist.ts", ...args], { env: process.env });
    let text = "";
    child.stdout.on("data", (d) => { text += d; });
    child.stderr.on("data", (d) => { text += d; });
    child.on("close", (exit) => done({ exit, text, code: /--confirm ([0-9A-F]{8})/.exec(text)?.[1] ?? "" }));
  });
}
const file = (name: string, rows: string[][], header = ["first_name", "middle_name", "last_name", "suffix", "birthdate", "address", "purok", "resident_code", "masterlist_status"]) => {
  const path = join(folder, name);
  const cell = (value: string) => (/[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  writeFileSync(path, "\uFEFF" + [header, ...rows].map((cells) => cells.map(cell).join(",")).join("\r\n") + "\r\n");
  return path;
};
const dry = (path: string, ...more: string[]) => command("--file", path, ...more);
const apply = (path: string, code: string, ...more: string[]) => command("--file", path, "--actor-id", String(admin.id), "--apply", "--confirm", code, ...more);

const ADDRESS = "Sample Street, Barangay 34 Oro Site, Legazpi City";
// Only what an earlier run of this script left behind; no other test uses this address.
await pool.query("DELETE FROM residents WHERE user_id IS NULL AND record_source <> 'registration' AND address = $1", [ADDRESS]);
/** Everything about residents and the import audit, so "nothing changed" means every column of every row. */
async function state() {
  const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM residents) AS residents, (SELECT count(*)::int FROM residents WHERE user_id IS NOT NULL) AS linked,
    (SELECT md5(coalesce(string_agg(r::text, '|' ORDER BY id), '')) FROM residents r) AS content,
    (SELECT count(*)::int FROM admin_action_audit_logs WHERE action_type = 'masterlist_imported') AS audits`);
  return rows[0] as { residents: number; linked: number; content: string; audits: number };
}
const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);
const locksLeft = async () => (await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'residents'::regclass AND mode = 'ShareRowExclusiveLock'`)).rows[0].n as number;
const last = (text: string) => text.trim().split("\n").filter((line) => /IMPORTED|NOTHING|REFUSED|FAILED|DONE|Usage/.test(line)).join(" / ").slice(0, 190);

// ===== 1. A first import ===========================================================
const PEOPLE = [
  ["JUAN", "SANTOS", "DELA CRUZ", "JR.", "1985-06-12", ADDRESS, "Purok 1", "TEST34-0001", "active"],
  ["Maria Cristina", "Reyes", "Peñaflor", "", "1990-11-30", ADDRESS, "Purok 2", "TEST34-0002", "active"],
  ["NIÑO", "", "IBAÑEZ", "", "March 4, 2001", ADDRESS, "Purok 3", "TEST34-0003", "active"],
  ["Jose\u0301", "Rizalino", "Magbanua", "", "1978-02-28", ADDRESS, "Purok 4", "", "active"], // the accent stored as its own character
  ["D’Angelo", "", "O’Campo", "", "1988-08-08", ADDRESS, "Purok 1", "", "active"],
  ["ANNA-LIZA", "", "SANTOS–REYES", "", "1995-05-05", ADDRESS, "Purok 5", "", "active"],
  ["Pedro", "Ramos", "de los Santos", "III", "1960-01-31", ADDRESS, "Purok 6", "TEST34-0007", "active"],
  ["Corazon", "", "Bautista", "", "", ADDRESS, "Purok 2", "", ""], // only what is required
  ["Ligaya", "", "Mercado", "", "1950-07-07", ADDRESS, "Purok 3", "", "inactive"],
  ["Andres", "", "Villamor", "", "1949-09-09", ADDRESS, "Purok 3", "", "moved out"],
  ["Teresita", "", "Aquilino", "", "1931-03-03", ADDRESS, "Purok 3", "", "deceased"],
];
const listA = file("list-a.csv", PEOPLE);
const before = await state();
const check1 = await dry(listA);
check("dry run", "reports 11 new residents and prints a confirmation code", check1.exit === 0 && /WILL BE ADDED\.+ 11\b/.test(check1.text) && check1.code.length === 8, `exit ${check1.exit}, ${last(check1.text)}`);
check("dry run", "creates and changes nothing", same(before, await state()), `residents ${before.residents} -> ${(await state()).residents}, audit entries ${(await state()).audits - before.audits}`);
const noCode = await command("--file", listA, "--actor-id", String(admin.id), "--apply");
check("confirmation", "is required", noCode.exit === 2 && same(before, await state()), `exit ${noCode.exit}, ${last(noCode.text)}`);
const wrong = await apply(listA, "00000000");
check("confirmation", "a wrong code is refused", wrong.exit === 1 && /REFUSED/.test(wrong.text) && same(before, await state()), `exit ${wrong.exit}, ${last(wrong.text)}`);
const { rows: [resident] } = await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status) VALUES ('Made-up person',$1,'09170000013','x','resident','verified') RETURNING id`, [`plain-${stamp}@oroconnect-test.example.invalid`]);
const notAdmin = await command("--file", listA, "--actor-id", String(resident.id), "--apply", "--confirm", check1.code);
check("confirmation", "only an administrator can import", notAdmin.exit === 1 && same(before, await state()), `exit ${notAdmin.exit}, ${last(notAdmin.text)}`);
const listA2 = file("list-a.csv", [...PEOPLE.slice(0, -1), [...PEOPLE.at(-1)!.slice(0, 5), "Another Street, Legazpi City", ...PEOPLE.at(-1)!.slice(6)]]);
const changed = await apply(listA2, check1.code);
check("confirmation", "changing one cell of the file invalidates the code", changed.exit === 1 && /changed since that check/.test(changed.text) && same(before, await state()), `exit ${changed.exit}, ${last(changed.text)}`);
file("list-a.csv", PEOPLE);

const newestBefore = (await pool.query("SELECT coalesce(max(id), 0)::int AS id FROM residents")).rows[0].id as number; // other tests leave residents, too
const done = await apply(listA, check1.code);
const after = await state();
check("import", "adds all 11 together", done.exit === 0 && after.residents === before.residents + 11 && after.linked === before.linked, `exit ${done.exit}, ${last(done.text)}, residents ${before.residents} -> ${after.residents}, linked ${before.linked} -> ${after.linked}`);
const saved = (await pool.query(`SELECT id, first_name, middle_name, last_name, suffix, birthdate::text AS birthdate, address, purok, resident_code, masterlist_status, record_source, user_id, verification_status FROM residents WHERE id > $1 ORDER BY id`, [newestBefore])).rows;
const nameKept = PEOPLE.map((p, i) => [saved[i]?.first_name ?? "", saved[i]?.middle_name ?? "", saved[i]?.last_name ?? "", saved[i]?.suffix ?? ""].every((value, n) => value === p[n]));
check("names", "every official name is kept exactly: capitals, Ñ, accents, apostrophes, dashes, suffixes, compound surnames", nameKept.every(Boolean), `${nameKept.filter(Boolean).length} of 11 identical${nameKept.every(Boolean) ? "" : ", not: " + PEOPLE.filter((_, i) => !nameKept[i]).map((p, i) => p[0] + JSON.stringify(saved[i]?.first_name)).join("; ")}`);
check("import", "missing optional details stay empty; the status defaults to active", saved[7].birthdate === null && saved[7].middle_name === null && saved[7].resident_code === null && saved[7].masterlist_status === "active", `birthdate ${saved[7].birthdate}, status ${saved[7].masterlist_status}`);
check("import", "dates and statuses are read correctly", saved[2].birthdate === "2001-03-04" && saved.slice(8).map((r) => r.masterlist_status).join() === "inactive,moved_out,deceased", `${saved[2].birthdate}; ${saved.slice(8).map((r) => r.masterlist_status).join()}`);
check("import", "records are official and belong to no account", saved.length === 11 && saved.every((r) => r.record_source === "admin_entry" && r.user_id === null), `${saved.filter((r) => r.user_id === null).length} without an account`);
const { rows: [audit] } = await pool.query(`SELECT actor_user_id, metadata_json AS m, metadata_json::text AS t FROM admin_action_audit_logs WHERE action_type = 'masterlist_imported' ORDER BY id DESC LIMIT 1`);
check("audit", "one entry with the administrator, the numbers and the records, and no names", after.audits === before.audits + 1 && audit.actor_user_id === admin.id && audit.m.created === 11 && !PEOPLE.some((p) => audit.t.includes(p[2])), `created ${audit.m.created}, records ${JSON.stringify(audit.m.record_ids)}`);
check("output", "the command prints no names, birthdates or addresses", !PEOPLE.some((p) => (done.text + check1.text).includes(p[2]) || (p[4] && (done.text + check1.text).includes(p[4]))) && !done.text.includes("Sample Street"), "none found");
PEOPLE.forEach((p, i) => { ids[p[0]] = saved[i].id; });

// ===== 2. Importing again =============================================================
const again = await dry(listA);
check("repeat", "a second check finds everyone, whatever the status, and offers nothing to add", again.exit === 0 && /Already on the masterlist \(skipped\)\.+ 11\b/.test(again.text) && /NOTHING TO ADD/.test(again.text), last(again.text));
const replay = await apply(listA, check1.code);
check("repeat", "the old code cannot be used twice", replay.exit === 1 && same(after, await state()), `exit ${replay.exit}, ${last(replay.text)}`);
const listB = file("list-b.csv", [
  ["juan", "santos", "dela  cruz", "Jr", "1985-06-12"], ["MARIA CRISTINA", "REYES", "PEÑAFLOR", "", "1990-11-30"], ["Nin\u0303o", "", "Iban\u0303ez", "", "2001-03-04"],
  ["José", "RIZALINO", "MAGBANUA", "", "1978-02-28"], ["d'angelo", "", "o'campo", "", "1988-08-08"], ["Anna‑Liza", "", "Santos-Reyes", "", "1995-05-05"], ["PEDRO\u200B", "RAMOS", "DE LOS SANTOS", "iii", "1960-01-31"],
  ["LIGAYA", "", "MERCADO", "", "1950-07-07"], ["ANDRES", "", "VILLAMOR", "", "1949-09-09"], ["TERESITA", "", "AQUILINO", "", "1931-03-03"],
].map((p) => [...p, "Another Street, Legazpi City", "Purok 9", "", "active"]));
const formats = await dry(listB);
check("same people", "capitals, spaces, invisible characters, accents, apostrophes, dashes and suffix periods do not hide 10 people on record, active or not", /Already on the masterlist \(skipped\)\.+ 10\b/.test(formats.text) && /NOTHING TO ADD/.test(formats.text), last(formats.text));
check("same people", "nothing on record was changed by any of this", same(after, await state()), "content identical");

// ===== 3. Rows that need a person ====================================================
const { rows: [unofficial] } = await pool.query(`INSERT INTO residents(first_name,last_name,birthdate,address,purok,masterlist_status,record_source,verification_status) VALUES ('Rosalinda','Tagumpay','1993-04-04',$1,'Purok 7','active','registration','verified') RETURNING id`, [ADDRESS]);
const listC = file("list-c.csv", [
  ["Ramon", "", "Salonga", "", "1970-01-01", ADDRESS, "Purok 1", "TEST34-0001", ""],     // 2: the code of JUAN
  ["Elena", "", "Dimagiba", "", "1971-01-01", ADDRESS, "Purok 1", "TEST34-0100", ""],    // 3: a code used twice
  ["Oscar", "", "Panganiban", "", "1972-01-01", ADDRESS, "Purok 1", " test34-0100 ", ""], // 4: capitals and spaces do not make it another code
  ["Rosalinda", "", "Tagumpay", "", "1993-04-04", ADDRESS, "Purok 7", "", ""],           // 5: approved as not on the masterlist
  ["Maria Cristina", "Reyes", "Peñaflor", "", "1991-12-01", ADDRESS, "Purok 2", "", ""], // 6: same name, another birthdate
  ["Ma. Cristina", "Reyes", "Penaflor", "", "", ADDRESS, "Purok 2", "", ""],             // 7: similar name
  ["Corazon", "", "Bautista", "", "1966-06-06", ADDRESS, "Purok 2", "", ""],             // 8: only one of them has a birthdate
  ["JUAN", "SANTOS", "DELA CRUZ", "SR.", "1955-01-01", ADDRESS, "Purok 1", "", ""],      // 9: his father, plainly new
  ["Felisa", "", "Manalastas", "", "1999-09-09", ADDRESS, "Purok 8", "", ""],            // 10: new
  ["FELISA", "", "MANALASTAS", "", "1999-09-09", ADDRESS, "Purok 8", "", ""],            // 11: repeats row 10
]);
const review = await dry(listC);
const line = (row: number, text = review.text) => text.split("\n").find((l) => l.includes(` row ${row},`)) ?? "";
check("resident codes", "a code of a person on record, or used twice in the file, holds every row involved", [2, 3, 4].every((n) => /needs your review: The resident code is also used/i.test(line(n))), [2, 3, 4].map((n) => line(n).slice(0, 70).trim()).join(" / "));
check("unofficial", "someone approved as “Not on the masterlist” is held, never merged or linked", /needs your review.*Not on the masterlist/.test(line(5)), line(5).trim().slice(0, 130));
check("ambiguous", "the same name with another birthdate, a similar name, and a missing birthdate wait for a person", [6, 7, 8].every((n) => /needs your review/.test(line(n))), [6, 7, 8].map((n) => line(n).split("review:")[1]?.trim().slice(0, 60)).join(" / "));
check("distinct", "a father with another suffix is new; a repeated row is skipped", /WILL BE ADDED\.+ 2\b/.test(review.text) && /Repeats row 10/.test(line(11)), `${/WILL BE ADDED\.+ \d+/.exec(review.text)?.[0]}`);
const beforeC = await state();
for (const row of [2, 5]) {
  const refused = await dry(listC, "--add-rows", String(row));
  check("distinct", `row ${row} cannot be waved through with --add-rows`, refused.exit === 1 && /cannot be approved/.test(refused.text), last(refused.text));
}
const compared = await dry(listC, "--add-rows", "6,8");
const oldCode = await apply(listC, review.code, "--add-rows", "6,8");
check("confirmation", "confirming more rows needs a new code", compared.code !== review.code && oldCode.exit === 1 && same(beforeC, await state()), last(oldCode.text));
const added = await apply(listC, compared.code, "--add-rows", "6,8");
const afterC = await state();
const { rows: [auditC] } = await pool.query(`SELECT metadata_json AS m FROM admin_action_audit_logs WHERE action_type = 'masterlist_imported' ORDER BY id DESC LIMIT 1`);
check("distinct", "two reviewed people are added with the two new ones, and the audit says which rows were confirmed", added.exit === 0 && afterC.residents === beforeC.residents + 4 && auditC.m.confirmed_as_other_people.join() === "6,8" && auditC.m.left_for_review === 5, `${last(added.text)}; confirmed ${auditC.m.confirmed_as_other_people.join()}, left for review ${auditC.m.left_for_review}`);
const { rows: [still] } = await pool.query("SELECT user_id, record_source FROM residents WHERE id = $1", [unofficial.id]);
check("unofficial", "that record is still separate and unchanged", still.record_source === "registration" && still.user_id === null, `source ${still.record_source}`);

// ===== 4. The masterlist changes between check and import ===============================
const listD = file("list-d.csv", [["Benigno", "", "Katigbak", "", "1980-10-10", ADDRESS, "Purok 1", "", ""], ["Amihan", "", "Dalisay", "", "1981-10-10", ADDRESS, "Purok 1", "", ""]]);
const checkD = await dry(listD);
await createResidentRecord({ actor: admin, payload: { first_name: "BENIGNO", last_name: "KATIGBAK", birthdate: "1980-10-10", address: ADDRESS, purok: "Purok 1" } });
const beforeD = await state();
const staleD = await apply(listD, checkD.code);
check("confirmation", "a masterlist change that affects a row invalidates the code; the other row is not added either", staleD.exit === 1 && /changed since that check/.test(staleD.text) && same(beforeD, await state()), last(staleD.text));
const checkD2 = await dry(listD);
await createResidentRecord({ actor: admin, payload: { first_name: "Unrelated", last_name: "Macaraeg", birthdate: "1982-10-10", address: ADDRESS, purok: "Purok 1" } });
const freshD = await apply(listD, checkD2.code);
check("confirmation", "an unrelated new resident does not (every row is decided again under the lock and nothing differs)", freshD.exit === 0 && /IMPORTED: 1 added/.test(freshD.text), last(freshD.text));

// ===== 5. Invalid rows =================================================================
const listE = file("list-e.csv", [
  ["Good", "", "Person", "", "1990-01-01", ADDRESS, "Purok 1", "", ""], ["Bad", "", "Slashes", "", "01/02/1990", ADDRESS, "Purok 1", "", ""], ["Bad", "", "February", "", "1990-02-31", ADDRESS, "Purok 1", "", ""],
  ["Bad", "", "Future", "", "2999-01-01", ADDRESS, "Purok 1", "", ""], ["", "", "Nameless", "", "1990-01-01", ADDRESS, "Purok 1", "", ""], ["Bad", "", "Status", "", "1990-01-01", ADDRESS, "Purok 1", "", "retired"],
]);
const beforeE = await state();
const checkE = await dry(listE);
check("invalid rows", "wrong birthdates, a missing name and an unknown status are named by row, and no code is given", checkE.exit === 1 && /INVALID \(must be corrected\)\.+ 5\b/.test(checkE.text) && checkE.code === "", last(checkE.text));
const plan = importer.planImport({ rows: importer.readImportFile(readFileSync(listE)), existing: [], fileHash: sha256Hex(readFileSync(listE)) });
const forced = await apply(listE, plan.code);
check("invalid rows", "even with a computed code nothing is imported, the good row included", forced.exit === 1 && same(beforeE, await state()), last(forced.text));

// ===== 6. Real rollback ================================================================
// 1,200 people, so three batches. Names are distinct words, because names are compared without guessing.
const SYL = ["ba", "ka", "da", "ga", "ha", "la", "ma", "na", "pa", "ra"];
const word = (n: number) => SYL[Math.floor(n / 1000) % 10] + SYL[Math.floor(n / 100) % 10] + SYL[Math.floor(n / 10) % 10] + SYL[n % 10] + "n";
const big = (surname: string, count = 1200) => Array.from({ length: count }, (_, i) => [word(i).toUpperCase(), "", surname, "", `19${50 + (i % 50)}-0${1 + (i % 9)}-1${i % 10}`, ADDRESS, `Purok ${1 + (i % 9)}`, "", ""]);
const listF = file("list-f.csv", big("MASIPAG"));
const checkF = await dry(listF);
check("rollback", "1,200 rows are ready", /WILL BE ADDED\.+ 1200\b/.test(checkF.text), last(checkF.text));
const beforeF = await state();

const bytes = readFileSync(listF), rowsF = importer.readImportFile(bytes);
const save = (work?: (client: Client) => Client, input: Partial<Parameters<typeof importer.saveImport>[1]> = {}) =>
  withTransaction((client) => importer.saveImport(work ? work(client) : client, { actor: admin, rows: rowsF, fileHash: sha256Hex(bytes), code: checkF.code, ...input }));
/** Lets `change` alter one statement, so that PostgreSQL itself raises the error in the middle of the import. */
const altered = (change: (sql: string, params: unknown[], call: number) => unknown[] | undefined, seen: { inserted: number }) => (client: Client): Client => {
  let call = 0;
  return new Proxy(client, { get(target, key) {
    if (key !== "query") return Reflect.get(target, key);
    return async (sql: string, params: unknown[]) => {
      const result = await target.query(sql, change(sql, params, sql.startsWith("INSERT INTO residents") ? ++call : call) ?? params);
      if (sql.startsWith("INSERT INTO residents")) seen.inserted += result.rowCount ?? 0;
      return result;
    };
  } }) as Client;
};
const seen = { inserted: 0 };
const badRow = await save(altered((sql, params, call) => {
  if (!sql.startsWith("INSERT INTO residents") || call !== 3) return undefined;
  const batch = JSON.parse(String(params[0]));
  batch[batch.length - 1].birthdate = "1990-02-31";
  return [JSON.stringify(batch)];
}, seen)).then(() => "saved", (e: { code?: string }) => e.code ?? String(e));
check("rollback", "PostgreSQL refuses the last row of the third batch after 1,000 rows were inserted: none remain", badRow === "22008" && seen.inserted === 1000 && same(beforeF, await state()), `PostgreSQL error ${badRow} after ${seen.inserted} inserted rows; residents ${(await state()).residents} (before ${beforeF.residents}), audit entries +${(await state()).audits - beforeF.audits}`);
seen.inserted = 0;
const badAudit = await save(altered((sql, params) => (/INSERT INTO admin_action_audit_logs/.test(sql) ? params.map((p) => (typeof p === "string" && p.startsWith("{") ? "{" : p)) : undefined), seen)).then(() => "saved", (e: { code?: string }) => e.code ?? String(e));
check("rollback", "a failing audit entry undoes all 1,200 rows", badAudit !== "saved" && seen.inserted === 1200 && same(beforeF, await state()), `PostgreSQL error ${badAudit} after ${seen.inserted} inserted rows; residents ${(await state()).residents}`);

// The real command, cut off from the database after its rows are written: another session holds the audit table, so the command waits there.
async function cutOff(how: "terminate" | "wait") {
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE admin_action_audit_logs IN SHARE MODE");
    const running = apply(listF, checkF.code);
    let waiting: { pid: number } | undefined;
    for (let i = 0; i < 100 && !waiting; i++) {
      await new Promise((r) => setTimeout(r, 200));
      waiting = (await pool.query(`SELECT pid FROM pg_locks WHERE relation = 'admin_action_audit_logs'::regclass AND NOT granted`)).rows[0];
    }
    const held = await locksLeft();
    if (how === "terminate" && waiting) await pool.query("SELECT pg_terminate_backend($1)", [waiting.pid]);
    const result = await running;
    return { result, reached: Boolean(waiting), held };
  } finally { await holder.query("ROLLBACK"); holder.release(); }
}
const cut = await cutOff("terminate");
check("rollback", "the real command loses its database connection after writing 1,200 rows: none remain, and it says that it failed", cut.reached && cut.held === 1 && cut.result.exit === 1 && /1200 of 1200 prepared/.test(cut.result.text) && /FAILED \((57P01|[A-Za-z]*Error|ECONNRESET)\)/.test(cut.result.text) && same(beforeF, await state()), `reached the end: ${cut.reached}; ${last(cut.result.text)}; residents ${(await state()).residents}`);
const slow = await cutOff("wait");
check("rollback", "the real command gives up when a table stays locked (10 seconds) and undoes everything", slow.reached && slow.result.exit === 1 && /55P03/.test(slow.result.text) && same(beforeF, await state()), last(slow.result.text));
check("rollback", "no lock on the masterlist is left behind", (await locksLeft()) === 0, `${await locksLeft()} locks`);
check("rollback", "no misleading “imported” audit entry", (await state()).audits === beforeF.audits, `${(await state()).audits - beforeF.audits} new entries`);

// ===== 7. Two at once ==================================================================
const listG = file("list-g.csv", big("MATIYAGA", 300)), checkG = await dry(listG), beforeG = await state();
const pair = await Promise.all([apply(listG, checkG.code), apply(listG, checkG.code)]);
const afterG = await state();
check("at once", "two identical imports: one adds 300, the other is refused, no duplicates", pair.map((r) => r.exit).sort().join() === "0,1" && afterG.residents === beforeG.residents + 300 && afterG.audits === beforeG.audits + 1, `${pair.map((r) => last(r.text)).join(" || ")}; residents +${afterG.residents - beforeG.residents}`);

const listH = file("list-h.csv", [["Honorata", "", "Kabigting", "", "1977-07-07", ADDRESS, "Purok 1", "", ""], ["Isagani", "", "Lualhati", "", "1976-07-07", ADDRESS, "Purok 1", "", ""]]);
const checkH = await dry(listH), beforeH = await state();
const adding = await pool.connect();
await adding.query("BEGIN");
await adding.query(`INSERT INTO residents(first_name,last_name,birthdate,address,purok,masterlist_status,record_source) VALUES ('HONORATA','KABIGTING','1977-07-07',$1,'Purok 1','active','admin_entry')`, [ADDRESS]);
const blocked = apply(listH, checkH.code);
let waited = false;
for (let i = 0; i < 60 && !waited; i++) {
  await new Promise((r) => setTimeout(r, 150));
  waited = (await pool.query(`SELECT 1 FROM pg_locks WHERE relation = 'residents'::regclass AND mode = 'ShareRowExclusiveLock' AND NOT granted`)).rowCount === 1;
}
await adding.query("COMMIT"); adding.release();
const raced = await blocked, afterH = await state();
check("at once", "someone is adding the same person: the import waits, sees them, and is refused as a whole", waited && raced.exit === 1 && /changed since that check/.test(raced.text) && afterH.residents === beforeH.residents + 1, `waited: ${waited}; ${last(raced.text)}; residents +${afterH.residents - beforeH.residents}`);

const listI = file("list-i.csv", [["Jovita", "", "Makiling", "", "1969-07-07", ADDRESS, "Purok 1", "", ""]]);
const checkI = await dry(listI), bytesI = readFileSync(listI);
let release = () => {}; const gate = new Promise<void>((r) => { release = r; });
let locked = () => {}; const isLocked = new Promise<void>((r) => { locked = r; });
const importing = withTransaction(async (client) => {
  const out = await importer.saveImport(client, { actor: admin, rows: importer.readImportFile(bytesI), fileHash: sha256Hex(bytesI), code: checkI.code });
  locked(); await gate; return out;
});
await isLocked;
let finished = false;
const byAdmin = createResidentRecord({ actor: await makeAdmin("second-admin"), payload: { first_name: "JOVITA", last_name: "MAKILING", birthdate: "1969-07-07", address: ADDRESS, purok: "Purok 1" } }).then((r) => { finished = true; return r; }, (e: Error) => { finished = true; return { created: "error " + e.message }; });
await new Promise((r) => setTimeout(r, 1500));
const waitedForImport = !finished;
release(); await importing;
const outcome = await byAdmin, jovitas = (await pool.query("SELECT count(*)::int AS n FROM residents WHERE lower(last_name) = 'makiling'")).rows[0].n;
check("at once", "an administrator adds the same person during an import: no silent duplicate", outcome.created === false && jovitas === 1, `had to wait: ${waitedForImport}; created: ${outcome.created}; records with that name: ${jovitas}`);

// ===== 8. After the failures ===========================================================
const recheck = await dry(listF);
const corrected = await apply(listF, recheck.code);
const end = await state();
check("rollback", "the same import succeeds afterwards", corrected.exit === 0 && /IMPORTED: 1200 added/.test(corrected.text), last(corrected.text));
const untouched = (await pool.query(`SELECT id, first_name, middle_name, last_name, suffix, birthdate::text AS birthdate, address, purok, resident_code, masterlist_status, record_source, user_id, verification_status FROM residents WHERE id = ANY($1) ORDER BY id`, [saved.map((r) => r.id)])).rows;
check("rollback", "the 11 residents of the first import are still exactly as written", same(saved, untouched), "identical");
check("links", "no import ever linked an account", end.linked === before.linked, `${before.linked} -> ${end.linked}`);
const twice = (await pool.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM residents WHERE record_source <> 'registration' GROUP BY lower(first_name), lower(last_name), coalesce(suffix,''), birthdate HAVING count(*) > 1 AND max(id) > $1) d`, [newestBefore])).rows[0].n;
check("duplicates", "nobody from this run is on the masterlist twice", twice === 0, `${twice} found`);
check("isolation", "nothing tried to leave this computer", refusedRequests.length === 0, `${refusedRequests.length} web requests`);

rmSync(folder, { recursive: true });
for (const name of existsSync(REPORT_FOLDER) ? readdirSync(REPORT_FOLDER) : []) if (!reportsBefore.has(name)) rmSync(join(REPORT_FOLDER, name));
console.log(`\n${passed} passed, ${failed} failed`);
await pool.end();
process.exit(failed ? 1 : 0);
