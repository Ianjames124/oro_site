/** Reviewing and confirming a masterlist import over HTTP, up to what is saved. Fictional people and a stand-in database. */
import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { workbook } from "./helpers/fictionalWorkbook.ts";
import { ADMIN, call, db, download, form, logged, onRecord, OTHER_ADMIN, reset, sessions } from "./helpers/importServer.ts";

const FIELDS = ["resident_code", "first_name", "last_name", "birthdate", "address", "purok"];
type Person = (string | null)[];
const ana: Person = ["00001", "Ana", "Secretname", "1990-01-02", "1 A St", "1"];
const ben: Person = ["00002", "Ben", "Reyes", "1991-01-02", "1 A St", "1"];
const cara: Person = ["00003", "Cara", "Reyes", "1992-01-02", "1 A St", "1"];
const CHOICE = { sheets: [{ index: 0, header_row: 1, columns: FIELDS.map((field, index) => ({ index, field })) }] };

async function begin(people: Person[], user = ADMIN) {
  const upload = await call(user, "POST", "", form(workbook([{ name: "Purok 1", rows: [["RESIDENT ID", "FIRST NAME", "LAST NAME", "BIRTHDATE", "ADDRESS", "PUROK"], ...people] }])));
  const at = `/${upload.body.data.import.id}`;
  const post = async (path: string, body: object = {}, by = user) => call(by, "POST", at + path, body);
  const review = await post("/review", CHOICE);
  assert.equal(review.status, 200, review.body.message);
  const final = async () => (await post("/review/final")).body.data.summary;
  const confirm = (summary: any) => post("/import", { revision: summary.revision, code: summary.code, confirmed: true });
  return { at, post, final, confirm, review: review.body.data };
}
const writes = () => db.statements.filter((sql) => /^(insert|update|delete|lock)/i.test(sql));

test("a reviewed list is imported once, with an audit entry and a result, and nobody on the masterlist changes", async () => {
  const known = onRecord({ first_name: "Cara", last_name: "Reyes", birthdate: "1992-01-02", resident_code: "00003", user_id: 7 });
  reset([known]);
  const before = JSON.stringify(known);
  const { at, post, final, confirm, review } = await begin([ana, ben, cara, ben]);
  assert.deepEqual([review.counts.ready, review.counts.existing, review.counts.duplicate, review.counts.open], [2, 1, 1, 1]);
  const unresolved = await final();
  assert.deepEqual([unresolved.code, unresolved.counts.open], [null, 1]);
  assert.equal((await confirm({ revision: unresolved.revision, code: "" })).status, 409, "an unresolved row blocks the import");

  const counted = (await post("/review/bulk", { dry_run: true, revision: 0, change: { action: "skip_duplicates" } })).body.data;
  assert.deepEqual([counted.effect.affected, counted.revision, counted.counts.skipped], [1, 0, 0]);
  assert.equal((await post("/review/bulk", { dry_run: false, revision: 0, change: { action: "skip_duplicates" } })).body.data.counts.skipped, 1);
  const summary = await final();
  assert.deepEqual([summary.file, summary.sheets, summary.counts.adding, summary.counts.existing, summary.counts.skipped, summary.counts.open], ["residents.xlsx", ["Purok 1"], 2, 1, 1, 0]);
  assert.deepEqual(writes(), [], "nothing was written before the confirmation");
  assert.equal((await post("/import", { revision: summary.revision, code: summary.code, confirmed: false })).status, 422);

  const { status, body } = await confirm(summary);
  assert.equal(status, 200, body.message);
  assert.deepEqual({ ...body.data.result, saved_at: null }, { reference: summary.reference, saved_at: null, administrator: "Person 1", status: "completed", imported: 2, existing: 1, skipped: 1, excluded: 0, held: 0, left_out: 0 });
  assert.equal(db.residents.length, 3);
  assert.equal(JSON.stringify(db.residents[0]), before);
  assert.deepEqual(db.residents.slice(1).map((row) => [row.resident_code, row.user_id, row.record_source]), [["00001", null, "admin_entry"], ["00002", null, "admin_entry"]]);
  assert.equal(db.audits.length, 1);
  assert.doesNotMatch(JSON.stringify(db.audits) + logged.join("\n"), /Secretname|residents\.xlsx|A St/);

  const again = await confirm(summary);
  assert.deepEqual([again.status, again.body.data.result.reference, db.residents.length], [200, summary.reference, 3]);
  assert.equal((await post("/review", CHOICE)).status, 409, "the list cannot be imported a second time");
  sessions.closeSession(ADMIN);
  assert.equal((await call(ADMIN, "GET", `/results/${summary.reference}`)).body.data.result.imported, 2);
  assert.equal((await call(ADMIN, "GET", "/results/IMP-20260101-AAAAAAAA")).status, 404);
  assert.equal((await call(ADMIN, "GET", at + "/rows?sheet=0")).status, 404);
});

test("pressing the button twice at the same moment saves once", async () => {
  reset();
  const { final, confirm } = await begin([ana, ben]);
  const summary = await final();
  const answers = await Promise.all([confirm(summary), confirm(summary), confirm(summary)]);
  assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200]);
  assert.deepEqual([db.residents.length, db.audits.length], [2, 1]);
});

test("two administrators with the same list: the second one is sent back to the review", async () => {
  reset();
  const first = await begin([ana, ben]);
  const second = await begin([ana, ben], OTHER_ADMIN);
  const [one, two] = [await first.final(), await second.final()];
  const answers = await Promise.all([first.confirm(one), second.confirm(two)]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  assert.deepEqual([db.residents.length, db.audits.length], [2, 1]);
});

test("a confirmation is refused when the masterlist changed, and a new review shows why", async () => {
  reset();
  const { post, final, confirm } = await begin([ana, ben]);
  const summary = await final();
  // Add Resident finishes just before the import gets its turn.
  db.before = (sql) => { if (sql.startsWith("LOCK TABLE residents")) { db.before = null; db.residents.push(onRecord({ first_name: "Ana", last_name: "Secretname", birthdate: "1990-01-02", resident_code: "00001" })); } };
  const refused = await confirm(summary);
  assert.deepEqual([refused.status, refused.body.data.reason, db.residents.length, db.audits.length], [409, "stale", 1, 0]);
  assert.equal((await confirm(summary)).status, 409, "the old confirmation stays refused");
  const next = await final();
  assert.deepEqual([next.counts.adding, next.counts.existing], [1, 1]);
  assert.notEqual(next.code, summary.code);
  assert.equal((await confirm(next)).body.data.result.imported, 1);
  assert.equal((await post("/review/rows")).status, 409);
});

test("a confirmation is refused after any correction or decision, also one that arrives at the same time", async () => {
  reset();
  const { post, final, confirm } = await begin([ana, ben]);
  let summary = await final();
  await post("/review/rows/1", { action: "edit", values: { purok: "2" } });
  assert.equal((await confirm(summary)).status, 409);
  summary = await final();
  const [change, answer] = await Promise.all([post("/review/rows/2", { action: "exclude" }), new Promise((done) => setTimeout(done, 5)).then(() => confirm(summary))]) as any[];
  assert.ok((change.status === 200) !== (answer.status === 200), `${change.status} ${answer.status}`);
  assert.equal(db.residents.length, answer.status === 200 ? 2 : 0);
});

test("an error while saving undoes everything, says so plainly, and trying again works", async () => {
  for (const at of [/^INSERT INTO residents/, /^INSERT INTO admin_action_audit_logs/]) {
    reset();
    const { final, confirm } = await begin([ana, ben]);
    const summary = await final();
    db.before = (sql) => { if (at.test(sql)) { db.before = null; throw Object.assign(new Error("Key (last_name)=(Secretname) is wrong"), { code: "23514" }); } };
    const failed = await confirm(summary);
    assert.equal(failed.status, 503);
    assert.match(failed.body.message, /No resident was added/);
    assert.deepEqual([db.residents.length, db.audits.length], [0, 0]);
    assert.doesNotMatch(JSON.stringify(failed.body) + logged.join("\n"), /Secretname/);
    assert.equal((await confirm(summary)).status, 200);
    assert.equal(db.residents.length, 2);
  }
});

test("a lost connection: a saved import is recognised, an unknown one is never repeated", async () => {
  reset();
  const first = await begin([ana, ben]);
  let summary = await first.final();
  db.loseCommit = true;
  // The summary was read before; only the save itself loses its answer.
  const saved = await first.confirm(summary);
  assert.deepEqual([saved.status, saved.body.data.result?.imported, db.residents.length], [200, 2, 2]);

  reset();
  const second = await begin([ana, ben]);
  summary = await second.final();
  db.loseCommit = true;
  db.before = (sql) => { if (sql.includes("LEFT JOIN users u ON u.id = l.actor_user_id") && db.residents.length) throw new Error("no connection"); };
  const unknown = await second.confirm(summary);
  assert.deepEqual([unknown.status, unknown.body.data.reason], [503, "unknown"]);
  db.before = null;
  db.loseCommit = false;
  const again = await second.confirm(summary);
  assert.deepEqual([again.status, again.body.data.result.reference, db.residents.length, db.audits.length], [200, summary.reference, 2, 1]);
});

test("while somebody else holds the masterlist, the import waits its turn or says so", async () => {
  reset();
  const { final, confirm } = await begin([ana]);
  const summary = await final();
  db.before = (sql) => { if (sql.startsWith("LOCK TABLE residents")) { db.before = null; throw Object.assign(new Error("lock timeout"), { code: "55P03" }); } };
  const busy = await confirm(summary);
  assert.deepEqual([busy.status, db.residents.length], [503, 0]);
  assert.match(busy.body.message, /Somebody else/);
});

test("another administrator cannot see, change or confirm a review", async () => {
  reset();
  const { at, post, final } = await begin([ana]);
  const summary = await final();
  assert.equal((await call(OTHER_ADMIN, "GET", `${at}/review/rows/1`)).status, 404);
  for (const [path, body] of [["/review/rows", {}], ["/review/rows/1", { action: "exclude" }], ["/review/bulk", { dry_run: false, revision: 0, change: { action: "exclude", target: { rows: [1] } } }], ["/review/final", {}], ["/import", { revision: summary.revision, code: summary.code, confirmed: true }]] as const) {
    assert.equal((await post(path, body, OTHER_ADMIN)).status, 404, path);
  }
  assert.equal(db.residents.length, 0);
});

test("only known corrections and bulk actions are accepted", async () => {
  reset([onRecord({ first_name: "Someone", last_name: "Else", resident_code: "00001" })]);
  const { post } = await begin([ana, ben]);
  assert.match((await post("/review/rows/1", { action: "distinct" })).body.message, /cannot share a resident code/);
  for (const [path, body] of [
    ["/review/rows/1", { action: "approve" }], ["/review/rows/1", { action: "edit", values: { user_id: "7" } }], ["/review/rows/1", { action: "edit", values: { full_name: "x" } }], ["/review/rows/99", { action: "exclude" }],
    ["/review/bulk", { dry_run: false, revision: 0, change: { action: "distinct", target: { rows: [1] } } }], ["/review/bulk", { dry_run: false, revision: 0, change: { action: "confirm", target: { filter: "all" } } }],
  ] as const) assert.equal((await post(path, body)).status, 422, JSON.stringify(body));
  assert.equal((await post("/review/bulk", { dry_run: false, revision: 5, change: { action: "exclude", target: { rows: [1] } } })).body.data.reason, "counted_earlier");
});

test("the history shows what was recorded, with the file name only when that was chosen", async () => {
  reset();
  for (const keep_name of [true, false]) {
    const { post, final } = await begin([keep_name ? ana : ben]);
    const summary = await final();
    assert.equal(summary.history_name, "residents.xlsx");
    assert.equal((await post("/import", { revision: summary.revision, code: summary.code, keep_name, confirmed: true })).status, 200);
    sessions.closeSession(ADMIN);
  }
  db.audits.push({ action: "masterlist_imported", actor: 2, metadata: { created: 7, rows: 8 }, created_at: new Date() });
  const { imports, total } = (await call(OTHER_ADMIN, "POST", "/history", { page_size: 5 })).body.data;
  assert.deepEqual([total, imports.map((entry: any) => [entry.file_name, entry.file_format, entry.imported, entry.excluded, entry.source])], [3, [["residents.xlsx", "xlsx", 1, 0, "website"], [null, "xlsx", 1, 0, "website"], [null, null, 7, null, "command line"]]]);
  assert.doesNotMatch(JSON.stringify(imports), /Secretname|A St|sha256/);
  assert.equal((await call(ADMIN, "POST", "/history", { search: "residents.x" })).body.data.total, 1);
  for (const wrong of [{ from: "2026-02-30" }, { from: "yesterday" }, { from: "2026-02-02", to: "2026-02-01" }]) assert.equal((await call(ADMIN, "POST", "/history", wrong)).status, 422);

  const file = await download(ADMIN, "GET", `/results/${imports[0].reference}/file`);
  assert.equal(file.status, 200);
  const cells = JSON.stringify(XLSX.read(file.bytes).Sheets);
  assert.ok(cells.includes(imports[0].reference) && !cells.includes("Secretname"));
  assert.equal((await download(ADMIN, "GET", "/results/IMP-20260101-AAAAAAAA/file")).status, 404);
});
