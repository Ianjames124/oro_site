// Approval by an administrator, what residents are told, which services open, and privacy between residents:
// real PostgreSQL, real endpoints, made-up people only.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-approval-manual.ts
import { randomBytes } from "node:crypto";
import { addr, check, checkWhole, client, finish, issue, makeAdmin, outcome, pool, record, register, residentRow, signIn, tag, together, type Admin, type Answer, type Person } from "./lib/e2eApproval.ts";

const admin = await makeAdmin("admin");
const last = (name: string) => `${name} ${tag}`, BORN = "1988-08-08";
const residentCode = "T-" + randomBytes(5).toString("hex").toUpperCase();
async function applicant(label: string, p: Person) {
  const email = addr(label), answer = await register({ ...p, email });
  if (answer.status !== 201) throw new Error(`${label}: ${answer.status} ${answer.message}`);
  const { rows: [row] } = await pool.query("SELECT l.id AS log, u.id AS user FROM users u JOIN face_verification_logs l ON l.user_id = u.id WHERE u.email = $1", [email]);
  return { p, email, log: row.log as number, user: row.user as number };
}
type Applicant = Awaited<ReturnType<typeof applicant>>;
const approve = (a: Applicant, body: object, by: Pick<Admin, "call"> = admin, status = "pending") => by.call("/face/review/approve", { verification_log_id: a.log, expected_status: status, ...body });
const audits = async (type: string, user: number) => (await pool.query("SELECT actor_user_id AS actor, metadata_json AS data FROM admin_action_audit_logs WHERE action_type = $1 AND target_user_id = $2", [type, user])).rows as { actor: number; data: any }[];
const count = async (lastName: string) => (await pool.query("SELECT count(*)::int AS n FROM residents WHERE last_name = $1", [lastName])).rows[0].n as number;
/** The refusal, and that nothing at all happened to the applicant. */
async function refused(what: string, a: Applicant, answer: Answer, status: number) {
  const o = await outcome(a.email);
  check("refused", `${what}: ${status}, the applicant still waits`, answer.status === status && o.status === "pending" && o.residentId === null && !o.open && o.log.verification_status === "pending" && (await audits("verification_approved", a.user)).length === 0, `${answer.status} "${answer.message}"; ${o.status}`);
}
async function approved(what: string, a: Applicant, answer: Answer, residentId: number, method: string) {
  const o = await outcome(a.email), written = await audits("verification_approved", a.user);
  check("approved", `${what}: verified, linked, services open, told once, one audit entry by the right administrator`, answer.status === 200 && o.status === "verified" && o.residentId === residentId && o.open
    && o.notices.filter((t) => t === "Identity verification approved").length === 1 && o.emails.filter((t) => t === "verification_approved").length === 1
    && written.length === 1 && written[0].actor === admin.id && written[0].data.resident_id === residentId && written[0].data.link_method === method, `${answer.status}; ${o.status}, record ${o.residentId}, services ${o.services}; ${o.notices.join(", ")}; audit ${written.map((w) => w.data.link_method).join()}`);
  return { o, data: written[0]?.data };
}

// ===== Looking for the record =========================================================
const rosa = { first: "ROSA MARÍA", middle: "Cruz", last: last("IBAÑEZ"), birthdate: BORN }, rRosa = await record(rosa, { code: residentCode });
const typed = { first: "Rosa María", middle: "Cruz", last: last("Ibañez"), birthdate: BORN }, aRosa = await applicant("rosa", typed);
const find = async (a: Applicant, search: string, by: Pick<Admin, "call"> = admin) => by.call(`/face/review/records?verification_log_id=${a.log}&search=${encodeURIComponent(search)}`);
for (const [what, search] of [["mixed case", `rosa maría ${last("ibañez").toLowerCase()}`], ["without accents", `Rosa Maria ${last("Ibanez")}`], ["extra spaces", `  rosa   ${tag} `], ["resident code", residentCode.toLowerCase()]]) {
  const found = await find(aRosa, search), row = found.data?.records?.find((r: any) => r.id === rRosa);
  check("search", `finds the official record: ${what}`, found.status === 200 && row?.official === true && row.match === "same" && row.cannot_link_reason === null && row.first_name === rosa.first, `${found.status}, ${found.data?.records?.length} found, ${row?.match}`);
}
const none = await find(aRosa, "Zzz Qqq " + tag);
check("search", "says when nobody is found", none.status === 200 && none.data.records.length === 0, `${none.data?.records?.length} found`);

// ===== Who may decide ================================================================
await refused("no choice made", aRosa, await approve(aRosa, {}), 422);
await refused("two choices made", aRosa, await approve(aRosa, { resident_id: rRosa, create_resident: true }), 422);
const pendingResident = (await signIn(aRosa.email)).c, visitor = client(); await visitor.boot();
await refused("the applicant approves their own account", aRosa, await approve(aRosa, { resident_id: rRosa }, pendingResident), 403);
await refused("somebody who is not signed in", aRosa, await approve(aRosa, { resident_id: rRosa }, visitor), 401);
const okRosa = await approved("the official record found by search", aRosa, await approve(aRosa, { resident_id: rRosa }), rRosa, "staff_selected");
check("approved", "the official name keeps its capitals", (await residentRow(rRosa)).first_name === rosa.first && okRosa.data.differences_confirmed === undefined, "unchanged");
const again = await approve(aRosa, { resident_id: rRosa });
check("refused", "a case that was decided cannot be decided again", again.status === 409 && (await audits("verification_approved", aRosa.user)).length === 1, `${again.status} "${again.message}"`);

// ===== Records that cannot be given away ===================================================
const lito = { first: "Lito", last: last("Ramos"), birthdate: BORN }, aLito = await applicant("lito", lito);
const rosaSession = (await signIn(aRosa.email)).c;
await refused("an approved resident tries to approve somebody", aLito, await approve(aLito, { create_resident: true }, rosaSession), 403);
const [inactive, unofficial] = [await record(lito, { status: "inactive" }), await record(lito, { source: "registration" })];
await refused("a record of another account", aLito, await approve(aLito, { resident_id: rRosa, differences_confirmed: true }), 409);
await refused("an inactive record", aLito, await approve(aLito, { resident_id: inactive }), 409);
await refused("an unofficial record", aLito, await approve(aLito, { resident_id: unofficial }), 409);
await refused("a record that does not exist", aLito, await approve(aLito, { resident_id: 2_000_000_000 }), 409);
await refused("the case changed since it was opened", aLito, await approve(aLito, { create_resident: true }, admin, "under_review"), 409);
const shownLito = await admin.call(`/face/detail/${aLito.log}`), reasons = (id: number) => shownLito.data.candidates.find((r: any) => r.id === id)?.cannot_link_reason;
check("search", "the window shows both records and why neither can be chosen", /not active/.test(reasons(inactive)) && /not an official/.test(reasons(unofficial)), `${reasons(inactive)} / ${reasons(unofficial)}`);
const toCompare = await approve(aLito, { create_resident: true }), ids = [...(toCompare.data?.records_to_compare ?? toCompare.data?.errors?.records_to_compare ?? [])].sort();
await refused("“Not on the masterlist” although records with this name exist", aLito, toCompare, 409);
check("duplicates", "the answer names the records to compare first", ids.join() === [inactive, unofficial].sort().join(), ids.join());
await refused("only one of the two was compared", aLito, await approve(aLito, { create_resident: true, other_people: [inactive] }), 409);
check("duplicates", "no record was made by any of these tries", (await count(lito.last)) === 2, `${await count(lito.last)} records`);
const answer = await approve(aLito, { create_resident: true, other_people: [inactive, unofficial] }), made = (await outcome(aLito.email)).residentId!;
const okLito = await approved("“Not on the masterlist” after both were compared", aLito, answer, made, "not_on_masterlist"), rowLito = await residentRow(made);
check("duplicates", "exactly one new record, marked as not official, and who was compared is on record", (await count(lito.last)) === 3 && rowLito.record_source === "registration" && rowLito.resident_code === null && [...okLito.data.confirmed_as_other_people].sort().join() === [inactive, unofficial].sort().join(), `${rowLito.record_source}; compared ${okLito.data.confirmed_as_other_people}`);

// ===== Differences between what was typed and the record ========================================
for (const [label, official, input, field] of [
  ["birthdate", { first: "Nena", last: last("Uno"), birthdate: "1970-01-01" }, { birthdate: BORN }, "birthdate"],
  ["suffix", { first: "Mario", last: last("Dos"), suffix: "Sr.", birthdate: BORN }, { suffix: "Jr." }, "suffix"],
  ["middle name", { first: "Lina", middle: "Reyes", last: last("Tres"), birthdate: BORN }, { middle: undefined }, "middle_name"],
  ["short first name", { first: "Maria Fe", last: last("Kwatro"), birthdate: BORN }, { first: "Ma. Fe" }, "first_name"],
] as [string, Person, Partial<Person>, string][]) {
  const id = await record(official), a = await applicant("diff" + label.replace(/ /g, ""), { ...official, ...input });
  await refused(`another ${label}, not confirmed`, a, await approve(a, { resident_id: id }), 422);
  const ok = await approved(`another ${label}, confirmed as the same person`, a, await approve(a, { resident_id: id, differences_confirmed: true }), id, "staff_selected");
  check("approved", `the audit says which part differed: ${label}`, ok.data.differences_confirmed?.includes(field), String(ok.data.differences_confirmed));
}

// ===== Waiting and refusing ==============================================================
const tino = await applicant("tino", { first: "Tino", last: last("Lima"), birthdate: BORN });
const begun = await admin.call("/face/review/begin", { verification_log_id: tino.log }), waiting = await outcome(tino.email);
check("waiting", "a case kept under review stays closed", begun.status === 200 && waiting.status === "pending" && !waiting.open && waiting.log.verification_status === "under_review" && waiting.residentId === null, `${begun.status}; ${waiting.log.verification_status}; services ${waiting.services}`);
const noReason = await admin.call("/face/review/reject", { verification_log_id: tino.log, expected_status: "under_review", reason: " " });
check("rejected", "a rejection needs a reason", noReason.status === 422 && (await outcome(tino.email)).status === "pending", String(noReason.status));
const no = await admin.call("/face/review/reject", { verification_log_id: tino.log, expected_status: "under_review", reason: "Made-up reason." }), rejected = await outcome(tino.email), wrote = await audits("verification_rejected", tino.user);
check("rejected", "rejected: no record, services closed, told once with the reason, one audit entry", no.status === 200 && rejected.status === "rejected" && rejected.residentId === null && !rejected.open && rejected.services.split("/").every((s) => s === "401" || s === "403") && !rejected.notices.includes("Identity verification approved") && rejected.emails.join() === "verification_rejected" && wrote.length === 1 && wrote[0].actor === admin.id && wrote[0].data.reason === "Made-up reason.", `${no.status}; ${rejected.status}; services ${rejected.services}; ${rejected.emails.join()}`);
const afterwards = await approve(tino, { create_resident: true }, admin, "under_review");
check("rejected", "a rejected case cannot be approved afterwards", afterwards.status === 409 && (await outcome(tino.email)).status === "rejected", String(afterwards.status));

// ===== Services and privacy ===============================================================
const vera = { first: "Vera", last: last("Pribado"), birthdate: BORN }, rVera = await record(vera), cVera = await issue(admin, rVera);
await register({ ...vera, email: addr("vera"), code: cVera });
const A = { user: (await outcome(addr("vera"))).id, c: (await signIn(addr("vera"))).c }, B = { user: aRosa.user, c: rosaSession }, W = await applicant("waits", { first: "Wala", last: last("Pa"), birthdate: BORN }), waits = (await signIn(W.email)).c;
const type = (await pool.query("SELECT name FROM document_types WHERE name = 'Barangay Certification'")).rows[0].name as string;
const document = await A.c.call("/document/create", { document_type: type, purpose_code: "proof_of_residency" }), complaint = await A.c.call("/complaint/create", { category: "Noise", complaint_text: "Made-up complaint." });
check("services", "a resident approved by a code can ask for a document and file a complaint", document.status === 201 && complaint.status === 201, `${document.status}, ${complaint.status}`);
const manualDocument = await B.c.call("/document/create", { document_type: type, purpose_code: "proof_of_residency" });
check("services", "so can one approved by staff", manualDocument.status === 201, String(manualDocument.status));
const no1 = await waits.call("/document/create", { document_type: type, purpose_code: "proof_of_residency" }), no2 = await waits.call("/complaint/create", { category: "Noise", complaint_text: "Made-up complaint." }), no3 = await waits.call("/appointment/create", {});
check("services", "one who still waits cannot ask for documents, complaints or appointments", [no1, no2, no3].every((r) => r.status === 403), [no1, no2, no3].map((r) => r.status).join("/"));
const one = async (sql: string) => (await pool.query(sql, [A.user])).rows[0]?.id as number;
const documentId = await one("SELECT id FROM document_requests WHERE user_id = $1"), complaintId = await one("SELECT id FROM complaints WHERE user_id = $1"), noticeId = await one("SELECT id FROM user_notifications WHERE user_id = $1 ORDER BY id"), logId = await one("SELECT id FROM face_verification_logs WHERE user_id = $1");
for (const [what, path, own] of [
  ["profile", `/resident/profile/${A.user}`, 200], ["verification status", `/verification/status/${A.user}`, 200], ["verification history", `/verification/timeline/${A.user}`, 200], ["document requests", `/document/user/${A.user}`, 200], ["one document request", `/document/${documentId}`, 200],
  ["appointments", `/appointment/user/${A.user}`, 200], ["complaints", `/complaint/user/${A.user}`, 200], ["one complaint", `/complaint/mine/${complaintId}`, 200], ["one notification", `/notifications/my/${noticeId}`, 200],
  ["ID photo", `/face/id-image/${logId}`, 403], ["case", `/face/detail/${logId}`, 403], ["masterlist record", `/resident/${rVera}`, 403], ["masterlist search", `/face/review/records?verification_log_id=${logId}&search=${tag}`, 403], ["masterlist", "/residents", 403],
] as const) {
  const [mine, theirs, anonymous] = await together([() => A.c.call(path), () => B.c.call(path), () => visitor.call(path)]);
  const leaked = JSON.stringify(theirs.data ?? "").includes("Vera");
  check("privacy", own === 200 ? `${what}: the resident sees it, another resident and a visitor do not` : `${what}: for staff only`, mine.status === own && [403, 404].includes(theirs.status) && anonymous.status === 401 && !leaked, `own ${mine.status}, other resident ${theirs.status}, visitor ${anonymous.status}`);
}
const photo = await admin.call(`/face/id-image/${logId}`);
check("privacy", "an administrator can see the ID photo", photo.status === 200, String(photo.status));
await checkWhole();
await finish();
