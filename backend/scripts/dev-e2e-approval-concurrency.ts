// Approvals at the same moment, during a masterlist import, and failing halfway: real PostgreSQL, real endpoints,
// made-up people only.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-approval-concurrency.ts
import { addr, check, checkWhole, codeState, expectApproved, expectPending, finish, issue, makeAdmin, outcome, pool, prepare, record, register, residentRow, tag, testStorage, withTransaction, type Person } from "./lib/e2eApproval.ts";

const admin = await makeAdmin("admin"), second = await makeAdmin("admin-two");
const last = (name: string) => `${name} ${tag}`;
const BORN = "1990-04-05", SEVERAL = "several_records_have_this_name";

// ===== At the same moment ====================================================
const linkedOnce = async (id: number, emails: string[]) => {
  const all = [];
  for (const email of emails) all.push(await outcome(email));
  const row = await residentRow(id), approved = all.filter((o) => o.status === "verified");
  return { ok: approved.length === 1 && approved[0].residentId === id && row.user_id === approved[0].id && all.filter((o) => o.residentId !== null).length === 1 && all.every((o) => o.status === "verified" || (o.status === "pending" && !o.open)), text: all.map((o) => `${o.status}/${o.residentId ?? "none"}`).join(", ") };
};
for (let round = 1; round <= 3; round++) {
  const p = { first: ["Sofia", "Elena", "Carmen"][round - 1], last: last("Sabayan"), birthdate: BORN }, id = await record(p), code = await issue(admin, id);
  const emails = [1, 2, 3].map((n) => addr(`race${round}${n}`)), ready = [];
  for (const email of emails) ready.push(await prepare({ ...p, email, code }));
  const answers = await Promise.all(ready.map((send) => send()));
  const result = await linkedOnce(id, emails), state = await codeState(code);
  check("same code", `round ${round}: three registrations with one code and one record, exactly one is approved`, result.ok && answers.every((a) => a.status === 201) && state.state === "used", `${answers.map((a) => a.status).join("/")}; ${result.text}; code ${state.state}`);
}
const log = async (email: string) => (await outcome(email)).log!;
const approve = (by: typeof admin, logId: number, body: object, status = "pending") => by.call("/face/review/approve", { verification_log_id: logId, expected_status: status, ...body });
{
  const p = { first: "Dolores", last: last("Agawan"), birthdate: BORN }, id = await record(p), emails = [addr("claim1"), addr("claim2")];
  for (const email of emails) await register({ ...p, email });
  const logs = [await log(emails[0]), await log(emails[1])];
  const answers = await Promise.all([approve(admin, logs[0].id, { resident_id: id }), approve(second, logs[1].id, { resident_id: id })]), result = await linkedOnce(id, emails);
  check("same record", "two administrators give one record to two applicants: one succeeds", result.ok && answers.map((a) => a.status).sort().join() === "200,409", `${answers.map((a) => a.status).join("/")}; ${result.text}`);
}
{
  const p = { first: "Esperanza", last: last("Sabay"), birthdate: BORN }, id = await record(p), email = addr("twice");
  await register({ ...p, email });
  const l = await log(email), answers = await Promise.all([approve(admin, l.id, { resident_id: id }), approve(second, l.id, { resident_id: id })]), o = await outcome(email);
  check("same case", "two administrators approve one application: one succeeds, one notice", answers.map((a) => a.status).sort().join() === "200,409" && o.residentId === id && o.notices.filter((t) => /approved/i.test(t)).length === 1 && o.emails.length === 1, `${answers.map((a) => a.status).join("/")}; ${o.status}/${o.residentId}; ${o.notices.join(", ")}`);
}
{
  const p = { first: "Imelda", last: last("Bagong"), birthdate: BORN }, email = addr("two-new");
  await register({ ...p, email });
  const l = await log(email), answers = await Promise.all([approve(admin, l.id, { create_resident: true }), approve(second, l.id, { create_resident: true })]);
  const made = (await pool.query("SELECT count(*)::int AS n FROM residents WHERE last_name = $1", [p.last])).rows[0].n;
  check("same case", "both choose “Not on the masterlist”: one new record, not two", answers.map((a) => a.status).sort().join() === "200,409" && made === 1, `${answers.map((a) => a.status).join("/")}; records made ${made}`);
}
for (let round = 1; round <= 3; round++) {
  const p = { first: ["Victoria", "Aurora", "Amparo"][round - 1], last: last("Halo"), birthdate: BORN }, id = await record(p), code = await issue(admin, id), emails = [addr("mixed" + round), addr("mixed-auto" + round)];
  await register({ ...p, email: emails[0] });
  const l = await log(emails[0]), send = await prepare({ ...p, email: emails[1], code });
  const later = [0, 1500, 3000][round - 1]; // so that not always the same side comes first
  const answers = await Promise.all([new Promise((r) => setTimeout(r, later)).then(() => approve(second, l.id, { resident_id: id })), send()]), result = await linkedOnce(id, emails), state = await codeState(code);
  const byCode = answers[1].data?.auto_approved === true;
  check("staff and code", `round ${round}: a code and, ${later / 1000} s later, staff give the same record away, one of them wins`, result.ok && answers[1].status === 201 && (byCode ? answers[0].status === 409 && state.state === "used" : answers[0].status === 200 && state.state === "unused"), `staff ${answers[0].status}, code ${byCode ? "approved" : "not used"}; ${result.text}; code ${state.state}`);
}

// ===== While a masterlist import is saving ======================================
async function duringImport<T>(p: Person, work: () => Promise<T>): Promise<{ result: T; waited: boolean }> {
  let open = () => {}, ready = () => {};
  const gate = new Promise<void>((r) => { open = r; }), locked = new Promise<void>((r) => { ready = r; });
  const saving = withTransaction(async (c) => {
    await c.query("LOCK TABLE residents IN SHARE ROW EXCLUSIVE MODE"); // what an import holds
    await c.query("INSERT INTO residents(first_name,last_name,masterlist_status,record_source) VALUES ($1,$2,'active','admin_entry')", [p.first, p.last]);
    ready(); await gate;
  });
  await locked;
  let finished = false;
  const running = work().finally(() => { finished = true; });
  await new Promise((r) => setTimeout(r, 2500));
  const waited = !finished;
  open(); await saving;
  return { result: await running, waited };
}
{
  const p = { first: "Natividad", last: last("Dagdag"), birthdate: BORN }, id = await record(p), code = await issue(admin, id), send = await prepare({ ...p, email: addr("import1"), code });
  const { result, waited } = await duringImport(p, () => send());
  await expectPending("during an import", `a namesake is imported while a code is being checked (waited: ${waited})`, result, addr("import1"), { code, reason: SEVERAL });
}
{
  const p = { first: "Concepcion", last: last("Dagdag"), birthdate: BORN };
  await register({ ...p, email: addr("import2") });
  const l = await log(addr("import2")), { result, waited } = await duringImport(p, () => approve(admin, l.id, { create_resident: true })), o = await outcome(addr("import2"));
  check("during an import", "staff choose “Not on the masterlist” while that person is being imported: refused, no duplicate", result.status === 409 && result.data?.records_to_compare?.length === 1 && o.status === "pending" && o.residentId === null, `waited: ${waited}; ${result.status}; ${o.status}`);
}

// ===== Failure halfway through an automatic approval ================================
{
  const p = { first: "Purificacion", last: last("Putol"), birthdate: BORN }, id = await record(p), code = await issue(admin, id), email = addr("halfway"), send = await prepare({ ...p, email, code }), files = testStorage.files.size;
  const holder = await pool.connect();
  let reached = false, answer;
  try {
    // Another session holds the table of queued emails, which is written after the code is used and the record is linked.
    await holder.query("BEGIN"); await holder.query("LOCK TABLE scheduled_notifications IN SHARE MODE");
    const running = send();
    for (let i = 0; i < 60 && !reached; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const { rows: [w] } = await holder.query("SELECT pid FROM pg_locks WHERE relation = 'scheduled_notifications'::regclass AND NOT granted");
      if (w) { reached = true; await holder.query("SELECT pg_terminate_backend($1)", [w.pid]); }
    }
    answer = await running;
  } finally { await holder.query("ROLLBACK"); holder.release(); }
  const o = await outcome(email), row = await residentRow(id), state = await codeState(code);
  const traces = (await pool.query("SELECT (SELECT count(*) FROM registration_submissions WHERE email = $1)::int + (SELECT count(*) FROM scheduled_notifications WHERE recipient = $1)::int AS n", [email])).rows[0].n;
  check("failure", "the database connection is cut after the code was used and the record linked: everything is undone", reached && answer.status >= 500 && !o.exists && row.user_id === null && row.verification_status === "pending" && state.state === "unused" && traces === 0 && testStorage.files.size === files, `reached: ${reached}; ${answer.status} "${answer.message}"; ${o.status}, record ${row.user_id ?? "free"}, code ${state.state}, traces ${traces}, photos +${testStorage.files.size - files}`);
  await expectApproved("failure", "pressing the button again then works, without a new email code", await send(), email, id, code);
}
{
  const p = { first: "Visitacion", last: last("Imbak"), birthdate: BORN }, id = await record(p), code = await issue(admin, id), email = addr("storage"), send = await prepare({ ...p, email, code });
  testStorage.broken = true;
  const answer = await send(); testStorage.broken = false;
  check("failure", "the ID photo cannot be stored: no account and the code stays unused", answer.status >= 500 && !(await outcome(email)).exists && (await codeState(code)).state === "unused", `${answer.status} "${answer.message}"`);
  await expectApproved("failure", "and it works when storage is back", await send(), email, id, code);
}

await checkWhole();
await finish();
