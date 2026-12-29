/**
 * The administrator's masterlist upload over HTTP: who may use it, that a file belongs to one administrator, that it is
 * forgotten, and that nothing is written. No real database: every statement is caught and recorded here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { day, workbook } from "./helpers/fictionalWorkbook.ts";
import { table, wordDocument } from "./helpers/fictionalDocument.ts";
import { ADMIN, call, db, download, form, logged, OTHER_ADMIN, reset, RESIDENT, sessions, signOut, THIRD_ADMIN } from "./helpers/importServer.ts";

const FILE = workbook([
  { name: "Purok 1", rows: [["BARANGAY 34"], ["RESIDENT ID", "FIRST NAME", "LAST NAME", "BIRTHDATE", "ADDRESS", "PUROK"],
    ...Array.from({ length: 30 }, (_, index) => [`000${index + 10}`, index === 0 ? "Niño" : "Ana", index === 0 ? "Secretname" : "Reyes", day("1990-02-01"), "1 A St", "1"])] },
  { name: "Notes", rows: [["Nothing", "here"]], hidden: true },
]);
const open = async (user = ADMIN) => (await call(user, "POST", "", form(FILE))).body.data.import;
const COLUMNS = ["resident_code", "first_name", "last_name", "birthdate", "address", "purok"].map((field, index) => ({ index, field }));
const choice = (columns: unknown = COLUMNS, more: object = {}) => ({ sheets: [{ index: 0, header_row: 2, columns }], ...more });

test("only an administrator may use any of it, and changes need the CSRF token", async () => {
  const routes = [["GET", ""], ["POST", ""], ["GET", "/x/rows?sheet=0"], ["GET", "/x/columns?sheet=0&header_row=1"], ["POST", "/x/review"], ["POST", "/x/review/rows"], ["GET", "/x/review/rows/1"], ["POST", "/x/review/rows/1"], ["POST", "/x/review/bulk"],
    ["POST", "/x/review/final"], ["POST", "/x/import"], ["GET", "/results/IMP-20260101-AAAAAAAA"], ["DELETE", "/x"], ["GET", "/x/status"], ["POST", "/x/review/file"], ["POST", "/history"], ["GET", "/files/masterlist-template.xlsx"], ["GET", "/results/IMP-20260101-AAAAAAAA/file"]];
  for (const [method, path] of routes) {
    assert.equal((await call(null, method, path)).status, 401, `${method} ${path}`);
    assert.equal((await call(RESIDENT, method, path)).status, 403, `${method} ${path}`);
  }
  assert.equal((await call(ADMIN, "POST", "", form(FILE), false)).status, 403);
  assert.equal(sessions.openSessions(), 0);
});

test("upload, worksheet, columns and review work, and write nothing", async () => {
  reset();
  const info = (await call(ADMIN, "GET", "")).body.data;
  assert.equal(info.max_bytes, 1_000_000);
  assert.deepEqual(info.fields.filter((field: any) => field.required).map((field: any) => field.key), ["first_name", "last_name", "address", "purok"]);

  const book = await open();
  assert.deepEqual(book.sheets.map((sheet: any) => [sheet.name, sheet.hidden, sheet.header_row, sheet.header_sure]), [["Purok 1", false, 2, true], ["Notes", true, 1, false]]);
  const rows = (await call(ADMIN, "GET", `/${book.id}/rows?sheet=0&page_size=5`)).body.data;
  assert.deepEqual([rows.total, rows.rows.length, rows.rows[2].row, rows.rows[2].cells[0]], [32, 5, 3, "00010"]);
  const { columns } = (await call(ADMIN, "GET", `/${book.id}/columns?sheet=0&header_row=2`)).body.data;
  assert.deepEqual(columns.map(({ index, suggestion }: any) => ({ index, field: suggestion })), COLUMNS);

  assert.equal((await call(ADMIN, "POST", `/${book.id}/review/rows`, {})).status, 409, "nothing to look over yet");
  const started = (await call(ADMIN, "POST", `/${book.id}/review`, choice())).body.data;
  assert.deepEqual([started.counts.total, started.revision], [30, 0]);
  const page = (body: object) => call(ADMIN, "POST", `/${book.id}/review/rows`, body);
  const first = await page({ page_size: 20 });
  assert.deepEqual([first.status, first.body.data.total, first.body.data.rows.length, first.body.data.counts.ready + first.body.data.counts.open], [200, 30, 20, 30]);
  assert.equal(first.headers.get("cache-control")?.includes("no-store"), true);
  const second = (await page({ page: 2, page_size: 20 })).body.data;
  assert.equal(second.rows.length, 10);
  const found = (await page({ search: "nino" })).body.data;
  assert.deepEqual([found.total, found.rows[0].values.first_name], [1, "Niño"]);

  const other = db.statements.filter((sql) => !/^select/i.test(sql) || /for update/i.test(sql));
  assert.deepEqual([...new Set(other)], ["BEGIN", "SET TRANSACTION READ ONLY", "COMMIT"], "the masterlist is only read, in a transaction that cannot write");
  assert.doesNotMatch(logged.join("\n"), /Secretname|residents\.xlsx|Rizal/);
});

test("wrong column choices are refused in plain words", async () => {
  const { id } = await open();
  const at = (index: number, field: string) => ({ index, field });
  for (const columns of [[], [at(1, "first_name")], [at(1, "first_name"), at(2, "first_name")], [at(1, "first_name"), at(1, "last_name")], [at(1, "full_name"), at(2, "last_name")], [at(1, "password")]]) {
    assert.equal((await call(ADMIN, "POST", `/${id}/review`, choice(columns))).status, 422, JSON.stringify(columns));
  }
  for (const sheets of [[{ index: 7, header_row: 2, columns: COLUMNS }], [{ index: 0, header_row: 900, columns: COLUMNS }], [choice().sheets[0], choice().sheets[0]]]) {
    assert.equal((await call(ADMIN, "POST", `/${id}/review`, { sheets })).status, 422);
  }
});

test("an upload belongs to one administrator, and a new one replaces it", async () => {
  const mine = await open();
  assert.equal((await call(OTHER_ADMIN, "GET", `/${mine.id}/rows?sheet=0`)).status, 404);
  assert.equal((await call(OTHER_ADMIN, "DELETE", `/${mine.id}`)).status, 200);
  assert.equal((await call(ADMIN, "GET", `/${mine.id}/rows?sheet=0`)).status, 200, "another administrator could close it");
  const next = await open();
  assert.equal((await call(ADMIN, "GET", `/${mine.id}/rows?sheet=0`)).status, 404);
  assert.equal((await call(ADMIN, "GET", `/${next.id}/rows?sheet=0`)).status, 200);
});

test("at most a few uploads are open together, and closing one makes room", async () => {
  const mine = await open();
  const theirs = await open(OTHER_ADMIN);
  assert.equal((await call(THIRD_ADMIN, "POST", "", form(FILE))).status, 503);
  assert.equal((await call(OTHER_ADMIN, "DELETE", `/${theirs.id}`)).status, 200);
  assert.equal((await call(OTHER_ADMIN, "GET", `/${theirs.id}/rows?sheet=0`)).status, 404);
  assert.equal((await call(THIRD_ADMIN, "POST", "", form(FILE))).status, 200);
  assert.equal((await call(ADMIN, "GET", `/${mine.id}/rows?sheet=0`)).status, 200);
  sessions.closeSession(THIRD_ADMIN);
});

test("an upload that is left alone, or open too long, is forgotten", () => {
  const start = 1_000_000_000_000, minute = 60_000;
  const book = { format: "csv", sheets: [] } as never;
  const file = { name: "x.csv", size: 1, sha256: "" };
  let { id } = sessions.openSession(ADMIN, file, book, start);
  sessions.getSession(ADMIN, id, start + 29 * minute);
  sessions.getSession(ADMIN, id, start + 58 * minute);
  assert.throws(() => sessions.getSession(ADMIN, id, start + 89 * minute), { status: 404 });
  assert.equal(sessions.openSessions(), 0);
  ({ id } = sessions.openSession(ADMIN, file, book, start));
  for (let at = 0; at <= 240; at += 20) sessions.getSession(ADMIN, id, start + at * minute);
  assert.throws(() => sessions.getSession(ADMIN, id, start + 241 * minute), { status: 404 });
  sessions.openSession(ADMIN, file, book, start);
  sessions.sweepSessions(start + 31 * minute);
  assert.equal(sessions.openSessions(), 0);
});

test("signing out forgets the upload", async () => {
  const { id } = await open();
  await signOut(ADMIN);
  assert.equal((await call(ADMIN, "GET", `/${id}/rows?sheet=0`)).status, 404);
});

test("oversized, unsupported, damaged and missing files are refused and leave nothing open", async () => {
  for (const [data, status, words] of [
    [form(new Uint8Array(1_200_000)), 413, /larger than 1 MB/], [form(new Uint8Array(1_005_000)), 422, /larger than 1 MB/], [form("x", "list.pdf"), 422, /not a PDF/], [form("x", "list.doc"), 422, /Save As/], [form("x", "list.docm"), 422, /macros/], [form("A,B\n1,2\n", "list.txt", "colon"), 422, /separator/], [form("Only a letter.\n", "list.txt"), 422, /No list/], [form("x", "list.xlsm"), 422, /macros/],
    [form("x", "list"), 422, /cannot be used/], [form("PK\x03\x04 broken"), 422, /damaged/], [form(""), 422, /empty/], [new FormData(), 400, /Choose a file/],
  ] as [FormData, number, RegExp][]) {
    const { status: got, body } = await call(ADMIN, "POST", "", data);
    assert.equal(got, status, body.message);
    assert.match(body.message, words);
  }
  assert.equal(sessions.openSessions(), 0);
});

const HEAD = ["RESIDENT ID", "FIRST NAME", "LAST NAME", "BIRTHDATE", "ADDRESS", "PUROK"];
test("a Word list whose table goes on without column names is reviewed like any other list", async () => {
  const file = wordDocument(table([HEAD, ["01", "Niña", "Peña", "1990-02-01", "1 A St", "1"]]) + table([["02", "Ben", "Cruz", "1990-02-01", "1 A St", "1"]]));
  const { file: about, id, sheets } = (await call(ADMIN, "POST", "", form(file, "list.docx"))).body.data.import;
  assert.deepEqual([about.format, about.unit, sheets.map((sheet: any) => [sheet.name, sheet.header_sure, sheet.continues])], ["docx", "table", [["Table 1", true, null], ["Table 2", false, 0]]]);
  const { columns } = (await call(ADMIN, "GET", `/${id}/columns?sheet=1&header_row=0&like=0&like_row=1`)).body.data;
  assert.deepEqual(columns.map(({ index, suggestion }: any) => ({ index, field: suggestion })), COLUMNS);
  const started = (await call(ADMIN, "POST", `/${id}/review`, { sheets: [{ index: 0, header_row: 1, columns: COLUMNS }, { index: 1, header_row: 0, columns: COLUMNS }] })).body.data;
  assert.deepEqual([started.counts.total, started.counts.ready], [2, 2]);
});

test("the separator of a text file can be chosen, and the file is asked about again", async () => {
  const text = "FIRST NAME;LAST NAME,X\nAna;Reyes,Y\n";
  const book = (await call(ADMIN, "POST", "", form(text, "list.txt", "semicolon"))).body.data.import;
  assert.deepEqual([book.separator.used, book.file.unit], ["semicolon", "list"]);
});

test("reports and the corrected list are files for the administrator who uploaded the list", async () => {
  const { id } = await open();
  const get = (user: number, body: object) => download(user, "POST", `/${id}/review/file`, body);
  assert.equal((await get(ADMIN, { kind: "report" })).status, 409, "before the review");
  await call(ADMIN, "POST", `/${id}/review`, choice());
  assert.equal((await get(OTHER_ADMIN, { kind: "corrected" })).status, 404);
  assert.equal((await get(ADMIN, { kind: "everything" })).status, 422);
  const report = await get(ADMIN, { kind: "report" });
  assert.deepEqual([report.status, report.headers.get("content-disposition"), report.headers.get("x-content-type-options")], [200, 'attachment; filename="review-report.xlsx"', "nosniff"]);
  assert.match(report.headers.get("cache-control")!, /no-store/);
  assert.doesNotMatch(JSON.stringify(XLSX.read(report.bytes).Sheets), /Secretname/);
  assert.match(JSON.stringify(XLSX.read((await get(ADMIN, { kind: "corrected" })).bytes).Sheets), /Secretname/);
  assert.doesNotMatch(logged.join("\n"), /Secretname|residents\.xlsx/);
});

test("templates can be downloaded, two at the same time as well", async () => {
  const files = await Promise.all(["template.xlsx", "sample.xlsx", "practice.xlsx", "template.csv"].map((name) => download(ADMIN, "GET", `/files/masterlist-${name}`)));
  assert.deepEqual(files.map(({ status }) => status), [200, 200, 200, 200]);
  assert.deepEqual([...files[3].bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  for (const name of ["constructor", "..%2f..%2f.env", "masterlist-other.xlsx"]) assert.equal((await download(ADMIN, "GET", `/files/${name}`)).status, 404);
});

test("asking for the state of a file tells how long it can stay, and that it is gone", async () => {
  const { id, ends_at } = await open();
  const state = (await call(ADMIN, "GET", `/${id}/status`)).body.data;
  assert.deepEqual([state.ends_at, state.idle_minutes], [ends_at, 30]);
  sessions.closeSession(ADMIN);
  assert.equal((await call(ADMIN, "GET", `/${id}/status`)).status, 404);
});
