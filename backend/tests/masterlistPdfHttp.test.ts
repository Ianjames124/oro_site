/** A PDF in the administrator's masterlist import, from the upload to the saved list, and what stops a harmful one. Fictional people and a stand-in database. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import { drawTable, HEADS, locked, pdfOf, residents, scanned, swelling, type Pen } from "./helpers/fictionalPdf.ts";
import { ADMIN, call, db, download, form, logged, onRecord, reset, RESIDENT, sessions } from "./helpers/importServer.ts";
import { toRequest, whenLeft, writeResponse } from "../src/http/nodeAdapter.ts";
import { readInWorker } from "../src/services/importFile/readInWorker.ts";

const FIELDS = ["resident_code", "last_name", "first_name", "birthdate", "address", "purok"];
const HEAD = [...HEADS, "Purok"];
const WIDTHS = [75, 95, 95, 75, 130, 50];
const person = (code: string, last: string, first: string, birthdate: string, address = "1 A St", purok = "1") => [code, last, first, birthdate, address, purok];
const page = (rows: string[][]) => (pen: Pen) => { drawTable(pen, [HEAD, ...rows], { widths: WIDTHS }); };
const upload = async (file: Buffer, user = ADMIN) => call(user, "POST", "", form(file, "list.pdf"));
const choice = (more: object = {}) => ({ sheets: [{ index: 0, header_row: 1, columns: FIELDS.map((field, index) => ({ index, field })), ...more }] });
const writes = () => db.statements.filter((sql) => /^(insert|update|delete|lock)/i.test(sql));
const limits = { rows: 20_000, columns: 100, cells: 500_000, sheets: 30, tables: 100, pages: 200, unpackedBytes: 80_000_000, memoryMb: 192, seconds: 60 };

test("a PDF goes through the same review, and is only saved after the confirmation", async () => {
  reset([onRecord({ first_name: "Cara", last_name: "Reyes", birthdate: "1992-01-02", resident_code: "00003" })]);
  const { status, body } = await upload(await pdfOf(
    page([person("00001", "SECRETNAME", "Ñino José", "1990-01-02"), person("00002", "O'Brien-Lim", "Ma. Clara", "1991-01-02"), person("00003", "Reyes", "Cara", "1992-01-02")]),
    page([person("00004", "Dela Cruz", "Ana", "02/03/1993"), person("00001", "SECRETNAME", "Ñino José", "1990-01-02"), person("00005", "Uy\nTan", "Leo", "1994-01-02")]),
  ));
  assert.equal(status, 200, body.message);
  const opened = body.data.import;
  assert.deepEqual([opened.file.format, opened.file.unit, opened.sheets.length, opened.sheets[0].pages, opened.sheets[0].header_place, opened.sheets[0].header_sure], ["pdf", "table", 1, [1, 2], "page 1, row 1", true]);
  const at = `/${opened.id}`;
  assert.deepEqual((await call(ADMIN, "GET", `${at}/rows?sheet=0`)).body.data.rows.map((row: any) => row.place).slice(3, 5), ["page 1, row 4", "page 2, row 1"]);
  const { body: { data: review } } = await call(ADMIN, "POST", `${at}/review`, choice());
  assert.deepEqual([review.counts.total, review.counts.ready, review.counts.existing, review.counts.duplicate, review.counts.check, review.counts.left_out], [6, 0, 0, 1, 1, 1]);
  assert.deepEqual([review.counts.open, review.counts.compare], [6, 5], "every row waits for a person; the repeated one waits to be skipped");
  const rows = (await call(ADMIN, "POST", `${at}/review/rows`, {})).body.data.rows;
  assert.deepEqual(rows.map(({ place, status: result }: any) => [place, result]), [["page 1, row 2", "open"], ["page 1, row 3", "open"], ["page 1, row 4", "open"], ["page 2, row 2", "open"], ["page 2, row 3", "open"], ["page 2, row 4", "open"]]);
  assert.equal(rows[0].values.first_name, "Ñino José");
  assert.match(rows[5].issues[0].text, /Last name was written on several lines/);

  const blocked = (await call(ADMIN, "POST", `${at}/review/final`, {})).body.data.summary;
  assert.deepEqual([blocked.code, blocked.counts.open], [null, 6]);
  for (const change of [{ action: "skip_duplicates" }, { action: "confirm", target: { rows: rows.map((row: any) => row.n) } }]) {
    const counted = await call(ADMIN, "POST", `${at}/review/bulk`, { dry_run: true, revision: review.revision, change });
    assert.equal(counted.body.data.effect.affected, 0, "nothing in a PDF is settled for many rows at once");
  }
  const act = async (index: number, action: string, values?: object) => (await call(ADMIN, "POST", `${at}/review/rows/${rows[index].n}`, { action, ...(values ? { values } : {}) })).body.data;
  assert.equal((await act(3, "edit", { birthdate: "1993-02-03" })).row.status, "open", "a corrected row is still compared");
  assert.equal((await act(4, "skip")).row.status, "skipped");
  for (const [index, result] of [[0, "ready"], [1, "ready"], [2, "existing"], [3, "ready"], [5, "ready"]] as [number, string][]) assert.equal((await act(index, "confirm")).row.status, result);
  const report = await download(ADMIN, "POST", `${at}/review/file`, { kind: "report" });
  const corrected = await download(ADMIN, "POST", `${at}/review/file`, { kind: "corrected" });
  assert.deepEqual([report.status, corrected.status], [200, 200]);
  const again = await call(ADMIN, "POST", `${at}/review`, choice());
  assert.equal(again.body.data.counts.open, 0, "the same choice keeps the corrections");
  const { summary } = (await call(ADMIN, "POST", `${at}/review/final`, {})).body.data;
  assert.deepEqual([summary.counts.adding, writes(), db.residents.length], [4, [], 1], "nothing was written before the confirmation");
  const done = await call(ADMIN, "POST", `${at}/import`, { revision: summary.revision, code: summary.code, confirmed: true });
  assert.equal(done.status, 200, done.body.message);
  assert.deepEqual(db.residents.slice(1).map((row) => [row.resident_code, row.last_name, row.first_name, row.birthdate]), [["00001", "SECRETNAME", "Ñino José", "1990-01-02"], ["00002", "O'Brien-Lim", "Ma. Clara", "1991-01-02"], ["00004", "Dela Cruz", "Ana", "1993-02-03"], ["00005", "Uy Tan", "Leo", "1994-01-02"]]);
  assert.equal(db.audits[0].metadata.file_format, "pdf");
  assert.doesNotMatch(JSON.stringify(db.audits) + logged.join("\n"), /SECRETNAME|list\.pdf|A St/i);
});

test("only the chosen pages are read, and the corrected list names the page of every row", async () => {
  reset();
  const { body } = await upload(await pdfOf(page([person("1", "Uy", "Ana", "1990-01-02")]), page([person("2", "Tan", "Leo", "1990-01-02")]), page([person("3", "Lim", "Joy", "1990-01-02")])));
  const at = `/${body.data.import.id}`;
  const review = async (pages: number[]) => call(ADMIN, "POST", `${at}/review`, choice({ pages }));
  assert.equal((await review([2, 3])).body.data.counts.total, 2);
  assert.deepEqual((await call(ADMIN, "POST", `${at}/review/rows`, {})).body.data.rows.map(({ place }: any) => place), ["page 2, row 2", "page 3, row 2"]);
  assert.equal((await review([2, 2])).body.data.counts.total, 1);
  assert.match((await review([2, 4])).body.message, /choose pages from 1 to 3/);
});

test("a birthdate that is read in another way is compared again, and a missing detail is named", async () => {
  reset();
  const { body } = await upload(await pdfOf(page([person("", "Uy", "Ana", "02/03/1990"), person("2", "Tan", "Leo", "1990-01-02")])));
  const at = `/${body.data.import.id}`;
  let { revision } = (await call(ADMIN, "POST", `${at}/review`, choice())).body.data;
  const [first, second] = (await call(ADMIN, "POST", `${at}/review/rows`, {})).body.data.rows;
  assert.deepEqual((await call(ADMIN, "GET", `${at}/review/rows/${first.n}`)).body.data.row.blank, ["resident_code"]);
  const confirm = async (n: number) => { const { data } = (await call(ADMIN, "POST", `${at}/review/rows/${n}`, { action: "confirm" })).body; revision = data.revision; return data; };
  await confirm(second.n);
  assert.deepEqual((await confirm(first.n)).counts.open, 1, "the order of day and month is still open");
  const order = async (format: string) => { const { data } = (await call(ADMIN, "POST", `${at}/review/bulk`, { dry_run: false, revision, change: { action: "date_format", sheet: 0, format } })).body; revision = data.revision; return data.counts; };
  let counts = await order("mdy");
  assert.deepEqual([counts.open, counts.compare, counts.ready], [1, 1, 1]);
  assert.equal((await confirm(first.n)).counts.open, 0);
  counts = await order("dmy");
  assert.deepEqual([counts.open, counts.compare], [1, 1]);
});

test("a corrected list from a PDF does not get round the comparison", async () => {
  reset();
  const { body } = await upload(await pdfOf(page([person("1", "Uy", "Ana", "1990-01-02"), person("2", "Tan", "Leo", "1990-01-02")])));
  const at = `/${body.data.import.id}`;
  await call(ADMIN, "POST", `${at}/review`, choice());
  const [first] = (await call(ADMIN, "POST", `${at}/review/rows`, {})).body.data.rows;
  await call(ADMIN, "POST", `${at}/review/rows/${first.n}`, { action: "confirm" });
  const { bytes } = await download(ADMIN, "POST", `${at}/review/file`, { kind: "corrected" });
  const excel = (await call(ADMIN, "POST", "", form(bytes, "corrected-list.xlsx"))).body.data.import;
  assert.equal(excel.file.format, "xlsx");
  const found = (await call(ADMIN, "GET", `/${excel.id}/columns?sheet=0&header_row=1`)).body.data.columns;
  const columns = found.filter((column: any) => column.suggestion).map(({ index, suggestion }: any) => ({ index, field: suggestion }));
  const { counts, revision } = (await call(ADMIN, "POST", `/${excel.id}/review`, { sheets: [{ index: 0, header_row: 1, columns }] })).body.data;
  assert.deepEqual([counts.total, counts.ready, counts.open, counts.compare], [2, 1, 1, 1]);
  const { rows } = (await call(ADMIN, "POST", `/${excel.id}/review/rows`, { filter: "compare" })).body.data;
  assert.match(rows[0].issues[0].text, /It is in Table 1, page 1, row 3\./);
  assert.equal((await call(ADMIN, "POST", `/${excel.id}/review/bulk`, { dry_run: true, revision, change: { action: "confirm", target: { rows: [rows[0].n] } } })).body.data.effect.affected, 0);
});

test("a PDF that cannot be used is refused in plain words, and nothing stays open", async () => {
  reset();
  for (const [file, words] of [[await pdfOf(scanned()), /scan or a picture/], [await locked(), /password/], [Buffer.from("%PDF-1.4 broken"), /damaged/], [Buffer.from("not a PDF"), /not a PDF, although/]] as [Buffer, RegExp][]) {
    const { status, body } = await upload(file);
    assert.equal(status, 422);
    assert.match(body.message, words);
  }
  assert.equal(sessions.openSessions(), 0);
  assert.equal((await upload(await pdfOf(page([])), RESIDENT)).status, 403);
});

test("a small PDF that unpacks to hundreds of megabytes is stopped, while the server keeps answering", async () => {
  const file = await swelling(600);
  assert.ok(file.length < 5_000_000);
  const start = process.memoryUsage.rss();
  let longest = 0, last = performance.now(), most = 0;
  const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; most = Math.max(most, process.memoryUsage.rss() - start); }, 20);
  await assert.rejects(readInWorker(file, "pdf", limits), /more memory or time than is allowed/);
  clearInterval(beat);
  assert.ok(longest < 1_000, `the server stood still for ${Math.round(longest)} ms`);
  assert.ok(most < 450_000_000, `memory grew by ${Math.round(most / 1e6)} MB`);
});

test("reading stops after the time limit and when the upload is cancelled, and the next file can be read", async () => {
  const file = await pdfOf(...Array.from({ length: 30 }, (_, index) => (pen: Pen) => { drawTable(pen, [HEADS, ...residents(35, index * 35)]); }));
  await assert.rejects(readInWorker(file, "pdf", { ...limits, seconds: 0.2 }), /more memory or time/);
  const leaving = new AbortController();
  setTimeout(() => leaving.abort(), 200);
  await assert.rejects(readInWorker(file, "pdf", limits, undefined, leaving.signal), /cancelled/);
  await assert.rejects(readInWorker(file, "pdf", limits, undefined, AbortSignal.abort()), /cancelled/);
  const { sheets } = await readInWorker(file, "pdf", limits);
  assert.deepEqual([sheets.length, sheets[0].rows.length], [1, 30 * 36]);
});

test("closing the page while a file is read tells the server to stop, and a finished answer does not", async () => {
  const seen: AbortSignal[] = [];
  let arrived = () => {};
  const server = createServer(async (req, res) => {
    const { signal, url } = toRequest(req, "localhost", req, whenLeft(res));
    seen.push(signal);
    arrived();
    if (url.endsWith("/slow")) return;
    await writeResponse(new Response("done"), res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/quick`, { method: "POST", body: "x" })).text(), "done");
  const leaving = new AbortController();
  const slow = fetch(`http://127.0.0.1:${port}/slow`, { method: "POST", body: "x", signal: leaving.signal });
  await new Promise<void>((done) => { arrived = done; });
  leaving.abort();
  await assert.rejects(slow);
  await new Promise<void>((done) => { if (seen[1].aborted) done(); else seen[1].addEventListener("abort", () => done()); });
  assert.deepEqual(seen.map(({ aborted }) => aborted), [false, true]);
  server.closeAllConnections();
  server.close();
});
