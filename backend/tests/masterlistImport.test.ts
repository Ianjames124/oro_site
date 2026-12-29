// The masterlist importer, with made-up people only. No database is used: saving is tested with a stand-in, so
// these tests show that an error stops everything and asks for a rollback, not that PostgreSQL performs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { locationProblem, PRIVATE_FOLDER, PROJECT_ROOT, TEMPLATE } from "../scripts/lib/masterlistFiles.ts";
import { pool } from "../src/database/pool.ts";
import { withTransaction, type TxClient } from "../src/database/transaction.ts";
import type { ComparableResident } from "../src/repositories/residentRepository.ts";
import * as importer from "../src/services/masterlistImport.ts";
import { compareKeys, comparisonNames, createNameIndex, type NameFields } from "../src/utils/personName.ts";

type Cells = Record<string, string | undefined>;
const HOME = { address: "Sample Street", purok: "Purok 1" };
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
function csv(people: Cells[]): string {
  const columns = [...new Set(["first_name", "middle_name", "last_name", "suffix", "address", "purok", ...people.flatMap((p) => Object.keys(p))])];
  return [columns.join(","), ...people.map((person) => columns.map((c) => quote(({ ...HOME, ...person } as Cells)[c] ?? "")).join(","))].join("\r\n");
}
const read = (...people: Cells[]) => importer.readImportText(csv(people));
let nextId = 100;
const onRecord = (person: Cells, extra: Partial<ComparableResident> = {}): ComparableResident => ({
  id: nextId++, user_id: null, middle_name: null, suffix: null, birthdate: null, resident_code: null, house_no: null, ...HOME,
  masterlist_status: "active", record_source: "admin_entry", ...person, ...extra } as ComparableResident);
const plan = (people: Cells[], existing: ComparableResident[] = [], approved: number[] = []) =>
  importer.planImport({ rows: read(...people), existing, approved, fileHash: "f" });
const results = (p: importer.ImportPlan) => p.rows.map((row) => row.result);
const juan = { first_name: "Juan", middle_name: "Reyes", last_name: "Dela Cruz", birthdate: "1990-01-02" };

// -- The file --------------------------------------------------------------------------

test("reads what Excel and WPS save: BOM, quoted commas, doubled quotes, line breaks in a cell, any line ending", () => {
  const body = ["First Name,LAST-NAME, address ,purok,middle_name,,", '"JUAN","PEÑA","12, Sample St. ""A""",Purok 1,,,', "", 'Ana,O’Brien,"Line 1', 'Line 2",Purok 2,,,'];
  for (const ending of ["\r\n", "\n", "\r"]) {
    const rows = importer.readImportFile(new TextEncoder().encode(`\uFEFF${body.join(ending)}${ending}`));
    assert.deepEqual(rows.map((row) => row.row), [2, 4], "the blank row still counts, as in the spreadsheet");
    assert.equal(rows[0].values.last_name, "PEÑA");
    assert.equal(rows[0].values.address, '12, Sample St. "A"');
    assert.equal(rows[1].values.last_name, "O’Brien");
    assert.deepEqual(rows[0].problems, []);
    assert.equal(rows[0].status, "active");
    assert.ok(!rows[0].values.birthdate && !rows[0].values.middle_name);
  }
});

test("official names are kept as written, apart from outer and repeated spaces", () => {
  const [row] = read({ first_name: "  MA.  TERESA ", middle_name: "Dela Peña-Reyes", last_name: "D'Souza", suffix: "JR." });
  assert.deepEqual([row.values.first_name, row.values.middle_name, row.values.last_name, row.values.suffix], ["MA. TERESA", "Dela Peña-Reyes", "D'Souza", "JR."]);
});

test("a file that cannot be read safely is refused, without repeating what is in it", () => {
  const good = "first_name,last_name,address,purok\n";
  const refused: [string | Uint8Array, RegExp][] = [
    [new Uint8Array([0x50, 0x4b, 3, 4]), /workbook/],
    [new Uint8Array([...new TextEncoder().encode(good), 0x50, 0x65, 0xf1, 0x61]), /not UTF-8/],
    [new Uint8Array([0xff, 0xfe, 0x66, 0x00]), /not UTF-8/],
    [`${good}Secreta\uFFFD,X,Y,Z`, /damaged letters/],
    [good, /no residents/],
    ["", /Row 1/],
    [`${good}"Secreta,X,Y,Z`, /not closed/],
    [`${good}"Secreta"x,X,Y,Z`, /Row 2 .*closing quotation/],
    ["first_name;last_name;address;purok\nSecreta;X;Y;Z", /separated by ";"/],
    ["first_name\tlast_name\taddress\tpurok\nSecreta\tX\tY\tZ", /tabs/],
    ["Secreta,Person,Street,Purok 1\nA,B,C,D", /none of the expected/],
    ["first_name,last_name,address,purok,Secreta\nA,B,C,D,E", /not allowed: number 5/],
    ["first_name,last_name,address,purok,First Name\nA,B,C,D,E", /twice: number 5/],
    ["first_name,last_name\nSecreta,B", /Missing columns: address, purok/],
    [good + "A,B,C,D\n".repeat(importer.MAX_ROWS + 1), /more than 20,000/],
  ];
  for (const [content, reason] of refused) {
    assert.throws(() => importer.readImportFile(typeof content === "string" ? new TextEncoder().encode(content) : content), (error: Error) => {
      assert.ok(error instanceof importer.ImportRefused, String(reason));
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /secreta/i);
      return true;
    });
  }
});

test("birthdates: one meaning is accepted, anything ambiguous is refused with the reason", () => {
  for (const text of ["1990-02-01", "1990/2/1", "February 1, 1990", "1 February 1990", "01-Feb-1990", "feb. 1 1990"]) {
    assert.deepEqual(importer.readBirthdate(text), { date: "1990-02-01" }, text);
  }
  for (const [text, reason] of [["01/02/1990", /mixed up/], ["13/02/1990", /mixed up/], ["1-2-90", /mixed up/], ["1-Feb-90", /two-digit/], ["32905", /spreadsheet number/],
    ["1990", /spreadsheet number/], ["1990-02-30", /real date/], ["31 April 1990", /real date/], ["1090-02-01", /before 1900/], ["Pebrero 1 1990", /not supported/], ["unknown", /not supported/]] as const) {
    assert.match((importer.readBirthdate(text) as { problem: string }).problem, reason, text);
  }
  const [future] = read({ ...juan, birthdate: "2999-01-01" });
  assert.match(future.problems.join(), /birthdate/);
});

test("a faulty row is reported by column and never quotes the cell", () => {
  const rows = read(
    { first_name: "Secreta", last_name: "" }, { ...juan, last_name: "SecretaPeÃ±a" }, { ...juan, last_name: "SecretaPe?a" }, { ...juan, suffix: "N/A" },
    { ...juan, occupation: "#NAME?" }, { ...juan, resident_code: "1.2E+11" }, { ...juan, masterlist_status: "secreta" }, { ...juan, first_name: "-" }, { ...juan, purok: "" });
  const expected = [/last_name/, /last_name.*damaged/, /last_name.*question mark/, /suffix.*blank/, /occupation.*error/, /resident_code.*Text/, /masterlist_status/, /no letters/, /purok/];
  rows.forEach((row, index) => { assert.match(row.problems.join(" "), expected[index]); assert.doesNotMatch(row.problems.join(" "), /secreta/i); });
  assert.ok(results(plan([{ first_name: "A", last_name: "" }, juan])).includes("invalid"));
  const extra = importer.readImportText("first_name,last_name,address,purok\nA,B,Sample St., Legazpi,Purok 1");
  assert.match(extra[0].problems.join(), /more cells/);
});

// -- Who is who ------------------------------------------------------------------------------

test("importing again adds nobody, whatever the status on record, and changes no status", () => {
  for (const status of ["active", "inactive", "moved_out", "deceased"]) {
    const again = plan([{ ...juan, first_name: "JUAN", last_name: "DELA  CRUZ" }], [onRecord(juan, { masterlist_status: status })]);
    assert.deepEqual(results(again), ["existing"], status);
    assert.equal(again.toAdd.length, 0);
    assert.equal(/file says/.test(again.rows[0].reasons.join()), status !== "active");
  }
  const people = [juan, { first_name: "Ana", last_name: "Synthetic" }, { first_name: "Leo", last_name: "Synthetic", resident_code: "S-1", masterlist_status: "Moved Out" }];
  const first = plan(people);
  assert.deepEqual(results(first), ["new", "new", "new"]);
  const saved = first.toAdd.map((row) => onRecord(row.values as Cells, { masterlist_status: row.status }));
  assert.equal(saved[2].masterlist_status, "moved_out");
  assert.deepEqual(results(plan(people, saved)), ["existing", "existing", "existing"]);
});

test("the same name is the same person only when something else agrees", () => {
  const cases: [string, Cells, Cells, importer.RowResult, importer.RowFlag?][] = [
    ["same birthdate", {}, {}, "existing"],
    ["other birthdate", {}, { birthdate: "1960-01-02" }, "review", "birthdate"],
    ["one birthdate missing", { birthdate: "" }, {}, "review", "same_name"],
    ["no birthdates, same address", { birthdate: "" }, { birthdate: "" }, "existing"],
    ["no birthdates, other address", { birthdate: "" }, { birthdate: "", address: "Other Street" }, "review", "same_name"],
    ["same code, a birthdate missing", { resident_code: "s-1", birthdate: "" }, { resident_code: "S-1" }, "existing"],
    ["same code, other birthdate", { resident_code: "S-1" }, { resident_code: "S-1", birthdate: "1960-01-02" }, "review", "resident_code"],
    ["other codes, same birthdate", { resident_code: "S-1" }, { resident_code: "S-2" }, "review", "same_name"],
  ];
  for (const [label, inFile, listed, result, flag] of cases) {
    const against = plan([{ ...juan, ...inFile }], [onRecord({ ...juan, ...listed, birthdate: (listed.birthdate ?? juan.birthdate) || null } as Cells)]);
    assert.deepEqual(results(against), [result], label);
    if (flag) assert.ok(against.rows[0].flags.has(flag), label);
    const within = plan([{ ...juan, ...listed }, { ...juan, ...inFile }]);
    assert.deepEqual(results(within), result === "existing" ? ["new", "duplicate"] : ["review", "review"], `${label}, within the file`);
  }
});

test("similar names wait for a person; relatives with another suffix or birthdate do not", () => {
  const jose = { first_name: "José", last_name: "Peña", birthdate: "1990-01-02" };
  const against = (inFile: Cells, listed = jose) => plan([inFile], [onRecord(listed)]).rows[0];
  assert.equal(against({ ...jose, last_name: "Pena" }).result, "review");
  assert.equal(against({ ...jose, last_name: "Pena", birthdate: "" }).result, "review");
  const other = against({ ...jose, last_name: "Pena", birthdate: "1960-05-05" });
  assert.deepEqual([other.result, other.flags.has("possible_match")], ["new", true]);
  const senior = { ...jose, suffix: "Sr." };
  assert.deepEqual([against({ ...jose, suffix: "Jr.", birthdate: "" }, senior).result], ["new"]);
  assert.equal(against({ ...jose, suffix: "Jr." }, senior).result, "review", "same birthdate but another suffix");
  assert.equal(against({ ...jose, first_name: "Marie" }).reasons.length, 0);
});

test("a resident code used by someone else holds every row involved and cannot be waved through", () => {
  const people = [{ ...juan, resident_code: "S-1" }, { first_name: "Ana", last_name: "Synthetic", resident_code: " s-1 " }, { first_name: "Leo", last_name: "Synthetic" }];
  const inFile = plan(people);
  assert.deepEqual(results(inFile), ["review", "review", "new"]);
  assert.ok(inFile.rows[0].flags.has("resident_code") && !inFile.rows[0].canApprove);
  assert.throws(() => plan(people, [], [2]), /Row 2 cannot be approved/);
  const listed = plan([people[0]], [onRecord({ first_name: "Zoe", last_name: "Synthetic", resident_code: "S-1" }, { masterlist_status: "deceased" })]);
  assert.deepEqual(results(listed), ["review"]);
});

test("someone approved outside the masterlist is held for reconciliation, never merged or linked", () => {
  const approved = (person: Cells) => onRecord(person, { record_source: "registration", user_id: 9 });
  const same = plan([juan], [approved(juan)]).rows[0];
  assert.equal(same.result, "review");
  assert.ok(same.flags.has("reconcile") && same.flags.has("linked_account") && !same.canApprove);
  assert.throws(() => plan([juan], [approved(juan)], [2]), /cannot be approved/);
  const maybe = plan([{ ...juan, birthdate: "" }], [approved(juan)]).rows[0];
  assert.ok(maybe.flags.has("reconcile") && maybe.canApprove);
  assert.equal(plan([{ ...juan, birthdate: "" }], [approved(juan)], [2]).toAdd.length, 1);
  assert.deepEqual(results(plan([{ ...juan, first_name: "Pedro" }], [approved(juan)])), ["new"]);
  const linked = plan([juan], [onRecord(juan, { user_id: 9 })]).rows[0];
  assert.deepEqual([linked.result, linked.flags.has("linked_account")], ["existing", true]);
});

test("--add-rows adds only rows held for review, and changes the confirmation code", () => {
  const namesake = onRecord({ ...juan, birthdate: "1960-01-02" });
  const before = plan([juan], [namesake]);
  const after = plan([juan], [namesake], [2]);
  assert.deepEqual([before.toAdd.length, after.toAdd.length], [0, 1]);
  assert.notEqual(before.code, after.code);
  assert.throws(() => plan([juan], [], [2]), /does not need your approval/);
  assert.throws(() => plan([juan], [], [77]), /not in the file: 77/);
  assert.deepEqual(importer.readRowList(" 4,7, 9-11,7"), [4, 7, 9, 10, 11]);
  for (const bad of ["x", "5-3", "1-999999", "-4"]) assert.throws(() => importer.readRowList(bad), importer.ImportRefused);
});

test("the report counts every row once, gives reasons, and holds no personal details", () => {
  const people = [juan, { ...juan }, { ...juan, last_name: "Secreta", birthdate: "01/02/1990" }, { first_name: "Ana", last_name: "Secreta", birthdate: "1980-01-01" }, { first_name: "Leo", last_name: "Secreta" }];
  const p = plan(people, [onRecord(juan, { id: 41 }), onRecord({ ...people[3], birthdate: "1950-01-01" }, { id: 42 })]);
  assert.deepEqual(results(p), ["existing", "duplicate", "invalid", "review", "new"]);
  const counts = Object.fromEntries(importer.summarize(p));
  assert.equal(counts["Rows in the file"], counts["WILL BE ADDED"] + counts["Already on the masterlist (skipped)"] + counts["Repeated rows in the file (skipped)"]
    + counts["NEED YOUR REVIEW (not added)"] + counts["INVALID (must be corrected)"]);
  const output = importer.reportCsv(p) + importer.attention(p).map(importer.describeRow).join("\n");
  for (const expected of [/record 41/, /record 42/, /Repeats row 2/, /mixed up/]) assert.match(output, expected);
  for (const secret of ["Secreta", "Dela Cruz", "Sample Street", "1990", "1980", "1950"]) assert.ok(!output.includes(secret), secret);
});

// -- Many rows ---------------------------------------------------------------------------------

const FIRST = ["Maria", "Ma. Teresa", "Maria Teresa", "José", "Jose", "Juan", "J", "Anne-Marie", "Anne Marie", "Annemarie", "Marie", "Jun Jr."];
const LAST = ["Dela Cruz", "De La Cruz", "Delacruz", "Peña", "Pena", "Reyes", "Reyes Jr.", "O'Brien", "OBrien", "Sta. Maria", "Santa Maria", "San Jose", "Cruz"];

test("the index finds every pair that comparing everyone with everyone finds", () => {
  const fixtures = (JSON.parse(readFileSync(new URL("./fixtures/nameRules.json", import.meta.url), "utf8")).compare as { a: NameFields; b: NameFields }[]).flatMap(({ a, b }) => [a, b]);
  const made = FIRST.flatMap((first_name) => LAST.flatMap((last_name) => [null, "R.", "Reyes"].flatMap((middle_name) => [null, "Jr", "Sr."].map((suffix) => ({ first_name, middle_name, last_name, suffix })))));
  const swapped = made.filter((_, i) => i % 7 === 0).map((n) => ({ ...n, first_name: n.last_name, last_name: n.first_name }));
  const names = [...fixtures, ...made, ...swapped].map(comparisonNames).filter((n) => n !== null);
  const index = createNameIndex<number>();
  names.forEach((name, i) => index.add(name, i));
  let related = 0;
  names.forEach((name, i) => {
    const found = index.find(name);
    names.slice(0, i).forEach((other, j) => {
      const compared = compareKeys(name, other);
      if (compared.outcome === "different" && !compared.same_first_and_last) return;
      related++;
      if (!found.has(j)) assert.fail(`${JSON.stringify(names[i])} and ${JSON.stringify(names[j])}`);
    });
  });
  assert.ok(related > names.length);
});

/** Made-up people whose names repeat about as much as in a real barangay. */
function crowd(size: number): Cells[] {
  const part = (n: number) => { let s = ""; for (let i = 0; i < 3; i++) { s += "bdglmnprst"[n % 10] + "aeiou"[Math.floor(n / 10) % 5]; n = Math.floor(n / 50) + 7; } return s; };
  return Array.from({ length: size }, (_, i) => ({ first_name: `${part((i * 7919) % 900)}${i % 3 ? ` ${part((i * 31) % 600)}` : ""}`, middle_name: part((i * 104729) % 1500 + 40), last_name: part((i * 6841) % 2000 + 90),
    birthdate: `${1930 + (i * 13) % 90}-${String(1 + (i * 5) % 12).padStart(2, "0")}-${String(1 + (i * 11) % 28).padStart(2, "0")}`, resident_code: `SYN-${i}` }));
}

test("20,000 rows against 20,000 records are compared in seconds, not once per row", () => {
  const people = crowd(importer.MAX_ROWS);
  const file = new TextEncoder().encode(csv(people));
  const started = performance.now();
  const rows = importer.readImportFile(file);
  const again = importer.planImport({ rows, existing: people.map((person) => onRecord(person)), fileHash: "f" });
  const seconds = (performance.now() - started) / 1000;
  console.log(`# 20,000 rows: ${seconds.toFixed(1)} s, ${Math.round(file.length / 1e5) / 10} MB`);
  assert.equal(again.toAdd.length, 0);
  assert.ok(again.rows.filter((row) => row.result === "existing").length > 19_000);
  assert.ok(seconds < 60, `${seconds} s`);
});

// -- Saving, with a stand-in for the database ----------------------------------------------------

function standIn(existing: ComparableResident[], fail?: (sql: string, call: number) => boolean) {
  const log: string[] = [];
  const inserted: Record<string, unknown>[] = [];
  let id = 500;
  const audits: unknown[][] = [];
  const client = {
    release: () => log.push("release"),
    on() {}, off() {},
    async query(sql: string, values: unknown[] = []) {
      const word = sql.trim().split(/\s+/).slice(0, 3).join(" ");
      log.push(word);
      if (fail?.(sql, log.filter((l) => l === word).length)) throw Object.assign(new Error("made-up failure"), { code: "23514" });
      if (sql.includes("FROM users")) return { rows: [{ role: "admin", verification_status: "approved", auth_version: "1" }] };
      if (sql.includes("INSERT INTO residents")) { const batch = JSON.parse(values[0] as string); inserted.push(...batch); return { rows: batch.map(() => ({ id: id++ })) }; }
      if (sql.includes("FROM residents")) return { rows: existing };
      if (/^\s*INSERT/.test(sql)) audits.push(values);
      return { rows: [] };
    },
  };
  return { client: client as unknown as TxClient, log, inserted, audits };
}
const actor = { id: 1, name: "Admin", email: "admin@example.invalid", role: "admin", verificationStatus: "approved", authVersion: "1" } as never;
async function save(db: ReturnType<typeof standIn>, people: Cells[], code: string, approved: number[] = []) {
  const connect = pool.connect;
  pool.connect = (async () => db.client) as never;
  try {
    return await withTransaction((client) => importer.saveImport(client, { actor, rows: read(...people), approved, fileHash: "f", code }));
  } finally { pool.connect = connect; }
}

test("saving: one transaction, locked first, in batches, one audit entry without names", async () => {
  const people = crowd(1200);
  const checked = plan(people);
  const db = standIn([]);
  const { added } = await save(db, people, checked.code);
  assert.equal(added, checked.toAdd.length);
  assert.equal(db.inserted.length, added);
  assert.equal(db.inserted[0].first_name, people[0].first_name);
  assert.equal(db.inserted[0].masterlist_status, "active");
  assert.ok(!db.inserted.some((row) => "user_id" in row || "verification_status" in row));
  assert.deepEqual([db.log[0], ...db.log.slice(-2)], ["BEGIN", "COMMIT", "release"]);
  assert.equal(db.log.filter((l) => l === "INSERT INTO residents").length, Math.ceil(added / importer.BATCH_SIZE));
  const lock = db.log.indexOf("LOCK TABLE residents");
  assert.ok(lock > 0 && lock < db.log.indexOf("SELECT id, user_id,"), "nobody else can write between the comparison and the saving");
  assert.equal(db.audits.length, 1);
  assert.ok(!JSON.stringify(db.audits).includes(people[0].last_name!));
  assert.match(JSON.stringify(db.audits), /500,\d+/);
});

test("an error in a later batch or in the audit entry stops everything and asks for a rollback", async () => {
  const people = crowd(1200);
  const { code } = plan(people);
  for (const fail of [(sql: string, call: number) => sql.includes("INSERT INTO residents") && call === 3, (sql: string) => /^\s*INSERT INTO (?!residents)/.test(sql)]) {
    const db = standIn([], fail);
    await assert.rejects(save(db, people, code), /made-up failure/);
    assert.ok(!db.log.includes("COMMIT"));
    assert.deepEqual(db.log.slice(-2), ["ROLLBACK", "release"]);
  }
});

test("nothing is saved when the masterlist, the file or the approved rows changed since the check", async () => {
  const { code } = plan([juan]);
  const changed: [ComparableResident[], Cells[], string][] = [[[onRecord(juan)], [juan], code], [[], [juan, { first_name: "Ana", last_name: "Synthetic" }], code], [[], [juan], "00000000"]];
  for (const [existing, people, given] of changed) {
    const db = standIn(existing);
    await assert.rejects(save(db, people, given), /changed since that check/);
    assert.deepEqual([db.inserted.length, db.log.includes("COMMIT")], [0, false]);
  }
});

test("invalid rows block the whole import, and a file with nobody new writes nothing", async () => {
  const mixed = [juan, { ...juan, first_name: "Ana", birthdate: "01/02/1990" }];
  const blocked = standIn([]);
  await assert.rejects(save(blocked, mixed, plan(mixed).code), /invalid rows/);
  assert.equal(blocked.inserted.length, 0);
  const listed = [onRecord(juan)];
  const db = standIn(listed);
  assert.equal((await save(db, [juan], plan([juan], listed).code)).added, 0);
  assert.deepEqual([db.inserted.length, db.audits.length], [0, 0]);
});

test("an account that is no longer an administrator cannot import", async () => {
  const db = standIn([]);
  const query = db.client.query.bind(db.client) as unknown as (sql: string, values?: unknown[]) => Promise<unknown>;
  db.client.query = (async (sql: string, values?: unknown[]) => (sql.includes("FROM users") ? { rows: [{ role: "resident", verification_status: "approved", auth_version: "1" }] } : query(sql, values))) as never;
  await assert.rejects(save(db, [juan], plan([juan]).code), /no longer active/);
  assert.equal(db.inserted.length, 0);
});

test("record numbers are kept short in the audit entry", () => {
  assert.deepEqual(importer.idRanges([4, 5, 6, 9, 12, 13]), [[4, 6], [9, 9], [12, 13]]);
});

// -- Private files --------------------------------------------------------------------------------

test("Git ignores private masterlist files, and still keeps the made-up template", () => {
  const git = (...args: string[]) => spawnSync("git", ["-C", PROJECT_ROOT, ...args], { encoding: "utf8" });
  const ignored = (path: string) => git("check-ignore", "--no-index", "-q", path).status === 0;
  for (const path of ["private-masterlist/list.csv", "private-masterlist/list.xlsx", "private-masterlist/reports/check.csv", "private-masterlist/notes.txt", "list.csv", "docs/List.XLSX",
    "backend/masterlist.CSV", "backend/list.xls", "mobile/list.xlsm", "frontend/public/list.csv", "list.tsv", "list.ods", "list.et"]) assert.ok(ignored(path), path);
  for (const path of ["private-masterlist/README.md", "docs/masterlist-import-template.csv", "backend/tests/fixtures/made-up.csv", "backend/src/services/masterlistImport.ts"]) assert.ok(!ignored(path), path);
  const tracked = git("ls-files").stdout.split("\n").filter((path) => /\.(csv|tsv|xl\w+|ods|ett?)$/i.test(path) || (path.startsWith("private-masterlist/") && !path.endsWith("README.md")));
  assert.deepEqual(tracked.filter((path) => path !== "docs/masterlist-import-template.csv"), []);
});

test("the importer refuses a list lying elsewhere in the project, and never imports the template", () => {
  assert.equal(locationProblem(TEMPLATE, false), null);
  assert.match(locationProblem(TEMPLATE, true)!, /made-up people/);
  assert.match(locationProblem(join(PROJECT_ROOT, "backend", "package.json"), false)!, /inside the project/);
  assert.equal(locationProblem(join(PRIVATE_FOLDER, "README.md"), true), null);
  assert.match(locationProblem(join(PRIVATE_FOLDER, "missing.csv"), false)!, /not found/);
  const folder = mkdtempSync(join(tmpdir(), "masterlist-"));
  try {
    writeFileSync(join(folder, "list.csv"), "x");
    assert.equal(locationProblem(join(folder, "list.csv"), true), null);
  } finally { rmSync(folder, { recursive: true }); }
});

test("the template is a valid file", () => {
  const rows = importer.readImportFile(readFileSync(TEMPLATE));
  assert.deepEqual(rows.flatMap((row) => row.problems), []);
  assert.deepEqual(new Set(results(importer.planImport({ rows, existing: [], fileHash: "f" }))), new Set(["new"]));
});
