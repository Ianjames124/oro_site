/** Reading, column matching and name splitting for the administrator's masterlist import. Fictional files only. */
import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "./helpers/zip.ts";
import { day, workbook, type Cell } from "./helpers/fictionalWorkbook.ts";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/not_a_database";
const { readFile } = await import("../src/services/importFile/readFile.ts");
const { readInWorker } = await import("../src/services/importFile/readInWorker.ts");
const { describeColumns, findHeaderRow, suggestField } = await import("../src/services/importFile/columns.ts");
const { splitFullName } = await import("../src/services/importFile/fullName.ts");
const { countRows, describeRow, findRows, startReview } = await import("../src/services/importFile/review.ts");
const { WorkStopped } = await import("../src/utils/turns.ts");
type Field = import("../src/services/importFile/columns.ts").Field;

const limits = { rows: 20_000, columns: 100, cells: 500_000, sheets: 30, tables: 100, unpackedBytes: 80_000_000 };
const text = (value: string) => Buffer.from(value);
const HEAD = ["RESIDENT ID", "FIRST NAME", "M.I.", "APELYIDO", "EXT", "KAARAWAN", "ADDRESS", "ZONE"];
const PEOPLE: Cell[][] = [
  ["00042", "Niño José", "D.", "Dela Peña", "Jr.", day("1990-02-01"), "12 Rizal St", "1"],
  ["00043", "Ana-Marie", null, "O'Campo", null, day("2000-02-29", "yyyy-mm-dd"), "14 Rizal St", "2"],
];
const read = (sheets: Parameters<typeof workbook>[0], type: "xlsx" | "biff8" | "ods" = "xlsx") => readFile(workbook(sheets, type), type === "biff8" ? "xls" : type, limits);
/** Uses the suggestions as they are. */
async function preview(sheet: ReturnType<typeof readFile>["sheets"][number]) {
  const header = findHeaderRow(sheet)!.row;
  const columns = Object.fromEntries(describeColumns(sheet, header).flatMap(({ index, suggestion }) => (suggestion ? [[index, suggestion]] : []))) as Record<number, Field>;
  const review = await startReview({ key: "", book: [sheet], choices: [{ index: 0, header, columns }], existing: [] }, () => false);
  return { review, rows: review.rows.map((row) => describeRow(review, row)) };
}

for (const [label, type] of [["XLSX", "xlsx"], ["XLS", "biff8"], ["ODS", "ods"]] as const) {
  test(`${label}: names, leading zeros and birthdates stay exactly as written`, async () => {
    const book = read([{ name: "Purok 1", rows: [HEAD, ...PEOPLE] }], type);
    assert.deepEqual(book.sheets[0].rows[1], ["00042", "Niño José", "D.", "Dela Peña", "Jr.", "1990-02-01", "12 Rizal St", "1"]);
    const { rows } = await preview(book.sheets[0]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "ready", JSON.stringify(rows[0].issues));
    assert.deepEqual(rows[0].values, { resident_code: "00042", first_name: "Niño José", middle_name: "D.", last_name: "Dela Peña", suffix: "Jr.", birthdate: "1990-02-01", address: "12 Rizal St", purok: "1" });
    assert.equal(rows[1].values.last_name, "O'Campo");
    assert.equal(rows[1].values.birthdate, "2000-02-29");
    assert.equal(rows[1].values.middle_name, undefined);
  });
}

test("a resident code stored as a number keeps the zeros its format shows", () => {
  const book = read([{ name: "A", rows: [["CODE", "FIRST NAME", "LAST NAME"], [{ v: 42, t: "n", z: "00000" }, "Ana", "Reyes"]] }]);
  assert.equal(book.sheets[0].rows[1][0], "00042");
});

test("CSV and TSV are read as text: nothing is turned into a date or a number", () => {
  const csv = readFile(text('\ufeffCODE,FIRST NAME,LAST NAME,BIRTHDATE\r\n007,"Niño, Jr",Peñafrancia,01/02/1990\r\n'), "csv", limits);
  assert.deepEqual(csv.sheets[0].rows[1], ["007", "Niño, Jr", "Peñafrancia", "01/02/1990"]);
  const semicolons = readFile(text("CODE;FIRST NAME;LAST NAME\n007;Ana;Reyes\n"), "csv", limits);
  assert.deepEqual(semicolons.sheets[0].rows[1], ["007", "Ana", "Reyes"]);
  const tsv = readFile(text("CODE\tFIRST NAME\tLAST NAME\n007\tÁna\tReyes\n"), "tsv", limits);
  assert.deepEqual(tsv.sheets[0].rows[1], ["007", "Ána", "Reyes"]);
});

test("a birthdate that can mean two days is a problem, never a guess", async () => {
  const book = readFile(text("FIRST NAME,LAST NAME,BIRTHDATE,ADDRESS,PUROK\nAna,Reyes,01/02/1990,1 A St,1\n"), "csv", limits);
  const [row] = (await preview(book.sheets[0])).rows;
  assert.equal(row.status, "open");
  assert.equal(row.values.birthdate, "01/02/1990");
  assert.ok(row.issues.some(({ field, tag }) => field === "birthdate" && tag === "invalid"));
});

test("several worksheets are listed, with hidden ones marked", () => {
  const book = read([{ name: "Purok 1", rows: [HEAD, PEOPLE[0]] }, { name: "Purok 2", rows: [HEAD, PEOPLE[1]] }, { name: "Old", rows: [["x"]], hidden: true }]);
  assert.deepEqual(book.sheets.map(({ name, hidden }) => [name, hidden]), [["Purok 1", false], ["Purok 2", false], ["Old", true]]);
});

test("the row with the column names is found below titles, blank rows and merged headings", async () => {
  const book = read([{ name: "A", merges: ["A1:H1"], rows: [["BARANGAY 34 ORO SITE"], [], ["List of residents, 2026"], HEAD, ...PEOPLE, [], ["TOTAL", 2], ["Prepared by: A. Clerk"]] }]);
  assert.deepEqual(findHeaderRow(book.sheets[0]), { row: 3, sure: true });
  const { review } = await preview(book.sheets[0]);
  assert.equal(countRows(review).total, 2);
  assert.equal(countRows(review).left_out, 2);
  assert.ok(findRows(review, { filter: "left_out" }).every(({ left_out }) => left_out));
});

test("repeated column names are left out, and residents next to them are not", async () => {
  const { rows } = await preview(read([{ name: "A", rows: [HEAD, PEOPLE[0], HEAD, PEOPLE[1]] }]).sheets[0]);
  assert.deepEqual(rows.map(({ row, left_out }) => [row, left_out !== null]), [[2, false], [3, true], [4, false]]);
});

test("a merged cell is pointed out and its value is not copied to other residents", async () => {
  const { rows } = await preview(read([{ name: "A", merges: ["C2:C3"], rows: [["FIRST NAME", "LAST NAME", "ADDRESS", "PUROK"], ["Ana", "Reyes", "1 Rizal St", "1"], ["Ben", "Reyes", null, "1"]] }]).sheets[0]);
  assert.equal(rows[1].values.address, undefined);
  assert.ok(rows[1].issues.some(({ text: words }) => words.includes("merged cell")));
});

test("columns: English and Filipino titles are recognised, unclear ones are not certain", () => {
  for (const [title, field] of [["FIRST NAME", "first_name"], ["M.I.", "middle_name"], ["Apelyido", "last_name"], ["FULL NAME", "full_name"], ["DOB", "birthdate"], ["Birth Date (mm/dd/yyyy)", "birthdate"],
    ["KAARAWAN", "birthdate"], ["ZONE", "purok"], ["RESIDENT ID", "resident_code"], ["RESIDENCY STATUS", "masterlist_status"], ["Kasarian", "gender"]]) {
    assert.deepEqual(suggestField(title), { field, sure: true }, title);
  }
  assert.equal(suggestField("EXTENSION")?.sure, false);
  for (const title of ["REMARKS", "MOTHER'S LAST NAME", "", "NO."]) assert.equal(suggestField(title), null, title);
  const sheet = read([{ name: "A", rows: [["PANGALAN", "APELYIDO", "STATUS", "STATUS"], ["Ana", "Reyes", "Single", "Yes"]] }]).sheets[0];
  assert.deepEqual(describeColumns(sheet, 0).map(({ suggestion }) => suggestion), ["first_name", "last_name", "civil_status", null]);
});

test("full names: a clear name is split, an ambiguous one is flagged, a strange one is left alone", async () => {
  const { unclear, ...parts } = splitFullName("DELA PEÑA, Juan Miguel S. Jr.");
  assert.deepEqual([parts, unclear], [{ first_name: "Juan Miguel", middle_name: "S.", last_name: "DELA PEÑA", suffix: "Jr." }, null]);
  for (const name of ["Maria Teresa Santos Reyes", "Dela Cruz, Juan Santos", "Ana Reyes"]) assert.ok(splitFullName(name).unclear, name);
  assert.equal(splitFullName("Juan Santos De la Cruz").last_name, "De la Cruz");
  assert.deepEqual(splitFullName("Ana & Ben Reyes").last_name, "");
  const { rows } = await preview(readFile(text('FULL NAME,ADDRESS,PUROK\n"Peñaflor, Ana B.",1 A St,1\nMaria Teresa Santos Reyes,1 A St,1\n'), "csv", limits).sheets[0]);
  assert.deepEqual(rows.map(({ status }) => status), ["ready", "open"]);
  assert.ok(rows[1].tags.includes("check"));
  assert.equal(rows[1].values.full_name, "Maria Teresa Santos Reyes");
});

test("a missing birthdate is allowed, a missing last name is not", async () => {
  const result = await preview(readFile(text("FIRST NAME,LAST NAME,BIRTHDATE,ADDRESS,PUROK\nAna,Reyes,,1 A St,1\nBen,,1990-01-31,1 A St,1\n"), "csv", limits).sheets[0]);
  assert.deepEqual(result.rows.map(({ status }) => status), ["ready", "open"]);
  assert.deepEqual([countRows(result.review).no_birthdate, result.rows[1].issues[0].tag], [1, "missing"]);
});

test("formulas are never run: a saved result is flagged, a missing one is a problem", async () => {
  const { rows } = await preview(read([{ name: "A", rows: [["FIRST NAME", "LAST NAME", "ADDRESS", "PUROK"],
    [{ v: "Ana", t: "s", f: "UPPER(\"x\")" }, "Reyes", "1 A St", "1"], ["Ben", "Reyes", { t: "z", f: "HYPERLINK(\"http://example.invalid\")" }, "1"]] }]).sheets[0]);
  assert.deepEqual(rows.map(({ status, tags }) => [status, tags.includes("check"), tags.includes("missing")]), [["open", true, false], ["open", true, true]]);
  assert.equal(rows[0].values.first_name, "Ana");
  assert.ok(rows.every(({ issues }) => issues.some(({ text: words }) => words.includes("formula"))));
});

test("an XLS formula is flagged as well", () => {
  const sheet = read([{ name: "A", rows: [["FIRST NAME", "LAST NAME", "ADDRESS", "PUROK"], ["Ana", "Reyes", "1 A St", { v: 3, t: "n", bf: new Uint8Array([3, 0, 0x1e, 3, 0]) } as Cell]] }], "biff8").sheets[0];
  assert.equal(sheet.rows[1][3], "3");
  assert.equal(sheet.marks["1:3"], "formula");
});

test("search ignores accents and case", async () => {
  const { review } = await preview(read([{ name: "A", rows: [HEAD, ...PEOPLE] }]).sheets[0]);
  assert.deepEqual(["nino pena", "OCAMPO", "zzz"].map((search) => findRows(review, { search }).length), [1, 1, 0]);
});

test("files that are not what they say, are damaged or locked are refused in plain words", () => {
  const good = workbook([{ name: "A", rows: [HEAD, ...PEOPLE] }]);
  for (const [bytes, extension] of [[text("%PDF-1.7 x"), "xlsx"], [text("not a workbook"), "xlsx"], [text("<html><table></table></html>"), "xls"], [good.slice(0, good.length / 2), "xlsx"], [Buffer.alloc(0), "csv"],
    [Buffer.from([0x46, 0x4e, 0x0a, 0xd1, 0x41]), "csv"], [zipSync({ "word/document.xml": "<x/>", "[Content_Types].xml": "<Types/>" }), "xlsx"], [text('A,B\n"open,1\n'), "csv"]] as [Buffer, string][]) {
    assert.throws(() => readFile(bytes, extension, limits), (error: Error) => {
      assert.equal(error.constructor.name, "ImportRefused", `${extension}: ${error.message}`);
      assert.doesNotMatch(error.message, /undefined|TypeError|Unexpected|at /);
      return true;
    });
  }
});

test("too many rows only close that worksheet; too many cells or worksheets refuse the file", () => {
  const long = Array.from({ length: 12 }, (_, index) => [`Ana ${index}`, "Reyes"]);
  const book = readFile(workbook([{ name: "Long", rows: long }, { name: "Short", rows: long.slice(0, 3) }]), "xlsx", { ...limits, rows: 10 });
  assert.ok(book.sheets[0].problem);
  assert.equal(book.sheets[1].problem, null);
  assert.throws(() => readFile(workbook([{ name: "A", rows: long }]), "xlsx", { ...limits, cells: 10 }));
  assert.throws(() => readFile(workbook([{ name: "A", rows: long }, { name: "B", rows: long }]), "xlsx", { ...limits, sheets: 1 }));
});

test("a file that unpacks to far more than its size is stopped, in the worker as well", async () => {
  const bomb = zipSync({ "[Content_Types].xml": "<Types/>", "xl/workbook.xml": " ".repeat(30_000_000) });
  assert.ok(bomb.length < 100_000);
  assert.throws(() => readFile(bomb, "xlsx", { ...limits, unpackedBytes: 5_000_000 }), /larger|too|unpack/i);
  await assert.rejects(readInWorker(bomb, "xlsx", { ...limits, unpackedBytes: 5_000_000, memoryMb: 64, seconds: 20 }), { status: 422 });
});

test("the worker stops at its time limit and is usable again afterwards; one file at a time", async () => {
  const good = workbook([{ name: "A", rows: [HEAD, ...PEOPLE] }]);
  await assert.rejects(readInWorker(good, "xlsx", { ...limits, memoryMb: 128, seconds: 0.001 }), { status: 422 });
  const first = readInWorker(good, "xlsx", { ...limits, memoryMb: 128, seconds: 30 });
  await assert.rejects(readInWorker(good, "xlsx", { ...limits, memoryMb: 128, seconds: 30 }), { status: 503 });
  assert.equal((await first).sheets[0].rows.length, 3);
});

test("what a file is comes from its content: an Excel file named .csv is still read as Excel", () => {
  assert.equal(readFile(workbook([{ name: "A", rows: [HEAD, ...PEOPLE] }]), "csv", limits).format, "xlsx");
});

test("a long list lets other work through, and stops when nobody waits for it", async () => {
  const sheet = { name: "A", hidden: false, marks: {}, merged: {}, hiddenRows: {}, hiddenColumns: [], problem: null, rows: [["FIRST NAME", "LAST NAME", "ADDRESS", "PUROK"], ...Array.from({ length: 4000 }, (_, index) => ["Ana", "Reyes", `${index} A St`, "1"])] };
  const choice = { index: 0, header: 0, columns: { 0: "first_name", 1: "last_name", 2: "address", 3: "purok" } as Record<number, Field> };
  let turns = 0;
  const other = setInterval(() => { turns += 1; }, 1);
  const { rows } = await startReview({ key: "", book: [sheet], choices: [choice], existing: [] }, () => false);
  clearInterval(other);
  assert.equal(rows.length, 4000);
  assert.ok(turns >= 3, `${turns} turns`);
  await assert.rejects(startReview({ key: "", book: [sheet], choices: [choice], existing: [] }, () => true), (error) => error instanceof WorkStopped);
});
