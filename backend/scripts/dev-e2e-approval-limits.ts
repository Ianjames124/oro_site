// Barangay codes on a shared connection, and guessing: real PostgreSQL, real endpoints, made-up people only.
// See dev-e2e-approval-network.ts for busy registration days and forged addresses.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-approval-limits.ts
import { randomBytes } from "node:crypto";
import { addr, ageGeneralLimits, check, codes, codeState, expectApproved, expectPending, finish, issue, localApp, makeAdmin, outcome, pool, prepare, record, register, residentRow, tag, together, type Answer, type Registration } from "./lib/e2eApproval.ts";

const admin = await makeAdmin("admin");
const last = (name: string) => `${name} ${tag}`, BORN = "1991-06-07";
const connection = () => randomBytes(16).toString("hex");
const wrong = () => codes.formatCode(codes.generateCode());
const tooMany = (a: Answer, where: RegExp) => a.status === 429 && where.test(a.message) && /Wait 15 minutes/.test(a.message) && /clear the barangay code/.test(a.message);
const counted = async () => (await pool.query("SELECT count(*)::int AS n FROM rate_limit_events WHERE scope = 'register:code'")).rows[0].n as number;
const seen = (answers: Answer[]) => `${answers.filter((a) => a.status === 201).length} waiting for staff, ${answers.filter((a) => a.status === 429).length} refused`;
const FIRST = ["Alma", "Belen", "Celia", "Delia", "Elvira", "Flora", "Gloria", "Helen"];

// ===== One barangay Wi-Fi ==========================================================
const wifi = connection(), before = await counted();
const family = await together(FIRST.map((first) => async () => { const p = { first, last: last("Wifi"), birthdate: BORN }, id = await record(p); return { p, id, code: await issue(admin, id), email: addr("wifi" + first.toLowerCase()) }; }));
const answers = await together(family.map((f) => () => register({ ...f.p, email: f.email, code: f.code, peer: wifi })));
await together(family.map((f, i) => () => expectApproved("shared Wi-Fi", `resident ${i + 1} of 8 on one connection`, answers[i], f.email, f.id, f.code)));
check("shared Wi-Fi", "eight valid codes use up none of the tries", (await counted()) === before, `${(await counted()) - before} counted`);

// ===== Five wrong codes for one mailbox =================================================
const box = (n: number) => addr("mailbox").replace("@", n ? `+${n}@` : "@");
const p5 = { first: "Hulaan", last: last("Bautista"), birthdate: BORN }, r5 = await record(p5), c5 = await issue(admin, r5);
const five = await together([0, 1, 2, 3, 4].map((n) => () => register({ ...p5, first: `Hulaan${"abcde"[n]}`, email: box(n), code: wrong() })));
check("mailbox", "five wrong codes: each waits for staff like any registration", five.every((a) => a.status === 201 && a.data?.auto_approved === false), seen(five));
const sixth = await register({ ...p5, first: "Iba", birthdate: "1960-01-01", email: box(6), code: wrong() });
check("mailbox", "the sixth is refused with an explanation, although the connection, session, name, birthdate and “+tag” are new; no account", tooMany(sixth, /with this email address/) && !(await outcome(box(6))).exists, `${sixth.status} "${sixth.message}"`);
const correct = await register({ ...p5, email: box(7), code: c5 });
check("mailbox", "even the right code is refused then, with the same explanation and without using it", tooMany(correct, /with this email address/) && (await codeState(c5)).state === "unused" && (await residentRow(r5)).user_id === null, `${correct.status}, code ${(await codeState(c5)).state}`);
await expectPending("mailbox", "registering without a code still works for that mailbox", await register({ ...p5, email: box(8) }), box(8));
await expectApproved("mailbox", "and another mailbox can use the right code", await register({ ...p5, email: addr("othermailbox"), code: c5 }), addr("othermailbox"), r5, c5);

// ===== Fifteen wrong codes from one connection ==============================================
const shared = connection(), near = { first: "Kapitbahay", last: last("Santos"), birthdate: BORN }, rNear = await record(near), cNear = await issue(admin, rNear);
const guess = (n: number, over: Partial<Registration> = {}) => prepare({ first: `Manghuhula${"abcdefghijklmnopqrstuvwxyz"[n]}`, last: last("Marami"), birthdate: `19${50 + n}-01-01`, email: addr(`guess${n}`), code: wrong(), peer: shared, ...over });
const ten = await together([...Array(10).keys()].map((n) => async () => (await guess(n))()));
await expectApproved("connection", "after ten wrong codes a neighbour's right one still works", await register({ ...near, email: addr("neighbour"), code: cNear, peer: shared }), addr("neighbour"), rNear, cNear);
await ageGeneralLimits(); // only the general limit on registrations; wrong codes stay counted
const ready = await together([...Array(9).keys()].map((n) => () => guess(10 + n)));
const rush = await Promise.all(ready.map((send) => send()));
check("connection", "nine more at the same moment: only five get through, never more than fifteen", ten.every((a) => a.status === 201) && rush.filter((a) => a.status === 201).length === 5 && rush.filter((a) => tooMany(a, /from this internet connection/) && /mobile data/.test(a.message)).length === 4, `${seen([...ten, ...rush])}; "${rush.find((a) => a.status === 429)?.message}"`);
const late = { first: "Huli", last: last("Santos"), birthdate: BORN }, rLate = await record(late), cLate = await issue(admin, rLate);
let place = shared; // the resident's phone, first on the shared Wi-Fi
const press = await prepare({ ...late, email: addr("late"), code: cLate, send: async (path, init) => localApp.request(path, init, { trustedPeer: place }) });
const blocked = await press();
check("connection", "a right code from there is then refused with an explanation; it is not used and not silently sent to staff", tooMany(blocked, /from this internet connection/) && (await codeState(cLate)).state === "unused" && !(await outcome(addr("late"))).exists, `${blocked.status}, code ${(await codeState(cLate)).state}`);
await expectPending("connection", "registering without a code still works from there", await register({ first: "Walang", last: last("Kodigo"), birthdate: BORN, email: addr("nocode"), peer: shared }), addr("nocode"));
place = connection();
await expectApproved("connection", "switching to mobile data and pressing the button again works, without a new email code", await press(), addr("late"), rLate, cLate);

// ===== Somebody holds another person's code ================================================
const owner = { first: "Totoo", last: last("Mayari"), birthdate: BORN }, rOwner = await record(owner), cOwner = await issue(admin, rOwner);
const tries = await together([1, 2, 3, 4, 5].map((n) => () => register({ ...owner, birthdate: `1980-01-0${n}`, email: addr("finder" + n), code: cOwner })));
check("found code", "five wrong birthdates, each from a new mailbox and connection, wait for staff and do not say why", tries.every((a) => a.status === 201 && a.data?.auto_approved === false && !/birth/i.test(a.message)), seen(tries));
await expectPending("found code", "then even the right birthdate does not work with that code", await register({ ...owner, email: addr("finder6"), code: cOwner }), addr("finder6"), { code: cOwner, reason: "too_many_wrong_details_with_this_code" });
const again = await admin.call(`/admin/residents/${rOwner}/verification-code`, { id_checked_in_person: true, replace: true }), cAgain = again.data?.code as string;
await expectApproved("found code", "the real resident gets a new code from the office and is approved", await register({ ...owner, email: addr("realowner"), code: cAgain }), addr("realowner"), rOwner, cAgain);
check("found code", "the old code is cancelled", (await codeState(cOwner)).state === "cancelled", (await codeState(cOwner)).state);

await finish();
