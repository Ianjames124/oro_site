// Automatic approval against real PostgreSQL, through the real endpoints, with made-up people only:
// the 28 registration scenarios and people with the same name. See dev-e2e-approval-concurrency.ts for what happens at the same moment.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-approval-automatic.ts
import { addr, check, checkWhole, client, codeState, expectApproved, expectPending, finish, issue, makeAdmin, outcome, plantCode, pool, record, register, residentRow, tag, testStorage, type Person } from "./lib/e2eApproval.ts";

const admin = await makeAdmin("admin"), second = await makeAdmin("admin-two");
const last = (name: string) => `${name} ${tag}`;
const BORN = "1990-04-05";

/** A record as the barangay wrote it, a code issued for it, and a registration as the resident typed it. */
async function pair(area: string, what: string, official: Person, typed: Partial<Person>, expected: "approved" | string, more: { shout?: boolean } = {}) {
  const id = await record(official), code = await issue(admin, id), email = addr("s" + area.replace(/\D/g, "") + Math.random().toString(36).slice(2, 6));
  const answer = await register({ ...official, ...typed, email, code });
  if (expected === "approved") await expectApproved(area, what, answer, email, id, code);
  else await expectPending(area, what, answer, email, { code, reason: expected });
  const kept = await residentRow(id);
  if (more.shout) check(area, "the official name is kept as the barangay wrote it", kept.first_name === official.first && kept.last_name === official.last && (kept.suffix ?? "") === (official.suffix ?? ""), `${kept.first_name === official.first ? "unchanged" : "CHANGED"}`);
  return { id, code, email };
}
const NAME = "name_does_not_match_code_record", SEVERAL = "several_records_have_this_name";

// ===== The 28 scenarios =====================================================
const one = await pair("1", "same name, valid code", { first: "Maria Clara", middle: "Santos", last: last("Reyes"), birthdate: BORN }, {}, "approved");
await pair("2", "official name in capitals, typed in mixed case", { first: "JUAN CARLOS", middle: "RAMOS", last: last("DELA CRUZ").toUpperCase(), birthdate: BORN }, { first: "Juan Carlos", middle: "Ramos", last: last("Dela Cruz") }, "approved", { shout: true });
await pair("3", "extra spaces and invisible characters", { first: "Ana Marie", last: last("Lopez"), birthdate: BORN }, { first: "  Ana \u00A0 Ma\u200Brie ", last: `\uFEFF${last("Lopez")}\u200E` }, "approved");
await pair("4", "accents stored as separate characters on the record", { first: "Jose\u0301", last: last("Pen\u0303a"), birthdate: BORN }, { first: "José", last: last("Peña") }, "approved", { shout: true });
await pair("4", "accents typed as separate characters", { first: "René", last: last("Nuñez"), birthdate: BORN }, { first: "Rene\u0301", last: last("Nun\u0303ez") }, "approved");
await pair("5", "accented name in capitals", { first: "NIÑO", last: last("IBAÑEZ"), birthdate: BORN }, { first: "Niño", last: last("Ibañez") }, "approved");
await pair("5", "accents left out are only a possible match", { first: "Begoña", last: last("Ordoñez"), birthdate: BORN }, { first: "Begona", last: last("Ordonez") }, NAME);
await pair("6", "another kind of apostrophe", { first: "D’Angelo", last: last("O’Campo"), birthdate: BORN }, { first: "D'Angelo", last: last("O'Campo") }, "approved");
await pair("7", "another kind of dash", { first: "Anna–Liza", last: last("Santos-Cruz"), birthdate: BORN }, { first: "Anna-Liza", last: last("Santos‑Cruz") }, "approved");
await pair("8", "“JR.” and “Jr”", { first: "Pedro", last: last("Valdez"), suffix: "JR.", birthdate: BORN }, { suffix: "Jr" }, "approved", { shout: true });
await pair("9", "“Ma.” for “Maria” is only a possible match, even with a valid code", { first: "Maria Luisa", last: last("Garcia"), birthdate: BORN }, { first: "Ma. Luisa" }, NAME);
await pair("10", "another suffix", { first: "Ramon", last: last("Torres"), suffix: "Sr.", birthdate: BORN }, { suffix: "Jr." }, NAME);
await pair("11", "middle name left out", { first: "Luz", middle: "Bautista", last: last("Mendoza"), birthdate: BORN }, { middle: undefined }, NAME);
await pair("12", "the only one with this name, no birthdate on record", { first: "Corazon", last: last("Aquino") }, { birthdate: "1977-01-01" }, "approved");
await pair("13", "wrong birthdate", { first: "Emilio", last: last("Jacinto"), birthdate: BORN }, { birthdate: "1990-05-04" }, "birthdate_does_not_match_record");
await pair("13", "birthdate left out although the record has one", { first: "Apolinario", last: last("Mabini"), birthdate: BORN }, { birthdate: undefined }, "birthdate_does_not_match_record");

async function namesakes(area: string, first: string, mine: string | undefined, other: string | undefined, over: Parameters<typeof record>[1] = {}) {
  const p = { first, last: last("Magsaysay") }, id = await record({ ...p, birthdate: mine }), otherId = await record({ ...p, birthdate: other }, over);
  return { p, id, otherId, code: await issue(admin, id), email: addr("n" + first.toLowerCase()) };
}
const elder = await namesakes("14", "Ramona", "1950-01-01", "1980-01-01");
const youngerCode = await issue(admin, elder.otherId);
const crossed = addr("crossed");
await expectPending("14", "the code of one namesake with the birthdate of the other", await register({ ...elder.p, birthdate: "1980-01-01", email: crossed, code: elder.code }), crossed, { code: elder.code, reason: "birthdate_does_not_match_record" });
await expectApproved("14", "same name, birthdates differ, her own code and birthdate", await register({ ...elder.p, birthdate: "1950-01-01", email: elder.email, code: elder.code }), elder.email, elder.id, elder.code);
await expectApproved("14", "then the other one, although her namesake now has an account", await register({ ...elder.p, birthdate: "1980-01-01", email: addr("younger"), code: youngerCode }), addr("younger"), elder.otherId, youngerCode);
for (const [area, first, mine, other, what] of [["15", "Isabel", BORN, BORN, "same name and same birthdate"], ["16", "Josefa", BORN, undefined, "the namesake has no birthdate on record"], ["16", "Pilar", undefined, BORN, "the code's own record has no birthdate"], ["16", "Remedios", undefined, undefined, "neither has a birthdate"]] as const) {
  const n = await namesakes(area, first, mine, other);
  await expectPending(area, what, await register({ ...n.p, birthdate: BORN, email: n.email, code: n.code }), n.email, { code: n.code, reason: SEVERAL });
}
const owner = await outcome(one.email);
for (const [first, over, what] of [["Soledad", { status: "inactive" }, "inactive"], ["Rosario", { userId: 0 }, "linked to another account"], ["Milagros", { source: "registration" }, "not official"]] as const) {
  // An account can have one record, so a made-up holder is needed for the linked one.
  const holder = "userId" in over ? { userId: (await pool.query(`INSERT INTO users(name,email,phone_number,password,role,verification_status) VALUES ('Made-up holder',$1,'09170000015','x','resident','verified') RETURNING id`, [addr("holder")])).rows[0].id as number } : over;
  const n = await namesakes("16", first, BORN, undefined, holder);
  await expectPending("stricter", `a namesake without a birthdate whose record is ${what} also counts`, await register({ ...n.p, birthdate: BORN, email: n.email, code: n.code }), n.email, { code: n.code, reason: SEVERAL });
}
const settled = await namesakes("16", "Trinidad", BORN, "1961-01-01", { status: "deceased" });
await expectApproved("stricter", "a deceased namesake with another birthdate does not stand in the way", await register({ ...settled.p, birthdate: BORN, email: settled.email, code: settled.code }), settled.email, settled.id, settled.code);

const o17 = await expectPending("17", "not on the masterlist, no code", await register({ first: "Nobody", last: last("Knows"), birthdate: BORN, email: addr("s17") }), addr("s17"));
check("17", "staff see that nobody has this name", o17.log?.masterlist_match_status === "no_match", String(o17.log?.masterlist_match_status));
const p18 = { first: "Teresa", last: last("Magbanua"), birthdate: BORN }, r18 = await record(p18);
const o18 = await expectPending("18", "on the masterlist, no code", await register({ ...p18, email: addr("s18") }), addr("s18"));
check("18", "a matching name and birthdate alone never link", (await residentRow(r18)).user_id === null && o18.log?.masterlist_match_status === "possible_match", String(o18.log?.masterlist_match_status));
for (const [code, what, reason] of [["ZZZZ-ZZZZ-ZZ", "a code that was never issued", "unknown_code"], ["12", "something that is no code", "malformed_code"]] as const)
  await expectPending("19", what, await register({ ...p18, email: addr("s19" + code.length), code }), addr("s19" + code.length), { reason });
const expired = await plantCode(r18, admin.id, true);
await expectPending("20", "expired code", await register({ ...p18, email: addr("s20"), code: expired }), addr("s20"), { code: expired, state: "expired", reason: "code_expired" });
await expectPending("21", "code that was used before", await register({ first: "Maria Clara", middle: "Santos", last: last("Reyes"), birthdate: BORN, email: addr("s21"), code: one.code }), addr("s21"), { code: one.code, state: "used", reason: "code_already_used" });
check("21", "the record stays with the first account", (await residentRow(one.id)).user_id === owner.id, `account ${(await residentRow(one.id)).user_id}`);
const c22 = await issue(admin, r18);
await admin.call(`/admin/residents/${r18}/verification-code/revoke`, { reason: "made-up reason" });
await expectPending("22", "cancelled code", await register({ ...p18, email: addr("s22"), code: c22 }), addr("s22"), { code: c22, state: "cancelled", reason: "code_revoked" });
const p23 = { first: "Leona", last: last("Florentino"), birthdate: BORN }, r23 = await record(p23), c23 = await issue(admin, r23);
await pool.query("UPDATE residents SET user_id = $1 WHERE id = $2", [second.id, r23]);
await expectPending("23", "record that already belongs to an account", await register({ ...p23, email: addr("s23"), code: c23 }), addr("s23"), { code: c23, reason: "record_not_eligible_or_linked" });
const p24 = { first: "Gregoria", last: last("De Jesus"), birthdate: BORN }, r24 = await record(p24), c24 = await issue(admin, r24);
const off = await admin.call("/admin/resident/status", { resident_id: r24, masterlist_status: "inactive", status: "inactive", reason: "made-up reason" });
if (off.status !== 200) await pool.query("UPDATE residents SET masterlist_status = 'inactive' WHERE id = $1", [r24]);
await expectPending("24", "record that became inactive", await register({ ...p24, email: addr("s24"), code: c24 }), addr("s24"), { code: c24, reason: "record_not_eligible_or_linked" });
const p25 = { first: "Marcela", last: last("Agoncillo"), birthdate: BORN }, r25 = await record(p25, { source: "registration" });
const refusedIssue = await admin.call(`/admin/residents/${r25}/verification-code`, { id_checked_in_person: true });
check("25", "no code can be issued for an unofficial record", refusedIssue.status === 409, `status ${refusedIssue.status}`);
const c25 = await plantCode(r25, admin.id);
await expectPending("25", "even a code planted for an unofficial record", await register({ ...p25, email: addr("s25"), code: c25 }), addr("s25"), { code: c25, reason: "record_not_eligible_or_linked" });
const leaving = await makeAdmin("admin-leaving"), p26 = { first: "Melchora", last: last("Aquilino"), birthdate: BORN }, r26 = await record(p26), c26 = await issue(leaving, r26);
await pool.query("UPDATE users SET verification_status = 'suspended' WHERE id = $1", [leaving.id]);
await expectPending("26", "code from an administrator who is suspended", await register({ ...p26, email: addr("s26"), code: c26 }), addr("s26"), { code: c26, reason: "issuer_not_active" });
const p27 = { first: "Gabriela", last: last("Silang"), birthdate: BORN }, r27 = await record(p27), c27 = await issue(admin, r27), filesBefore = testStorage.files.size;
const a27 = await register({ ...p27, email: addr("s27"), code: c27, unverified: true });
check("27", "unverified email: refused, no account, code unused, uploaded photo removed", a27.status >= 400 && a27.status < 500 && !(await outcome(addr("s27"))).exists && (await codeState(c27)).state === "unused" && testStorage.files.size === filesBefore, `${a27.status} ${a27.message}`);
const a28 = await register({ ...p27, email: addr("s28"), code: c27, noId: true });
check("28", "no ID photo: refused, no account, code unused", a28.status === 422 && !(await outcome(addr("s28"))).exists && (await codeState(c27)).state === "unused", `${a28.status} ${a28.message}`);
await expectApproved("28", "the same person with a verified email and an ID photo", await register({ ...p27, email: addr("s28b"), code: c27 }), addr("s28b"), r27, c27);
const plain = client(); await plain.boot();
const withoutId = await plain.call("/register", { name: "Made Up", email: addr("plain"), phone_number: "09171234567", password: "Synthetic-Plain-123!", registration_challenge_id: "1", registration_attempt_id: "a".repeat(64), verification_code: c27 });
check("28", "the older form without an ID photo does not accept a barangay code at all", withoutId.status === 422 && !(await outcome(addr("plain"))).exists, `${withoutId.status}`);

await checkWhole();
await finish();
