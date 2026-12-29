/** Word documents, text files, hidden columns, templates and reports for the masterlist import. Fictional people only. */
import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { p, table, wordDocument, xmlOf } from "./helpers/fictionalDocument.ts";
import { workbook } from "./helpers/fictionalWorkbook.ts";
import { zipSync } from "./helpers/zip.ts";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/not_a_database";
const { readFile } = await import("../src/services/importFile/readFile.ts");
const { describeColumns, findHeaderRow } = await import("../src/services/importFile/columns.ts");
const reviewing = await import("../src/services/importFile/review.ts");
const { correctedList, resultReport, reviewReport } = await import("../src/services/importFile/reports.ts");
const { writeSpreadsheet } = await import("../src/services/importFile/spreadsheet.ts");
const { CSV_TEMPLATE, TEMPLATES } = await import("../src/services/importFile/templates.ts");
const { describeEntry, historyName } = await import("../src/services/importFile/finish.ts");
type Field = import("../src/services/importFile/columns.ts").Field;
type Book = ReturnType<typeof readFile>;

const limits = { rows: 2_000, columns: 100, cells: 50_000, sheets: 30, tables: 10, unpackedBytes: 20_000_000 };
const HEAD = ["RESIDENT ID", "FIRST NAME", "LAST NAME", "BIRTHDATE", "ADDRESS", "PUROK"];
const ANA = ["00042", "Niña", "Dela Peña", "1990-02-01", "1 A St", "1"];
const BEN = ["00043", "Ben-José", "O'Campo", "1991-03-02", "2 A St", "1"];
const word = (body: string, more?: Record<string, string>) => readFile(wordDocument(body, more), "docx", limits);
const txt = (text: string, separator?: "comma" | "semicolon" | "tab" | "bar") => readFile(Buffer.from(text), "txt", limits, separator);
const all = <T>(work: Generator<undefined, T>): T => { for (;;) { const { done, value } = work.next(); if (done) return value as T; } };
async function review(book: Book, only = book.sheets.map((_, index) => index)) {
  const choices = only.map((index) => {
    const header = findHeaderRow(book.sheets[index])!.row;
    return { index, header, columns: Object.fromEntries(describeColumns(book.sheets[index], header).flatMap(({ index: column, suggestion }) => (suggestion ? [[column, suggestion]] : []))) as Record<number, Field> };
  });
  return reviewing.startReview({ key: "", book: book.sheets, choices, existing: [] }, () => false);
}
const seen = (made: Awaited<ReturnType<typeof review>>) => made.rows.map((row) => reviewing.describeRow(made, row));

test("Word: tables are listed with the text above them, and names and zeros stay exactly as written", async () => {
  const book = word(p("Purok 1 & 2") + table([HEAD, ANA, BEN]) + p("Officials") + table([["Name", "Position"], ["C. Clerk", "Secretary"]]));
  assert.deepEqual([book.format, book.unit, book.sheets.map(({ name, title }) => [name, title])], ["docx", "table", [["Table 1", "Purok 1 & 2"], ["Table 2", "Officials"]]]);
  assert.deepEqual(book.sheets[0].rows, [HEAD, ANA, BEN]);
  assert.deepEqual(seen(await review(book, [0])).map(({ status }) => status), ["ready", "ready"]);
});

test("Word: merged cells, several lines in a cell and a table in a cell are pointed out, never guessed", async () => {
  const book = word(table([HEAD,
    ["1", "Ana", "Reyes", "1990-02-01", { text: "1 A St", props: '<w:vMerge w:val="restart"/>' }, "1"],
    ["2", "Ben", "Reyes", "1991-02-01", { props: "<w:vMerge/>" }, "1"],
    ["3", { inside: p("Carlo") + p("Dario") }, "Cruz", "1992-02-01", "3 A St", "1"],
    ["4", "Ely", "Lim", "1993-02-01", { inside: p("4 A St") + table([["inner", "table"]]) + p("") }, "1"],
    [{ text: "PUROK 2", props: '<w:gridSpan w:val="6"/>' }], HEAD, BEN]));
  const rows = seen(await review(book, [0]));
  const say = (index: number) => rows[index].issues.map(({ text }) => text).join(" ");
  assert.equal(rows[1].values.address, undefined);
  assert.match(say(1), /merged cell/);
  assert.match(say(2), /several lines/);
  assert.equal(rows[2].values.first_name, "Carlo Dario");
  assert.match(say(3), /another table/);
  assert.deepEqual(rows.map(({ status }) => status), ["ready", "open", "open", "open", "left_out", "left_out", "ready"]);
  assert.equal(book.sheets.length, 2, "the inner table is listed by itself");
});

test("Word: deleted text is not read, and nothing outside the text is opened", () => {
  const cell = { inside: '<w:p><w:del><w:r><w:delText>Old</w:delText></w:r></w:del><w:r><w:t>New</w:t></w:r><w:r><w:object><o:OLEObject r:id="rId9"/></w:object></w:r></w:p>' };
  assert.equal(word(table([["FIRST NAME", "LAST NAME"], [cell, "Reyes"]]), { "word/embeddings/oleObject1.bin": "x" }).sheets[0].rows[1][0], "New");
});

test("Word: macros, no table, damage, too many tables and an unpacking bomb are refused in plain words", () => {
  const refuse = (file: Buffer, words: RegExp) => assert.throws(() => readFile(file, "docx", limits), (error: Error) => { assert.equal(error.constructor.name, "ImportRefused", error.stack); assert.match(error.message, words); return true; });
  refuse(wordDocument(table([HEAD, ANA]), { "word/vbaProject.bin": "x" }), /macro/i);
  refuse(wordDocument(p("Ana Reyes, 1 A St")), /table/i);
  refuse(zipSync({ "[Content_Types].xml": "<Types/>", "word/document.xml": xmlOf(table([HEAD, ANA])).slice(0, -60) }), /damaged/i);
  refuse(zipSync({ "[Content_Types].xml": "<Types/>", "word/document.xml": `<!DOCTYPE x [<!ENTITY a "b">]>${xmlOf(table([HEAD]))}` }), /./);
  refuse(wordDocument(table([["a", "b"]]).repeat(11)), /table/i);
  refuse(zipSync({ "[Content_Types].xml": "<Types/>", "word/document.xml": " ".repeat(25_000_000) }), /./);
  refuse(wordDocument(table([HEAD, ANA])).subarray(0, 300), /damaged/i);
});

test("text files: the separator is found or chosen, and codes and dates stay text", async () => {
  for (const [separator, sign] of [["comma", ","], ["semicolon", ";"], ["tab", "\t"], ["bar", "|"]] as const) {
    const book = txt([HEAD, ANA, BEN].map((row) => row.join(sign)).join("\r\n"));
    assert.deepEqual([book.separator, book.sheets[0].rows[1]], [{ used: separator, sure: true }, ANA], separator);
    assert.deepEqual(seen(await review(book)).map(({ status }) => status), ["ready", "ready"]);
  }
  const chosen = txt("FIRST NAME;LAST NAME,X\nAna;Reyes,Y\n", "comma");
  assert.deepEqual([chosen.separator?.used, chosen.sheets[0].rows[1]], ["comma", ["Ana;Reyes", "Y"]]);
});

test("text files: a line with other parts than the column names must be checked; running text is refused", async () => {
  const rows = seen(await review(txt(["FIRST NAME|LAST NAME|ADDRESS|PUROK", "Ana|Reyes|1 A St|1", "Ben|Reyes|2|A St|1", "Carlo|Reyes|1"].join("\n"))));
  assert.deepEqual(rows.map(({ status }) => status), ["ready", "open", "open"]);
  assert.match(rows[1].issues.map(({ text }) => text).join(" "), /5 parts/);
  for (const text of ["Dear all, this is only a letter.\nIt has no list at all.\nThank you\n", "Ana Reyes\nBen Cruz\n", ""]) assert.throws(() => txt(text), (error: Error) => error.constructor.name === "ImportRefused", text);
  assert.throws(() => readFile(Buffer.from([0x4e, 0x69, 0xf1, 0x6f, 0x7c, 0x31, 0x0a]), "txt", limits), /UTF-8/);
});

test("a table without column names can use those of the table it continues", () => {
  const book = word(table([HEAD, ANA]) + p("") + table([BEN]));
  assert.equal(findHeaderRow(book.sheets[1])?.sure, false);
  const names = { sheet: book.sheets[0], header: 0 };
  assert.deepEqual(describeColumns(book.sheets[1], -1, names).map(({ suggestion, samples }) => [suggestion, samples[0]]), [["resident_code", "00043"], ["first_name", "Ben-José"], ["last_name", "O'Campo"], ["birthdate", "1991-03-02"], ["address", "2 A St"], ["purok", "1"]]);
  assert.ok(describeColumns(book.sheets[1], -1).every(({ suggestion, title }) => suggestion === null && title === ""));
});

test("a table without column names keeps its first row as a resident", async () => {
  const book = word(table([ANA, BEN]));
  const made = await reviewing.startReview({ key: "", book: book.sheets, existing: [], choices: [{ index: 0, header: -1, columns: { 0: "resident_code", 1: "first_name", 2: "last_name", 3: "birthdate", 4: "address", 5: "purok" } }] }, () => false);
  assert.deepEqual(seen(made).map(({ row, status }) => [row, status]), [[1, "ready"], [2, "ready"]]);
});

test("hidden columns are named", () => {
  const book = XLSX.read(workbook([{ name: "A", rows: [HEAD, ANA] }]));
  book.Sheets.A["!cols"] = [{}, {}, {}, { hidden: true }];
  for (const type of ["xlsx", "biff8"] as const) assert.deepEqual(readFile(XLSX.write(book, { type: "buffer", bookType: type }), type === "xlsx" ? "xlsx" : "xls", limits).sheets[0].hiddenColumns, [3], type);
});

// -- Templates --------------------------------------------------------------------------------

test("templates: every column is recognised with certainty, the blank ones hold nobody, and the sample is ready", async () => {
  for (const [name, sheets] of Object.entries(TEMPLATES)) {
    const book = readFile(Buffer.from(writeSpreadsheet(sheets)), "xlsx", limits);
    assert.equal(findHeaderRow(book.sheets.at(-1)!)?.sure ?? false, false, `${name}: the explanation looks like a list`);
    for (const { sure, suggestion } of describeColumns(book.sheets[0], 0)) assert.ok(sure && suggestion, name);
  }
  const blank = readFile(Buffer.from(writeSpreadsheet(TEMPLATES["masterlist-template.xlsx"])), "xlsx", limits);
  assert.equal(blank.sheets[0].rows.slice(1).flat().filter((cell) => cell.trim()).length, 0);
  const csv = readFile(Buffer.from(CSV_TEMPLATE), "csv", limits);
  assert.ok(describeColumns(csv.sheets[0], 0).every(({ sure, suggestion, title }) => sure && suggestion === title));

  const sample = seen(await review(readFile(Buffer.from(writeSpreadsheet(TEMPLATES["masterlist-sample.xlsx"])), "xlsx", limits), [0, 1]));
  assert.deepEqual(sample.filter(({ status }) => status !== "ready").map(({ values, issues }) => [values.first_name, issues]), []);
  assert.deepEqual([sample.length, sample[0].values.first_name, sample[0].values.resident_code], [10, "MARIA NIÑA", "00001"]);
});

test("templates: the practice file shows each kind of problem", async () => {
  const made = await review(readFile(Buffer.from(writeSpreadsheet(TEMPLATES["masterlist-practice.xlsx"])), "xlsx", limits), [0]);
  const counts = reviewing.countRows(made);
  assert.deepEqual([counts.total, counts.ready], [12, 2], seen(made).map(({ row, status, issues }) => `${row} ${status} ${issues.map(({ text }) => text).join(" ")}`).join("\n"));
  for (const tag of ["duplicate", "match", "code", "invalid", "missing"] as const) assert.ok(counts[tag] > 0, tag);
});

test("templates: a code typed into the blank template keeps its zeros, because the cells are text", () => {
  const book = XLSX.read(writeSpreadsheet(TEMPLATES["masterlist-template.xlsx"]), { cellNF: true, sheetStubs: true });
  const column = XLSX.utils.encode_col(TEMPLATES["masterlist-template.xlsx"][0].rows[0].findIndex((title) => title.startsWith("Resident code")));
  assert.equal(book.Sheets.Residents[`${column}2`].z, "@");
});

// -- Reports ------------------------------------------------------------------------------------

const PROBLEMS = [HEAD, ["=1+1", "Ana", "Reyes", "1990-02-01", "+SUM(A1)", "1"], ["00042", "Niña Secretname", "", "1990-02-01", "@x", "1"], ["00043", "Ben", "Cruz", "03/04/1990", "-2", "1"], ["00044", "Ben", "Cruz", "1980-01-01", "2 A St", "1"], ["00045", "Out", "Side", "1981-01-01", "3 A St", "1"]];

test("reports: names are only included on request, and every finding names its worksheet and row", async () => {
  const made = await review(readFile(workbook([{ name: "Purok 1", rows: PROBLEMS }]), "xlsx", limits));
  reviewing.changeRow(made, 5, "exclude");
  await reviewing.compare(made, () => false);
  const plain = JSON.stringify(all(reviewReport(made, { file: "list.xlsx", details: false })));
  assert.doesNotMatch(plain, /Secretname|Reyes|Cruz|00042|1990-02-01|03\/04\/1990/);
  const sheets = all(reviewReport(made, { file: "list.xlsx", details: true }));
  assert.deepEqual(sheets.map(({ name }) => name), ["Summary", "All findings", "Duplicates and conflicts", "Invalid and incomplete", "Set aside"]);
  assert.match(JSON.stringify(sheets[3].rows), /Purok 1","3".*Secretname/);
  assert.match(JSON.stringify(sheets[4].rows), /"6","Excluded"/);
});

test("reports: a name that is quoted in a finding is not in the plain report", async () => {
  const made = await review(readFile(Buffer.from("FULL NAME,ADDRESS,PUROK\nMaria Teresa Secretname Reyes,1 A St,1\n"), "csv", limits));
  assert.equal(made.rows[0].status, "open");
  assert.doesNotMatch(JSON.stringify(all(reviewReport(made, { file: "x", details: false }))), /Secretname|Teresa|Reyes/);
});

test("the corrected list can be chosen again: corrections, zeros and open questions are all still there", async () => {
  const made = await review(readFile(workbook([{ name: "Purok 1", rows: PROBLEMS, hiddenRows: [2] }]), "xlsx", limits));
  reviewing.changeRow(made, 2, "edit", { last_name: "Dela Peña" });
  reviewing.changeRow(made, 5, "exclude");
  await reviewing.compare(made, () => false);
  const file = Buffer.from(writeSpreadsheet(all(correctedList(made))));
  const cells = XLSX.read(file, { cellFormula: true }).Sheets.Residents;
  assert.ok(Object.entries(cells).every(([key, cell]) => key.startsWith("!") || ((cell as XLSX.CellObject).t === "s" && !(cell as XLSX.CellObject).f)), "every cell is text, and none a formula");
  const again = seen(await review(readFile(file, "xlsx", limits)));
  assert.deepEqual(again.map(({ values }) => values.last_name), ["Reyes", "Dela Peña", "Cruz", "Cruz", "Side"]);
  assert.equal(again[1].values.resident_code, "00042");
  assert.equal(again[0].values.address, "+SUM(A1)");
  const say = (index: number) => again[index].issues.map(({ text }) => text).join(" ");
  assert.match(say(0), /hidden in the file/);
  assert.match(say(4), /was excluded/);
  assert.ok(again.every(({ status }, index) => status === (index === 1 || index === 3 ? "ready" : "open")), JSON.stringify(again.map(({ status }) => status)));
});

test("history: what was not recorded is not made up, and a file name loses addresses and long numbers", () => {
  const old = describeEntry({ id: "1", actor_name: null, created_at: new Date("2026-01-01T17:00:00Z"), metadata: { created: 5, rows: 6 } });
  assert.deepEqual([old.imported, old.excluded, old.file_name, old.reference, old.source, old.administrator], [5, null, null, null, "command line", null]);
  const cells = Object.fromEntries(resultReport(old)[0].rows);
  assert.deepEqual([cells["Residents imported"], cells["Rows excluded"], cells["File"], cells["Date and time (Philippine time)"]], ["5", "Not recorded", "Not recorded", "January 2, 2026 at 1:00 AM"]);
  assert.equal(historyName("Purok 1 – Niña\u202e.xlsx"), "Purok 1 – Niña.xlsx");
  assert.equal(historyName("from ana@example.invalid 0917 000 0001.xlsx"), "from … ….xlsx");
  for (const name of ["Purok 3 2026-12-01.xlsx", "corrected-list-2026-12-01.xlsx"]) assert.equal(historyName(name), name);
});
