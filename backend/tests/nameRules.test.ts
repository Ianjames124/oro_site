import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as matching from "../src/services/residentMatchingService.ts";
import { hashCode, redeemForRegistration } from "../src/services/verificationCodeService.ts";
import { compareNames, comparisonNames, searchWords, type NameDifference, type NameFields } from "../src/utils/personName.ts";

type Case = { label: string; a: NameFields; b: NameFields; outcome: string; differences?: NameDifference[] };
const { compare } = JSON.parse(readFileSync(new URL("./fixtures/nameRules.json", import.meta.url), "utf8")) as { compare: Case[] };

const record = (id: number, name: NameFields, extra: Partial<matching.CandidateRecord> = {}): matching.CandidateRecord =>
  ({ id, user_id: null, record_source: "admin_entry", masterlist_status: "active", ...name, ...extra });
const juan = { first_name: "JUAN", middle_name: null, last_name: "REYES", suffix: null };

for (const { label, a, b, outcome, differences } of compare) {
  test(`${outcome}: ${label}`, () => {
    for (const [one, two] of [[a, b], [b, a]]) {
      const result = compareNames(one, two);
      assert.equal(result.outcome, outcome);
      if (differences) assert.deepEqual(result.differences, differences);
      if (outcome === "equivalent") assert.deepEqual(result.differences, []);
    }
    const same = JSON.stringify(comparisonNames(a)) === JSON.stringify(comparisonNames(b));
    assert.equal(same, outcome === "equivalent", "the key used for locks and duplicates agrees with the comparison");
    assert.equal(matching.nameLockName(a) === matching.nameLockName(b), outcome === "equivalent");
  });
}

test("a record without a first or last name matches nobody, not even itself", () => {
  for (const name of [{ first_name: "Juan" }, { last_name: "Reyes" }, { first_name: " ", last_name: "Reyes" }, { first_name: "-", last_name: "Reyes" }, {}]) {
    assert.equal(comparisonNames(name), null);
    assert.equal(compareNames(name, name).outcome, "different");
    assert.equal(matching.classifyCandidates(name, [record(1, name)]).classification, matching.NO_MATCH);
  }
});

test("comparing never changes the names it was given", () => {
  const official = Object.freeze({ first_name: " MA. TERESA ", middle_name: null, last_name: "PEN\u0303A", suffix: "JR." });
  compareNames(official, { first_name: "Ma Teresa", last_name: "Pe\u00f1a", suffix: "Jr" });
  assert.deepEqual(official, { first_name: " MA. TERESA ", middle_name: null, last_name: "PEN\u0303A", suffix: "JR." });
});

test("only equivalent names become a match; possible ones are left for staff", () => {
  const one = (typed: NameFields, ...list: matching.CandidateRecord[]) => matching.classifyCandidates(typed, list);
  assert.equal(one({ first_name: "juan", last_name: "reyes" }, record(1, juan)).classification, matching.POSSIBLE_MATCH);
  for (const { label, a, b, outcome } of compare) {
    const found = one(b, record(1, a));
    const expected = outcome === "equivalent" ? [matching.POSSIBLE_MATCH] : outcome === "possible" ? [matching.SIMILAR_NAME] : [matching.NO_MATCH, matching.CONFLICTING_IDENTITY];
    assert.ok((expected as string[]).includes(found.classification), `${label}: ${found.classification}`);
    if (outcome !== "equivalent") assert.ok(found.candidates.every((c) => !c.normalized_four_field_name_match), label);
  }
});

test("two records with equivalent names are ambiguous, however they are formatted", () => {
  const found = matching.classifyCandidates({ first_name: "Juan", last_name: "Reyes", suffix: "Jr." },
    [record(1, { ...juan, suffix: "JR" }), record(2, { ...juan, suffix: "jr." })]);
  assert.equal(found.classification, matching.AMBIGUOUS_MATCH);
  assert.equal(found.candidates.length, 2);
});

test("a similar record is shown beside the match and changes nothing else", () => {
  const found = matching.classifyCandidates(juan, [record(1, juan), record(2, { ...juan, middle_name: "SANTOS" })]);
  assert.equal(found.classification, matching.POSSIBLE_MATCH);
  assert.deepEqual(found.candidates.map((c) => c.id), [1]);
  assert.deepEqual(found.similar.map((c) => [c.id, c.match]), [[2, "possible"]]);
});

test("a linked, inactive or unofficial record is treated as before", () => {
  const status = (extra: Partial<matching.CandidateRecord>) => matching.classifyCandidates(juan, [record(1, juan, extra)]).classification;
  assert.equal(status({ user_id: 5 }), matching.ALREADY_LINKED);
  assert.equal(status({ masterlist_status: "inactive" }), matching.NO_MATCH);
  assert.equal(status({ record_source: "registration" }), matching.NO_MATCH);
});

test("a conflict says which part differs, without names, and fits its column", () => {
  const reason = (typed: NameFields, ...list: NameFields[]) => matching.matchReason(matching.classifyCandidates(typed, list.map((name, i) => record(i + 1, name))));
  assert.equal(reason({ ...juan, suffix: "Sr." }, { ...juan, suffix: "JR." }), "Same first and last name. Not the same: suffix.");
  assert.equal(reason({ ...juan, middle_name: "Lopez" }, { ...juan, middle_name: "SANTOS" }), "Same first and last name. Not the same: middle name.");
  assert.equal(reason(juan, { ...juan, middle_name: "SANTOS" }), "Similar name. Compare the middle name.");
  for (const { a, b } of compare) {
    const text = reason(b, a);
    assert.ok(text.length <= 100 && !/juan|reyes|santos/i.test(text), text);
    assert.ok(reason(b, a, a).length <= 100);
  }
});

/** Runs a redemption against a pretend database, and tells whether it got as far as using up the code. */
async function redeem(official: NameFields, typed: NameFields, birthdates: [string | null, string | null] = ["1990-01-02", "1990-01-02"]) {
  let usedUp = false;
  const later = new Date(Date.now() + 86_400_000);
  const client = { query: async (sql: string) => {
    if (/UPDATE resident_verification_codes SET used_at/.test(sql)) { usedUp = true; return { rows: [], rowCount: 0 }; }
    if (/FROM resident_verification_codes/.test(sql)) return { rowCount: 1, rows: [{ id: "1", resident_id: 7, issued_by: 1, expires_at: later, used_at: null, revoked_at: null, expired: false }] };
    if (/FROM rate_limit_events/.test(sql)) return { rowCount: 1, rows: [{ n: "0" }] };
    if (/FROM users/.test(sql)) return { rowCount: 1, rows: [{ ok: true }] };
    if (/FROM residents/.test(sql)) return { rowCount: 1, rows: [{ ...record(7, official), birthdate: birthdates[0] }] };
    return { rows: [], rowCount: 1 };
  } };
  const text = (value: string | null | undefined) => value ?? null;
  const result = await redeemForRegistration(client as never, { userId: 2, logId: 3, code: "K7M4X9QP2T", attempt: { email: "typed@example.invalid", caller: "192.0.2.1" },
    details: { first_name: typed.first_name ?? "", middle_name: text(typed.middle_name), last_name: typed.last_name ?? "", suffix: text(typed.suffix), birthdate: birthdates[1] } });
  assert.equal(result.approved, false, "the pretend database never lets the code be used");
  return { usedUp, reason: result.reason };
}

test("a barangay code is accepted for equivalent names only", async () => {
  assert.match(hashCode("K7M4X9QP2T"), /^[a-f0-9]{64}$/);
  for (const { label, a, b, outcome } of compare) {
    const { usedUp, reason } = await redeem(a, b);
    assert.equal(usedUp, outcome === "equivalent", label);
    if (outcome !== "equivalent") assert.equal(reason, "name_does_not_match_code_record", label);
  }
});

test("a barangay code still needs the recorded birthdate", async () => {
  assert.equal((await redeem(juan, juan, ["1990-01-02", "1990-01-03"])).reason, "birthdate_does_not_match_record");
  assert.equal((await redeem(juan, juan, ["1990-01-02", null])).reason, "birthdate_does_not_match_record");
});

test("search words hold letters and digits only, so they cannot act as wildcards", () => {
  assert.deepEqual(searchWords("Dela Cruz, Juan").words, ["dela", "cruz", "juan"]);
  assert.deepEqual(searchWords("Ma. Pe\u00f1a").alternatives, ["maria", "pena"]);
  assert.deepEqual(searchWords(" %_\\' ").words, []);
});
