// Automatic and manual approval of registrations, with made-up people. The database is a stand-in
// (tests/helpers/standInDatabase.ts), so locks and rollback are imitated here and proven only in Phase 5.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { env } from "../src/config/env.ts";
import { withTransaction } from "../src/database/transaction.ts";
import * as codes from "../src/services/verificationCodeService.ts";
import * as verification from "../src/services/verificationService.ts";
import type { NameFields } from "../src/utils/personName.ts";
import { standInDatabase } from "./helpers/standInDatabase.ts";

type Typed = NameFields & { birthdate?: string | null };
const juan = { first_name: "Juan", middle_name: "Reyes", last_name: "Dela Cruz", suffix: null, birthdate: "1990-01-02" };
const OFFICE = "192.0.2.10";
const { maxAttempts, maxPerConnection, windowSeconds } = env.verificationCode;

/** An office with one administrator, and the three steps that POST /register takes in one transaction. */
function office() {
  const db = standInDatabase();
  const admin = db.addUser({ role: "admin", verification_status: "verified" });
  const actor = { id: admin.id, name: "Admin", email: admin.email, role: "admin", verificationStatus: "verified", authVersion: "1" } as never;
  let person = 0;
  const issue = (resident: Record<string, any>, extra = {}) => {
    const plain = codes.generateCode();
    return { plain: codes.formatCode(plain), row: db.addCode(codes.hashCode(plain), resident, admin, extra) };
  };
  async function register(typed: Typed, code?: string, from: { email?: string; caller?: string } = {}) {
    const email = from.email ?? `person${++person}@example.invalid`;
    const attempt = { email, caller: from.caller ?? OFFICE };
    const names = { first_name: typed.first_name ?? "", middle_name: typed.middle_name ?? null, last_name: typed.last_name ?? "", suffix: typed.suffix ?? null };
    const details = { ...names, birthdate: typed.birthdate ?? null };
    const user = db.addUser({ email });
    const { redeemed, logId } = await db.use(() => withTransaction(async (client) => {
      await codes.prepareForCode(client, { code, names, attempt });
      const { verification_log_id } = await verification.recordRegistrationEvidence(client, {
        userId: user.id, idType: "national_id", idKey: "synthetic", selfieKey: null,
        details: { ...details, name: `${names.first_name} ${names.last_name}`, email, phone_number: "09170000001", place_of_birth: null, gender: null, house_no: null, address: null, purok: null, id_number: null },
      });
      return { logId: verification_log_id, redeemed: await codes.redeemForRegistration(client, { userId: user.id, logId: verification_log_id, code, attempt, details }) };
    }));
    return { user, logId, ...redeemed };
  }
  const approve = (logId: number, choice: Partial<verification.ApprovalChoice>, who = actor) =>
    db.use(() => verification.approveVerification({ actor: who, logId, expectedStatus: "pending", notes: null, residentId: null, ...choice }));
  const detail = (logId: number) => db.use(async () => (await verification.getVerificationDetail(logId)));
  return { db, admin, actor, issue, register, approve, detail };
}
const refused = (status: number, text: RegExp) => (error: any) => { assert.equal(error.status, status, error.message); assert.match(error.message, text); return true; };

// -- Automatic approval ------------------------------------------------------------------------

test("a valid code, the same name and the recorded birthdate approve, link, use up the code and notify, together", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { plain, row } = o.issue(record);
  const done = await o.register(juan, plain);
  assert.deepEqual([done.approved, done.user.verification_status, record.user_id, row.used_by_user_id], [true, "verified", done.user.id, done.user.id]);
  assert.equal(o.db.tables.logs[0].verification_status, "verified");
  for (const table of ["user_notifications", "scheduled_notifications", "verification_timelines", "verification_review_logs"]) assert.ok(o.db.written.some((w) => w.table === table), table);
  assert.equal(o.db.audits("verification_auto_approved_by_code").length, 1);
  assert.ok(!JSON.stringify([o.db.written, o.db.tables]).includes(plain) && !JSON.stringify(o.db.written).includes(plain.replaceAll("-", "")), "the plain code is stored nowhere");
});

test("formatting does not matter: capitals, spaces, Unicode forms, apostrophes, hyphens, MA. and JR.", async () => {
  for (const [official, typed] of [
    [{ first_name: "JUAN", last_name: "DELA CRUZ" }, { first_name: "Juan", last_name: "Dela  Cruz" }],
    [{ first_name: "NIÑA", last_name: "PEÑA" }, { first_name: "Nin\u0303a", last_name: "Pen\u0303a" }],
    [{ first_name: "ANNE–MARIE", last_name: "O’BRIEN", suffix: "JR." }, { first_name: "Anne-Marie", last_name: "O'Brien", suffix: "Jr" }],
    [{ first_name: "MA. TERESA", last_name: "REYES" }, { first_name: "Ma Teresa", last_name: "Reyes\u200b" }],
  ] as [NameFields, NameFields][]) {
    const o = office();
    const { plain } = o.issue(o.db.addResident({ ...official, birthdate: "1990-01-02" } as NameFields));
    assert.equal((await o.register({ ...typed, birthdate: "1990-01-02" }, plain.toLowerCase())).approved, true, String(official.first_name));
  }
});

test("a valid code never makes up for a similar name, another suffix, or a birthdate that is wrong or missing", async () => {
  for (const [typed, reason] of [
    [{ ...juan, last_name: "De La Cruz" }, "name"], [{ ...juan, middle_name: null }, "name"], [{ ...juan, middle_name: "R." }, "name"], [{ ...juan, suffix: "Jr." }, "name"],
    [{ ...juan, first_name: "Pedro" }, "name"], [{ ...juan, birthdate: "1990-02-01" }, "birthdate"], [{ ...juan, birthdate: null }, "birthdate"],
  ] as [Typed, string][]) {
    const o = office();
    const record = o.db.addResident(juan);
    const { plain, row } = o.issue(record);
    const done = await o.register(typed, plain);
    assert.equal(done.approved, false);
    assert.match(done.reason, new RegExp(`^${reason}`));
    assert.deepEqual([done.user.verification_status, record.user_id, row.used_at], ["pending", null, null]);
    assert.match(o.db.tables.logs[0].verification_notes, /Staff review is required/);
  }
});

test("several residents with one name: only a birthdate that belongs to this record alone settles it", async () => {
  const cases: [string, string | null, Record<string, any>, string, boolean][] = [
    ["another birthdate", "1990-01-02", { birthdate: "1960-05-05" }, "1990-01-02", true],
    ["another birthdate, formatted differently", "1990-01-02", { birthdate: "1960-05-05", first_name: "JUAN", last_name: "DELA  CRUZ" }, "1990-01-02", true],
    ["the same birthdate", "1990-01-02", { birthdate: "1990-01-02" }, "1990-01-02", false],
    ["the namesake has no birthdate", "1990-01-02", { birthdate: null }, "1990-01-02", false],
    ["this record has no birthdate", null, { birthdate: "1960-05-05" }, "1990-01-02", false],
    ["neither has a birthdate", null, { birthdate: null }, "1990-01-02", false],
    ["the birthdate typed is the namesake's", "1990-01-02", { birthdate: "1960-05-05" }, "1960-05-05", false],
    ["a deceased namesake without a birthdate", "1990-01-02", { birthdate: null, masterlist_status: "deceased" }, "1990-01-02", false],
    ["a namesake who has an account and the same birthdate", "1990-01-02", { birthdate: "1990-01-02", user_id: 5 }, "1990-01-02", false],
    ["an unofficial record of maybe the same person", "1990-01-02", { birthdate: "1990-01-02", user_id: 5, record_source: "registration" }, "1990-01-02", false],
    ["Jr. and Sr. are not namesakes", null, { birthdate: null, suffix: "Sr." }, "1990-01-02", true],
  ];
  for (const [label, birthdate, namesake, typed, approved] of cases) {
    const o = office();
    const record = o.db.addResident(juan, { birthdate });
    const other = o.db.addResident(juan, namesake);
    const { plain, row } = o.issue(record);
    const done = await o.register({ ...juan, birthdate: typed }, plain);
    assert.equal(done.approved, approved, label);
    assert.equal(record.user_id, approved ? done.user.id : null, label);
    assert.equal(other.user_id, namesake.user_id ?? null, label);
    assert.equal(row.used_at !== null, approved, label);
  }
});

test("codes that are unknown, expired, used, cancelled or misspelt, and records that cannot be linked, go to staff", async () => {
  const past = new Date(Date.now() - 1000);
  const cases: [string, Record<string, any>, Record<string, any>][] = [
    ["code_expired", { expires_at: past }, {}], ["code_already_used", { used_at: past }, {}], ["code_revoked", { revoked_at: past }, {}],
    ["record_not_eligible_or_linked", {}, { masterlist_status: "inactive" }], ["record_not_eligible_or_linked", {}, { masterlist_status: "moved_out" }],
    ["record_not_eligible_or_linked", {}, { user_id: 5 }], ["record_not_eligible_or_linked", {}, { record_source: "registration" }],
  ];
  for (const [reason, code, record] of cases) {
    const o = office();
    const done = await o.register(juan, o.issue(o.db.addResident(juan, record), code).plain);
    assert.deepEqual([done.approved, done.reason, done.user.verification_status], [false, reason, "pending"]);
  }
  const o = office();
  assert.equal((await o.register(juan, codes.formatCode(codes.generateCode()))).reason, "unknown_code");
  assert.equal((await o.register(juan, "not a code")).reason, "malformed_code");
  assert.equal((await o.register(juan)).reason, codes.NOT_SUPPLIED);
});

test("a code works once, also when two people send it at the same moment", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { plain } = o.issue(record);
  const both = await Promise.all([o.register(juan, plain), o.register(juan, plain, { caller: "192.0.2.99" })]);
  assert.deepEqual(both.map((r) => r.approved).sort(), [false, true]);
  assert.equal(record.user_id, both.find((r) => r.approved)!.user.id);
  assert.equal((await o.register(juan, plain)).reason, "code_already_used");
});

test("if anything fails while approving, nothing of the registration stays", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { plain, row } = o.issue(record);
  o.db.failOn(/^INSERT INTO scheduled_notifications/);
  await assert.rejects(o.register(juan, plain), /made-up failure/);
  assert.deepEqual([record.user_id, row.used_at, o.db.tables.logs.length, o.db.written.length], [null, null, 0, 0]);
  o.db.failOn(null);
  assert.equal((await o.register(juan, plain)).approved, true, "the code still works afterwards");
});

// -- Wrong codes and shared Wi-Fi -----------------------------------------------------------------

const wrong = () => codes.formatCode(codes.generateCode());

test("many residents with valid codes can register through one connection", async () => {
  const o = office();
  for (let i = 0; i < maxPerConnection * 2; i++) {
    const someone = { ...juan, first_name: `Resident${String.fromCharCode(65 + (i % 26))}${"a".repeat(1 + Math.floor(i / 26))}` };
    const done = await o.register(someone, o.issue(o.db.addResident(someone)).plain);
    assert.equal(done.approved, true, `resident ${i + 1}`);
  }
  assert.equal(o.db.tables.tries.length, 0, "valid codes use up no tries");
});

test("the wrong codes of others do not touch a resident with a valid code on the same Wi-Fi", async () => {
  const o = office();
  for (let i = 0; i < maxAttempts + 2; i++) assert.equal((await o.register(juan, wrong())).reason, "unknown_code");
  const ana = { ...juan, first_name: "Ana" };
  assert.equal((await o.register(ana, o.issue(o.db.addResident(ana)).plain)).approved, true);
});

test("a mailbox runs out of tries, whatever address, session, name or connection it uses", async () => {
  const o = office();
  const aliases = ["an.a@gmail.com", "ana+1@gmail.com", "ANA+two@googlemail.com", "a.n.a@gmail.com", "ana@gmail.com", "ana+6@gmail.com"];
  assert.equal(new Set(aliases.map(codes.mailboxOf)).size, 1);
  assert.notEqual(codes.mailboxOf("a.na@example.invalid"), codes.mailboxOf("ana@example.invalid"));
  for (let i = 0; i < maxAttempts; i++) await o.register({ ...juan, first_name: `Name${"x".repeat(i + 1)}` }, wrong(), { email: aliases[i % 5], caller: `192.0.2.${i}` });
  const before = [o.db.tables.logs.length, o.db.written.length];
  await assert.rejects(o.register(juan, wrong(), { email: aliases[5], caller: "192.0.2.200" }), refused(429, /with this email address.*was not sent.*15 minutes.*clear the barangay code/));
  assert.deepEqual([o.db.tables.logs.length, o.db.written.length], before, "a refused registration leaves nothing behind");
  assert.equal((await o.register(juan, undefined, { email: aliases[5] })).approved, false, "without a code it goes to staff");
});

test("a connection runs out of tries, a valid code is then refused aloud and never downgraded, and works later", async () => {
  const o = office();
  const { plain, row } = o.issue(o.db.addResident(juan));
  for (let i = 0; i < maxPerConnection; i++) await o.register({ ...juan, first_name: "Guess" }, wrong());
  await assert.rejects(o.register(juan, plain), (error: any) => refused(429, /from this internet connection.*mobile data/)(error) && error.data.retry_after_seconds === windowSeconds);
  assert.equal(row.used_at, null);
  o.db.wait(windowSeconds + 1);
  assert.equal((await o.register(juan, plain)).approved, true);
});

test("many wrong codes at the same moment cannot slip past the limit", async () => {
  const o = office();
  const tries = await Promise.allSettled(Array.from({ length: maxPerConnection + 10 }, () => o.register({ ...juan, first_name: "Guess" }, wrong())));
  assert.equal(tries.filter((t) => t.status === "fulfilled").length, maxPerConnection);
});

test("somebody with another person's code cannot find the birthdate by trying", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { plain } = o.issue(record);
  for (let i = 0; i < maxAttempts; i++) await o.register({ ...juan, birthdate: `1980-01-0${i + 1}` }, plain, { caller: `198.51.100.${i}` });
  o.db.wait(86_400);
  assert.equal((await o.register(juan, plain, { caller: "198.51.100.77" })).reason, "too_many_wrong_details_with_this_code");
  assert.equal(record.user_id, null);
});

// -- Approval by an administrator --------------------------------------------------------------------

test("nothing is chosen for the administrator, even with one perfect match", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { logId, user } = await o.register(juan);
  await assert.rejects(o.approve(logId, {}), refused(422, /Choose who this is/));
  await assert.rejects(o.approve(logId, { residentId: record.id, createResident: true }), refused(422, /not both/));
  assert.deepEqual([user.verification_status, record.user_id], ["pending", null]);
  await o.approve(logId, { residentId: record.id });
  assert.deepEqual([user.verification_status, record.user_id], ["verified", user.id]);
  assert.equal(o.db.audits("verification_approved")[0].link_method, "staff_selected");
  await assert.rejects(o.approve(logId, { residentId: record.id }), refused(409, /already decided/));
});

test("a record that is taken, not active, not official or gone cannot be assigned, whatever was confirmed", async () => {
  for (const [extra, why] of [[{ user_id: 5 }, /already linked/], [{ masterlist_status: "inactive" }, /not active/], [{ masterlist_status: "deceased" }, /not active/], [{ record_source: "registration" }, /not an official/]] as [object, RegExp][]) {
    const o = office();
    const record = o.db.addResident(juan, extra);
    const { logId, user } = await o.register(juan);
    await assert.rejects(o.approve(logId, { residentId: record.id, differencesConfirmed: true }), refused(409, why));
    assert.equal(user.verification_status, "pending");
  }
  const o = office();
  const { logId } = await o.register(juan);
  await assert.rejects(o.approve(logId, { residentId: 999_999 }), refused(409, /no longer exists/));
});

test("a record that differs needs an explicit confirmation, and the audit entry says what differed", async () => {
  for (const [listed, fields] of [
    [{ ...juan, last_name: "De La Cruz" }, ["last_name"]], [{ ...juan, birthdate: "1960-01-01" }, ["birthdate"]], [{ ...juan, suffix: "Sr." }, ["suffix"]],
  ] as [Typed, string[]][]) {
    const o = office();
    const record = o.db.addResident(listed);
    const { logId, user } = await o.register(juan);
    await assert.rejects(o.approve(logId, { residentId: record.id }), refused(422, /confirm that it is the same person/));
    assert.deepEqual([record.user_id, user.verification_status], [null, "pending"], "the link was undone");
    await o.approve(logId, { residentId: record.id, differencesConfirmed: true });
    assert.deepEqual(o.db.audits("verification_approved")[0].differences_confirmed, fields);
    assert.deepEqual([record.last_name, record.birthdate, record.suffix], [listed.last_name, listed.birthdate, listed.suffix], "the official record keeps its details");
  }
});

test("“Not on the masterlist” needs every record that looks alike to be compared first", async () => {
  const o = office();
  const alike = [o.db.addResident({ ...juan, first_name: "JUAN" }, { masterlist_status: "moved_out" }), o.db.addResident({ ...juan, last_name: "De La Cruz" }),
    o.db.addResident(juan, { record_source: "registration", user_id: 5 }), o.db.addResident({ ...juan, middle_name: "Santos" }, { birthdate: null })].map((r) => r.id as number);
  o.db.addResident({ ...juan, first_name: "Pedro" });
  const { logId, user } = await o.register(juan);
  const shown = (await o.detail(logId)).candidates;
  assert.deepEqual(shown.map((r) => r.id).sort(), [...alike].sort());
  assert.deepEqual(new Set(shown.map((r) => r.match)), new Set(["same", "possible", "conflict"]));
  await assert.rejects(o.approve(logId, { createResident: true }), (error: any) => refused(409, /not all of them were compared/)(error) && error.data.records_to_compare.length === 4);
  await assert.rejects(o.approve(logId, { createResident: true, otherPeople: alike.slice(1) }), refused(409, /not all of them/));
  const count = o.db.tables.residents.length;
  await o.approve(logId, { createResident: true, otherPeople: alike });
  assert.equal(o.db.tables.residents.length, count + 1);
  const made = o.db.tables.residents.at(-1)!;
  assert.deepEqual([made.record_source, made.user_id, made.birthdate], ["registration", user.id, juan.birthdate]);
  assert.deepEqual(o.db.audits("verification_approved")[0].confirmed_as_other_people.sort(), [...alike].sort());
});

test("a record added after the window was opened has to be compared too", async () => {
  const o = office();
  const { logId } = await o.register(juan);
  assert.deepEqual((await o.detail(logId)).candidates, []);
  o.db.addResident(juan);
  await assert.rejects(o.approve(logId, { createResident: true }), refused(409, /not all of them were compared/));
});

test("two administrators at once: one record goes to one account, one person gets one new record", async () => {
  const o = office();
  const second = o.db.addUser({ role: "admin", verification_status: "verified" });
  const other = { id: second.id, name: "Second", email: second.email, role: "admin", verificationStatus: "verified", authVersion: "1" } as never;
  const record = o.db.addResident(juan);
  const [a, b] = [await o.register(juan), await o.register(juan)];
  const linked = await Promise.allSettled([o.approve(a.logId, { residentId: record.id }), o.approve(b.logId, { residentId: record.id }, other)]);
  assert.deepEqual(linked.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal([a, b].filter((r) => r.user.verification_status === "verified").length, 1);

  const ana = { ...juan, first_name: "Ana" };
  const [c, d] = [await o.register(ana), await o.register(ana)];
  const made = await Promise.allSettled([o.approve(c.logId, { createResident: true }), o.approve(d.logId, { createResident: true }, other)]);
  assert.deepEqual(made.map((r) => r.status).sort(), ["fulfilled", "rejected"], "the second has to look at the record of the first");
  assert.equal(o.db.tables.residents.filter((r) => r.first_name === "Ana").length, 1);

  const e = await o.register({ ...juan, first_name: "Leo" });
  const same = await Promise.allSettled([o.approve(e.logId, { createResident: true }), o.approve(e.logId, { createResident: true }, other)]);
  assert.deepEqual(same.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("staff and a code cannot give one record to two people at the same moment", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const waiting = await o.register(juan);
  const { plain } = o.issue(record);
  const [byStaff, byCode] = await Promise.allSettled([o.approve(waiting.logId, { residentId: record.id }), o.register(juan, plain)]);
  const approvedByCode = byCode.status === "fulfilled" && byCode.value.approved;
  assert.equal(Number(byStaff.status === "fulfilled") + Number(approvedByCode), 1);
});

test("only an administrator in good standing can approve or search", async () => {
  const o = office();
  const record = o.db.addResident(juan);
  const { logId, user } = await o.register(juan);
  const as = (extra: object) => ({ id: o.admin.id, name: "", email: "", role: "admin", verificationStatus: "verified", authVersion: "1", ...extra }) as never;
  await assert.rejects(o.approve(logId, { residentId: record.id }, as({ id: user.id })), refused(403, /no longer active/));
  await assert.rejects(o.approve(logId, { residentId: record.id }, as({ authVersion: "0" })), refused(403, /no longer active/));
  o.admin.verification_status = "suspended";
  await assert.rejects(o.approve(logId, { residentId: record.id }), refused(403, /no longer active/));
  assert.equal(record.user_id, null);

  const app = createApp();
  assert.equal((await app.request("/face/review/records?verification_log_id=1&search=juan")).status, 401);
  assert.ok([401, 403].includes((await app.request("/face/review/approve", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status));
});

test("each record says how it compares, where it comes from and why it cannot be used", async () => {
  const o = office();
  o.db.addResident(juan);
  o.db.addResident(juan, { user_id: 5 });
  o.db.addResident(juan, { masterlist_status: "inactive" });
  o.db.addResident(juan, { record_source: "registration", birthdate: "1960-01-01" });
  const { logId } = await o.register(juan);
  const shown = (await o.detail(logId)).candidates;
  assert.deepEqual(shown.map((r) => [r.match, r.official, r.linked, r.masterlist_status, r.cannot_link_reason === null, r.differences.map((d) => d.field)]), [
    ["same", true, false, "active", true, []], ["same", true, true, "active", false, []], ["same", true, false, "inactive", false, []], ["same", false, false, "active", false, ["birthdate"]],
  ]);
});
