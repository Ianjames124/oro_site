/** Looking over a list before it is imported: comparing, correcting, deciding. Fictional people, no database. */
import test from "node:test";
import assert from "node:assert/strict";
import { hideInOds, hideInXls, workbook, type SheetInput } from "./helpers/fictionalWorkbook.ts";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/not_a_database";
const { readFile } = await import("../src/services/importFile/readFile.ts");
const { describeColumns, findHeaderRow } = await import("../src/services/importFile/columns.ts");
const reviewing = await import("../src/services/importFile/review.ts");
type Review = import("../src/services/importFile/review.ts").Review;
type Field = import("../src/services/importFile/columns.ts").Field;
type Bulk = import("../src/services/importFile/review.ts").BulkAction;
type OnRecord = import("../src/repositories/residentRepository.ts").ComparableResident;

const HEAD = ["RESIDENT ID", "FIRST NAME", "MIDDLE NAME", "LAST NAME", "SUFFIX", "BIRTHDATE", "ADDRESS", "PUROK"];
type Person = (string | null)[];
const person = (code: string | null, first: string, middle: string | null, last: string, born: string | null = "1990-01-02", purok: string | null = "1", suffix: string | null = null): Person => [code, first, middle, last, suffix, born, "1 A St", purok];
const limits = { rows: 1000, columns: 100, cells: 50_000, sheets: 30, tables: 100, unpackedBytes: 80_000_000 };
let nextId = 100;
const record = (first_name: string, last_name: string, more: Partial<OnRecord> = {}): OnRecord => ({ id: nextId++, user_id: null, first_name, middle_name: null, last_name, suffix: null, birthdate: "1990-01-02", resident_code: null,
  purok: "1", address: "1 A St", house_no: null, masterlist_status: "active", record_source: "admin_entry", ...more });

async function begin(book: ReturnType<typeof readFile>, existing: OnRecord[] = []): Promise<Review> {
  const choices = book.sheets.map((sheet, index) => {
    const header = findHeaderRow(sheet)!.row;
    return { index, header, columns: Object.fromEntries(describeColumns(sheet, header).flatMap(({ index: column, suggestion }) => (suggestion ? [[column, suggestion]] : []))) as Record<number, Field> };
  });
  return reviewing.startReview({ key: "", book: book.sheets, choices, existing }, () => false);
}
const list = (people: Person[], existing: OnRecord[] = [], more: Partial<SheetInput> = {}) => begin(readFile(workbook([{ name: "A", rows: [HEAD, ...people], ...more }]), "xlsx", limits), existing);
const statuses = (review: Review) => review.rows.map(({ status }) => status);
const tagsOf = (review: Review, n: number) => [...review.rows[n - 1].tags];
const say = (review: Review, n: number) => reviewing.describeRow(review, review.rows[n - 1]).issues.map(({ text }) => text).join(" ");
async function change(review: Review, n: number, action: Parameters<typeof reviewing.changeRow>[2], values?: Partial<Record<Field, string>>) {
  reviewing.changeRow(review, n, action, values);
  await reviewing.compare(review, () => false);
}
async function bulk(review: Review, action: Bulk) {
  const counted = await reviewing.changeMany(review, action, true, () => false);
  const before = statuses(review);
  assert.deepEqual(statuses(review), before);
  const done = await reviewing.changeMany(review, action, false, () => false);
  assert.deepEqual(done, counted, "what was counted first is what happens");
  await reviewing.compare(review, () => false);
  return done;
}

test("repeated rows are found across worksheets, with special characters, and must be skipped by somebody", async () => {
  const review = await begin(readFile(workbook([
    { name: "Purok 1", rows: [HEAD, person("001", "Niño", "Santos", "Dela Peña"), person("002", "Ana", null, "O'Campo")] },
    { name: "Purok 2", rows: [HEAD, person(null, "NIÑO", "SANTOS", "DELA PEÑA"), person(null, "Ben", null, "Reyes")] },
  ]), "xlsx", limits));
  assert.deepEqual(statuses(review), ["ready", "ready", "open", "ready"], [1, 2, 3, 4].map((n) => say(review, n)).join("\n"));
  assert.match(say(review, 3), /Purok 1/);
  const effect = await bulk(review, { action: "skip_duplicates" });
  assert.deepEqual([effect.affected, ...statuses(review)], [1, "ready", "ready", "skipped", "ready"]);
  assert.equal(review.plan!.toAdd.length, 3);
  await change(review, 3, "undo_skip");
  assert.equal(review.rows[2].status, "open");
});

test("a name written without ñ is only a possible match, on both rows, until one is excluded or both are confirmed", async () => {
  const review = await list([person(null, "Niño", null, "Peña"), person(null, "Nino", null, "Pena")]);
  assert.deepEqual([statuses(review), tagsOf(review, 1), tagsOf(review, 2)], [["open", "open"], ["match"], ["match"]]);
  await change(review, 2, "exclude");
  assert.deepEqual(statuses(review), ["ready", "excluded"]);
  await change(review, 2, "include");
  await change(review, 1, "distinct");
  await change(review, 2, "distinct");
  assert.deepEqual(statuses(review), ["ready", "ready"]);
});

test("existing residents are recognised, also when inactive, deceased, moved out or linked to an account", async () => {
  const existing = (["active", "inactive", "deceased", "moved_out"] as const).map((masterlist_status, index) => record("Ana", ["Reyes", "Santos", "Cruz", "Lopez"][index], { masterlist_status, user_id: index === 0 ? 7 : null }));
  const review = await list([person(null, "Ana", null, "Reyes"), person(null, "ANA", null, "SANTOS"), person(null, "Ana", null, "Cruz"), person(null, "Ana", null, "Lopez")], existing);
  assert.deepEqual(statuses(review), ["existing", "existing", "existing", "existing"], [1, 2, 3, 4].map((n) => say(review, n)).join("\n"));
  assert.ok(tagsOf(review, 1).includes("linked"));
  const { matches } = reviewing.describeInDetail(review, 3);
  assert.deepEqual(matches!.records.map(({ official, linked, values }) => [official, linked, (values as any).masterlist_status, (values as any).last_name]), [[true, false, "deceased", "Cruz"]]);
});

test("the same person approved as not on the masterlist is held for a separate review, not imported and not joined", async () => {
  const review = await list([person(null, "Ana", null, "Reyes"), person(null, "Ben", null, "Reyes")], [record("Ana", "Reyes", { record_source: "registration", user_id: 7 })]);
  assert.deepEqual(statuses(review), ["held", "ready"]);
  assert.ok(tagsOf(review, 1).includes("unofficial"));
  assert.throws(() => reviewing.changeRow(review, 1, "distinct"), { status: 422 });
  assert.equal(reviewing.describeInDetail(review, 1).matches!.records[0].official, false);
  assert.deepEqual(review.plan!.toAdd.map(({ values }) => values.first_name), ["Ben"]);
});

test("a resident code of somebody else cannot be overridden, only corrected", async () => {
  const review = await list([person("00042", "Ben", null, "Reyes")], [record("Ana", "Santos", { resident_code: "00042" })]);
  assert.deepEqual([review.rows[0].status, tagsOf(review, 1)], ["open", ["code"]]);
  assert.equal(reviewing.describeInDetail(review, 1).can.distinct, false);
  assert.throws(() => reviewing.changeRow(review, 1, "distinct"), /cannot share a resident code/);
  reviewing.changeRow(review, 1, "confirm");
  await reviewing.compare(review, () => false);
  assert.equal(review.rows[0].status, "open");
  await change(review, 1, "edit", { resident_code: "00043" });
  assert.deepEqual([review.rows[0].status, review.rows[0].entry.values.resident_code], ["ready", "00043"]);
});

test("a possible match needs a decision, which lapses when anything that was compared changes", async () => {
  const existing = [record("Ana", "Reyes", { birthdate: null, middle_name: "Santos" })];
  const review = await list([person(null, "Ana", null, "Reyes")], existing);
  assert.deepEqual([review.rows[0].status, tagsOf(review, 1).includes("match")], ["open", true], say(review, 1));
  await change(review, 1, "distinct");
  assert.deepEqual([review.rows[0].status, tagsOf(review, 1).includes("distinct")], ["ready", true]);
  await change(review, 1, "edit", { address: "2 B St" });
  assert.equal(review.rows[0].status, "open", "a corrected row must be compared again by a person");
  await change(review, 1, "distinct");
  assert.equal(review.rows[0].status, "ready");
  reviewing.useRecords(review, [{ ...existing[0], birthdate: "1990-01-02" }]);
  await reviewing.compare(review, () => false);
  assert.notEqual(review.rows[0].status, "ready", "the record changed");
});

test("corrections are checked again, also for the other rows, and can be taken back", async () => {
  const review = await list([person(null, "Ana", null, "Reyes", "1990-02-30"), person(null, "Ben", null, "Reyes", "02/01/1990"), person(null, "Bem", null, "Santos", "1991-05-05"), person(null, "Ben", null, "Santos", "1991-05-05")]);
  assert.deepEqual(statuses(review), ["open", "open", "ready", "ready"]);
  await change(review, 1, "edit", { birthdate: "2090-01-01" });
  assert.equal(review.rows[0].status, "open", "still not a possible birthdate");
  await change(review, 1, "edit", { birthdate: "1990-02-28", first_name: "  Ana María " });
  assert.deepEqual([review.rows[0].status, review.rows[0].entry.values.first_name, tagsOf(review, 1)], ["ready", "Ana María", ["edited"]]);
  await change(review, 3, "edit", { first_name: "Ben" });
  assert.ok(tagsOf(review, 4).includes("duplicate"), "correcting one row makes another one a repeat");
  await change(review, 3, "reset");
  assert.equal(review.rows[3].status, "ready");
  assert.equal(review.rows[2].entry.values.first_name, "Bem");
  await change(review, 1, "edit", { last_name: "" });
  assert.ok(tagsOf(review, 1).includes("missing"));
  assert.match(say(review, 1), /Last name is missing/);
});

test("dates that can mean two days wait for a format, which only takes real days and can be changed", async () => {
  const review = await list([person(null, "Ana", null, "Reyes", "02/03/1990"), person(null, "Ben", null, "Reyes", "25/12/1990"), person(null, "Cara", null, "Reyes", "1990-05-05")]);
  const [{ dates }] = reviewing.describeSheets(review);
  assert.deepEqual([dates!.numeric, dates!.mdy, dates!.dmy, dates!.mixed], [2, 1, 2, true]);
  const american = await bulk(review, { action: "date_format", sheet: 0, format: "mdy" });
  assert.deepEqual([american.affected, american.unusable, review.rows[0].entry.values.birthdate, review.rows[1].status], [1, 1, "1990-02-03", "open"]);
  assert.match(say(review, 2), /month\/day\/year/);
  await bulk(review, { action: "date_format", sheet: 0, format: "dmy" });
  assert.deepEqual(review.rows.map(({ entry }) => entry.values.birthdate), ["1990-03-02", "1990-12-25", "1990-05-05"]);
  await bulk(review, { action: "date_format", sheet: 0, format: null });
  assert.deepEqual(statuses(review), ["open", "open", "ready"]);
});

test("one purok for many fills blanks, and replaces others only when asked", async () => {
  const review = await list([person(null, "Ana", null, "Reyes", undefined, null), person(null, "Ben", null, "Reyes", undefined, null), person(null, "Cara", null, "Reyes", undefined, "2")]);
  assert.deepEqual(statuses(review), ["open", "open", "ready"]);
  const some = await bulk(review, { action: "purok", target: { rows: [1] }, value: "3", overwrite: false });
  assert.deepEqual([some.affected, review.rows[0].current.purok, review.rows[1].status], [1, "3", "open"]);
  const blanks = await bulk(review, { action: "purok", target: { sheet: 0 }, value: "1", overwrite: false });
  assert.deepEqual([blanks, review.rows.map(({ current }) => current.purok)], [{ affected: 1, different: 2, unusable: 0 }, ["3", "1", "2"]]);
  await bulk(review, { action: "purok", target: { sheet: 0 }, value: "1", overwrite: true });
  assert.deepEqual(review.rows.map(({ current }) => current.purok), ["1", "1", "1"]);
});

test("excluded rows are kept, do not count as repeats, and can be restored", async () => {
  const review = await list([person(null, "Ana", null, "Reyes"), person(null, "Ana", null, "Reyes")]);
  await bulk(review, { action: "exclude", target: { rows: [1] } });
  assert.deepEqual(statuses(review), ["excluded", "ready"]);
  await bulk(review, { action: "include", target: { rows: [1] } });
  assert.deepEqual(statuses(review), ["ready", "open"]);
  await bulk(review, { action: "exclude", target: { search: "ana", filter: "duplicate" } });
  assert.deepEqual(statuses(review), ["ready", "excluded"]);
});

const SOME = [HEAD, person(null, "Ana", null, "Reyes"), person(null, "Ben", null, "Reyes"), person(null, "Cara", null, "Reyes")];
for (const [label, extension, file, kind] of [
  ["XLSX, by hand", "xlsx", () => workbook([{ name: "A", rows: SOME, hiddenRows: [3] }]), "hidden"],
  ["XLSX, by a filter", "xlsx", () => workbook([{ name: "A", rows: SOME, hiddenRows: [3], filter: "A1:H4" }]), "filtered"],
  ["XLS", "xls", () => hideInXls(workbook([{ name: "A", rows: SOME }], "biff8"), 3), "hidden"],
  ["ODS, by a filter", "ods", () => hideInOds(workbook([{ name: "A", rows: SOME }], "ods"), { 3: "filter" }), "filtered"],
] as const) {
  test(`hidden rows are shown and wait for a decision: ${label}`, async () => {
    const review = await begin(readFile(file(), extension, limits));
    assert.deepEqual(review.rows.map(({ hidden, status }) => [hidden, status]), [[null, "ready"], [kind, "open"], [null, "ready"]]);
    assert.equal(reviewing.countRows(review)[`undecided_${kind}`], 1);
    await bulk(review, { action: "hidden", kind, include: false });
    assert.deepEqual([review.rows[1].status, review.plan!.toAdd.length], ["excluded", 2]);
    await change(review, 2, "include");
    assert.deepEqual([review.rows[1].status, review.plan!.toAdd.length], ["ready", 3]);
  });
}

test("formulas, merged cells and unclear full names wait for a look; a correction or a confirmation settles them", async () => {
  const review = await begin(readFile(workbook([{ name: "A", merges: ["B2:B3"], rows: [["FULL NAME", "HOUSE NO", "ADDRESS", "PUROK"],
    ["Maria Teresa Santos Reyes", "12", "1 A St", "1"], ["Reyes, Ben C.", null, "1 A St", "1"], ["Cruz, Ana B.", "14", { v: "1 A St", t: "s", f: "A1" }, "1"]] }]), "xlsx", limits));
  assert.deepEqual(statuses(review), ["open", "open", "open"]);
  await change(review, 1, "edit", { first_name: "Maria Teresa", middle_name: "Santos", last_name: "Reyes" });
  // Even when the suggested division was right, somebody has to say so.
  if (review.rows[0].status === "open") await change(review, 1, "confirm");
  assert.equal(review.rows[0].status, "ready");
  const effect = await bulk(review, { action: "confirm", target: { rows: [2, 3] } });
  assert.deepEqual([effect.affected, ...statuses(review)], [2, "ready", "ready", "ready"]);
});

test("a row that was taken for a heading can be brought back", async () => {
  const review = await list([person(null, "Ana", null, "Reyes"), [null, null, null, "TOTAL", null, null, null, null]]);
  assert.deepEqual([statuses(review), reviewing.countRows(review).total], [["ready", "left_out"], 1]);
  await change(review, 2, "include");
  assert.deepEqual([review.rows[1].status, reviewing.countRows(review).total], ["open", 2]);
});
