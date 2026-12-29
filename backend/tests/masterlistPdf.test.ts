/** Reading a resident list from a PDF. Fictional files, made here with pdf-lib. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPdf } from "../src/services/importFile/pdf.ts";
import type { ImportSheet } from "../src/services/importFile/readFile.ts";
import { drawTable, HEADS, locked, pdfOf, residents, scanned, sideways, WIDTHS, withExtras, type Pen } from "./helpers/fictionalPdf.ts";

const limits = { rows: 20_000, columns: 100, cells: 500_000, sheets: 30, tables: 100, pages: 200, unpackedBytes: 80_000_000 };
const read = async (...pages: ((pen: Pen) => void | Promise<void>)[]) => readPdf(await pdfOf(...pages), limits);
const table = (rows: string[][], style?: Parameters<typeof drawTable>[2]) => (pen: Pen) => { drawTable(pen, rows, style); };
const marksOf = (sheet: ImportSheet) => ({ marks: sheet.marks, doubts: sheet.doubts });
const NONE = { marks: {}, doubts: {} };
const refuses = (file: Buffer, words: RegExp) => assert.rejects(readPdf(file, limits), (error: Error) => { assert.equal(error.constructor.name, "ImportRefused", error.stack); assert.match(error.message, words); return true; });

for (const ruled of [true, false]) {
  test(`one page, ${ruled ? "with" : "without"} lines: every value exactly as written`, async () => {
    const rows = [HEADS, ...residents(12)];
    const { sheets, format, unit } = await read(table(rows, { ruled }));
    assert.deepEqual([format, unit, sheets.length], ["pdf", "table", 1]);
    assert.deepEqual(sheets[0].rows, rows);
    assert.deepEqual(marksOf(sheets[0]), NONE);
    assert.deepEqual(sheets[0].places?.[3], [1, 4]);
  });

  test(`three pages, ${ruled ? "with" : "without"} lines: one table, with the page of every row`, async () => {
    const all = residents(60);
    const { sheets } = await read(...[0, 20, 40].map((from) => table([HEADS, ...all.slice(from, from + 20)], { ruled })));
    assert.equal(sheets.length, 1);
    assert.deepEqual(sheets[0].rows, [HEADS, ...all.slice(0, 20), HEADS, ...all.slice(20, 40), HEADS, ...all.slice(40)]);
    assert.deepEqual([sheets[0].pages, sheets[0].places?.[22], marksOf(sheets[0])], [[1, 3], [2, 2], NONE]);
  });
}

test("names, codes and letters stay as they are", async () => {
  const rows = [HEADS, ["00007", "DELA CRUZ", "ñino josé", "1990-02-01", "Blk 3 Lot 07"], ["00070", "De los Santos-Peña", "Ma. Ángela", "02/01/1990", "0012 Rizal"], ["07", "O'Brien", "D’Angelo", "Feb. 1, 1990", "Purok 1-A"]];
  assert.deepEqual((await read(table(rows))).sheets[0].rows, rows);
});

test("a table goes on without repeated names, but another title or other names start a new one", async () => {
  const titled = (title: string, rows: string[][]) => (pen: Pen) => { pen.text(40, 50, title); drawTable(pen, rows); };
  const on = await read(titled("PUROK 1", [HEADS, ...residents(5)]), table(residents(5, 6)));
  assert.deepEqual(on.sheets.map(({ rows, title }) => [rows.length, title]), [[11, "PUROK 1"]]);
  const apart = await read(titled("PUROK 1", [HEADS, ...residents(5)]), titled("PUROK 2", [HEADS, ...residents(5, 6)]));
  assert.deepEqual(apart.sheets.map(({ rows, title, pages }) => [rows.length, title, pages]), [[6, "PUROK 1", [1, 1]], [6, "PUROK 2", [2, 2]]]);
  const other = await read(table([HEADS, ...residents(5)]), table([["Purok", "Name", "Status", "Birthdate", "Address"], ...residents(5, 6)]));
  assert.equal(other.sheets.length, 2);
});

for (const ruled of [true, false]) test(`two different tables on one page, ${ruled ? "with" : "without"} lines`, async () => {
  const second = [["Household", "Head of Family", "Contact Number"], ["001", "Ana Lim", "09170000001"], ["002", "Leo Tan", "09170000002"], ["003", "Joy Uy", "09170000003"]];
  const { sheets } = await read((pen) => {
    const end = drawTable(pen, [HEADS, ...residents(5)], { ruled });
    pen.text(40, end + 40, "Households");
    drawTable(pen, second, { ruled, y: end + 50, widths: [150, 180, 120] });
  });
  assert.deepEqual(sheets.map(({ rows, title }) => [rows, title]), [[[HEADS, ...residents(5)], ""], [second, "Households"]]);
});

test("a long address is one text again, and other line breaks need a look", async () => {
  const rows = [HEADS, ["00001", "Santos", "Ana", "01/02/1990", "Block 12 Lot 7 Sampaguita Street\ncorner Ilang Avenue"], ["00002", "Cruz\nReyes", "Leo", "01/02/1991", "5 Rizal St."], ["00003", "Uy-\nLim", "Joy", "01/02/1992", "6 Rizal St."]];
  const { sheets: [sheet] } = await read(table(rows));
  assert.equal(sheet.rows[1][4], "Block 12 Lot 7 Sampaguita Street corner Ilang Avenue");
  assert.deepEqual([sheet.rows[2][1], sheet.rows[3][1]], ["Cruz Reyes", "Uy-Lim"]);
  assert.deepEqual(sheet.marks, { "2:1": "lines", "3:1": "lines" });
});

test("without lines, the rest of a text joins the nearest row and is marked", async () => {
  const { sheets: [sheet] } = await read(table([HEADS, ["00001", "Santos", "Ana", "01/02/1990", "12 Sampaguita Street\ncorner Ilang"], ...residents(4, 2)], { ruled: false, height: 24 }));
  assert.equal(sheet.rows[1][4], "12 Sampaguita Street corner Ilang");
  assert.deepEqual(marksOf(sheet), { marks: { "1:4": "lines" }, doubts: {} });
});

test("a text halfway between two rows is joined to neither, and both need a look", async () => {
  const { sheets: [sheet] } = await read((pen) => {
    drawTable(pen, [HEADS, ...residents(2)], { ruled: false, height: 20 });
    pen.text(40 + 80 + 100 + 110 + 80 + 4, 60 + 12 + 60, "corner Ilang");
    drawTable(pen, residents(4, 3), { ruled: false, height: 20, y: 60 + 80 });
  });
  assert.equal(sheet.rows.length, 8);
  assert.deepEqual(sheet.rows.map((row) => row[4]).slice(1, 5), ["1 Sampaguita St.", "2 Sampaguita St.", "corner Ilang", "3 Sampaguita St."]);
  assert.deepEqual(Object.keys(sheet.doubts!), ["2", "3", "4"]);
  assert.match(sheet.doubts![2], /“corner Ilang” is near this row/);
});

test("a text that runs over the side of its cell stays whole and is marked", async () => {
  const long = "99 Very Long Address Of Sampaguita";
  const widths = [80, 100, 110, 120, 60];
  const { sheets: [sheet] } = await read(table([["Resident Code", "Last Name", "First Name", "Address", "Purok"], ["00001", "Santos", "Ana", long, "Purok 1"], ["00002", "Cruz", "Leo", "5 Rizal", "Purok 2"]], { widths }));
  assert.equal(sheet.rows[1][3], long);
  assert.deepEqual([sheet.marks["1:3"], sheet.marks["1:4"], sheet.marks["2:3"]], ["crosses", "crosses", undefined]);
});

test("columns with lines but rows without: every resident is a row, and two in one box are marked", async () => {
  const people = residents(8);
  const boxed = (count: number) => (pen: Pen) => {
    drawTable(pen, [HEADS]);
    drawTable(pen, people.slice(0, count), { ruled: false, y: 78, height: 14 });
    const bottom = 78 + 14 * count + 4;
    let x = 40;
    for (const width of [0, ...WIDTHS]) { x += width; pen.line(x, 78, x, bottom); }
    pen.line(40, bottom, x, bottom);
  };
  assert.deepEqual((await read(boxed(8))).sheets[0].rows, [HEADS, ...people]);
  const { sheets: [two] } = await read(boxed(2));
  assert.equal(two.rows.length, 2);
  assert.match(two.doubts![1], /more than one resident/);
});

test("a row that seems to be cut by the end of a page is marked on both sides", async () => {
  const { sheets: [sheet] } = await read(table([HEADS, ...residents(5)]), table([["", "", "", "", "corner Ilang"], ...residents(4, 6)]));
  assert.equal(sheet.rows.length, 11);
  assert.match(sheet.doubts![5], /first row on page 2 is incomplete/);
  assert.match(sheet.doubts![6], /starts page 2/);
});

test("a merged heading is one cell, and its text is not copied", async () => {
  const { sheets: [sheet] } = await read((pen) => {
    drawTable(pen, [HEADS, ...residents(2)]);
    drawTable(pen, [["PUROK 2"]], { y: 114, widths: [520] });
    drawTable(pen, residents(2, 3), { y: 132 });
  });
  assert.deepEqual(sheet.rows[3], ["PUROK 2"]);
  assert.deepEqual([sheet.merged["3:1"], sheet.merged["3:4"], sheet.rows.length], [[3, 0], [3, 0], 6]);
});

test("columns that Excel printed on pages of their own are not joined", async () => {
  const people = residents(6);
  const { sheets } = await read(table([HEADS.slice(0, 3), ...people.map((row) => row.slice(0, 3))], { widths: WIDTHS.slice(0, 3) }), table([HEADS.slice(3), ...people.map((row) => row.slice(3))], { widths: WIDTHS.slice(3) }));
  assert.equal(sheets[0].problem, null);
  assert.match(sheets[0].notes!.join(), /Table 2 looks like more columns/);
  assert.match(sheets[1].problem!, /cannot be joined reliably/);
});

test("text outside the tables and pages without text are reported", async () => {
  const { notes } = await read((pen) => { const end = drawTable(pen, [HEADS, ...residents(5)]); pen.text(40, end + 60, "Also: Pedro Invented, 01/01/1980"); }, scanned());
  assert.match(notes!.join(" "), /Page 2 has no text that can be read/);
  assert.match(notes!.join(" "), /One line of text is not in any table.*Pedro Invented.*page 1/);
});

test("files that cannot be read reliably are refused, with what to do instead", async () => {
  const people = [HEADS, ...residents(10)];
  await refuses(await pdfOf(scanned()), /scan or a picture.*Excel/);
  await refuses(await pdfOf(scanned(people)), /scanner recognised.*Excel/);
  await refuses(await pdfOf(sideways(people)), /sideways.*Excel/);
  await refuses(await pdfOf((pen) => people.forEach((row, r) => pen.text(40, 60 + r * 14, `${row[1]}, ${row[2]} was born on ${row[3]} and lives at ${row[4]}`))), /No table was recognised.*Excel/);
  await refuses(await pdfOf((pen) => HEADS.forEach((head, r) => pen.text(40, 60 + r * 20, `${head}: ${people[1][r]}`))), /No table was recognised/);
  await refuses(await locked(), /password/);
  await refuses(Buffer.from("%PDF-1.7\nthis is not a PDF at all"), /damaged/);
  const whole = await pdfOf(table(people));
  await refuses(whole.subarray(0, Math.floor(whole.length / 3)), /damaged|no text|could not be read/i);
});

test("limits on pages, rows, cells and tables", async () => {
  const file = await pdfOf(table([HEADS, ...residents(10)]), table([["Name", "Sex", "Purok"], ["Ana Lim", "F", "1"], ["Leo Tan", "M", "2"]], { widths: [100, 50, 50] }));
  await assert.rejects(readPdf(file, { ...limits, pages: 1 }), /has 2 pages. At most 1/);
  await assert.rejects(readPdf(file, { ...limits, cells: 20 }), /more than 20 filled cells/);
  await assert.rejects(readPdf(file, { ...limits, tables: 1 }), /more than 1 tables/);
  const { sheets } = await readPdf(file, { ...limits, rows: 5, columns: 4 });
  assert.match(sheets[0].problem!, /more than 5 rows/);
  assert.equal(sheets[1].problem, null);
});

test("scripts, links and attached files are left alone", async () => {
  const rows = [HEADS, ...residents(3)];
  assert.deepEqual((await readPdf(await withExtras(rows), limits)).sheets[0].rows, rows);
});
