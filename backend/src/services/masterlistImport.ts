/**
 * Importing the barangay masterlist from a CSV file: reading it, deciding what to do with every row, and saving.
 *
 * Nothing here merges, overwrites, reactivates or links an existing record. A row is added only when it is
 * clearly somebody new, or when a person has looked at it and said so. Everything is saved in one transaction,
 * and only if the plan is still exactly the one that was checked.
 *
 * Reasons and errors name rows, columns and record numbers, never what a cell holds: they end up in logs.
 */
import * as audit from "../repositories/auditRepository.ts";
import * as residents from "../repositories/residentRepository.ts";
import type { ComparableResident, ResidentWritableFields } from "../repositories/residentRepository.ts";
import type { TxClient } from "../database/transaction.ts";
import { inTurns } from "../utils/turns.ts";
import type { AuthenticatedUser } from "../types/models.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { ImportRefused, parseDelimited } from "../utils/delimitedText.ts";
import { compareKeys, comparisonNames, createNameIndex, formattedKey, type NameDifference } from "../utils/personName.ts";
import { OFFICIAL_RECORD_SOURCES } from "./residentMatchingService.ts";
import { validateNewResident } from "./residentService.ts";
import { assertAdminAuthority } from "./verificationService.ts";

export const REQUIRED_COLUMNS = ["first_name", "last_name", "address", "purok"] as const;
export const OPTIONAL_COLUMNS = ["middle_name", "suffix", "birthdate", "place_of_birth", "gender", "civil_status", "nationality", "occupation",
  "house_no", "contact_number", "height", "weight", "weight_unit", "educational_attainment", "resident_code", "masterlist_status"] as const;
export const MAX_BYTES = 10_000_000;
export const MAX_ROWS = 20_000;
export const BATCH_SIZE = 500;

// -- Reading the file --------------------------------------------------------------

export { ImportRefused };
export const parseCsv = (input: string): string[][] => parseDelimited(input);

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * A birthdate as YYYY-MM-DD, or why it cannot be used. Only formats with one possible meaning are accepted:
 * 01/02/1990 may be January 2 or February 1, so it is refused rather than guessed.
 */
export function readBirthdate(text: string): { date: string } | { problem: string } {
  const use = "Write it as YYYY-MM-DD.";
  let parts: [string, string, string] | null = null;
  const numeric = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text);
  const dayFirst = /^(\d{1,2})[\s-]+(\p{L}+)\.?[\s,-]+(\d{2}|\d{4})$/u.exec(text);
  const monthFirst = /^(\p{L}+)\.?[\s-]+(\d{1,2})[\s,-]+(\d{2}|\d{4})$/u.exec(text);
  if (numeric) parts = [numeric[1], numeric[3], numeric[4]];
  else if (dayFirst || monthFirst) {
    const [day, word, year] = dayFirst ? dayFirst.slice(1) : [monthFirst![2], monthFirst![1], monthFirst![3]];
    if (year.length === 2) return { problem: `The birthdate has a two-digit year. ${use}` };
    const month = MONTHS.findIndex((name) => name === word.toLowerCase() || name.slice(0, 3) === word.toLowerCase() || (name === "september" && word.toLowerCase() === "sept"));
    if (month >= 0) parts = [year, String(month + 1), day];
  }
  if (!parts) {
    if (/^\d{1,2}[-/. ]\d{1,2}[-/. ]\d{2,4}$/.test(text)) return { problem: `The birthdate is written with numbers only, so its day and month could be mixed up. ${use}` };
    if (/^\d{4,6}([.,]\d+)?$/.test(text)) return { problem: `The birthdate is a spreadsheet number or a year, not a date. ${use}` };
    return { problem: `The birthdate format is not supported. ${use}` };
  }
  const date = `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  const real = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== date) return { problem: `The birthdate is not a real date. ${use}` };
  if (date < "1900") return { problem: "The birthdate is before 1900. Check the year." };
  return { date };
}

export type ImportRow = {
  /** The row number the spreadsheet shows; the header is row 1. */
  row: number;
  values: ResidentWritableFields;
  status: string;
  names: string[];
  problems: string[];
  notes: string[];
};

const NAME_COLUMNS = ["first_name", "middle_name", "last_name", "suffix"];
/** "Ã‘" and the like: Ñ saved in one encoding and opened in another. */
const WRONG_ENCODING = /[ÃÂ][\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013-\u203A\u20AC\u2122]/u;

export function readImportFile(bytes: Uint8Array): ImportRow[] {
  if (bytes.length > MAX_BYTES) throw new ImportRefused(`The file is larger than ${MAX_BYTES / 1_000_000} MB.`);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new ImportRefused("This is an Excel or WPS workbook, not a CSV file. Save the sheet as CSV UTF-8 first.");
  let text: string;
  try {
    // Leaves out the byte-order mark that Excel writes.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ImportRefused("The file is not UTF-8, so letters like Ñ would be damaged. Save the sheet as CSV UTF-8 (Comma delimited).");
  }
  if (text.includes("\uFFFD")) throw new ImportRefused("The file has damaged letters (shown as \uFFFD). Export it again from the original sheet as CSV UTF-8.");
  return readImportText(text);
}

export function readImportText(text: string): ImportRow[] {
  const table = parseCsv(text);
  const blank = (cells: string[]) => cells.every((cell) => cell.trim() === "");
  if (table.length === 0 || blank(table[0])) throw new ImportRefused("Row 1 must hold the column names.");

  const known = new Set<string>([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
  const header = table[0].map((name) => formattedKey(name).replace(/[\s-]+/g, "_"));
  // Column numbers, not their text: without a header, row 1 is somebody's personal details.
  const numbers = (test: (name: string, index: number) => boolean) => header.flatMap((name, index) => (test(name, index) ? [index + 1] : [])).join(", ");
  if (!header.some((name) => known.has(name))) {
    const separator = [";", "\t", "|"].find((mark) => table[0].some((name) => name.includes(mark)));
    throw new ImportRefused(separator
      ? `The columns are separated by ${separator === "\t" ? "tabs" : `"${separator}"`}, not commas. Save the sheet as CSV UTF-8 (Comma delimited).`
      : "Row 1 has none of the expected column names. Use the header row of the template.");
  }
  const isEmptyColumn = (index: number) => header[index] === "" && table.every((cells) => (cells[index] ?? "").trim() === "");
  const unknown = numbers((name, index) => !known.has(name) && !isEmptyColumn(index));
  const repeated = numbers((name, index) => known.has(name) && header.indexOf(name) !== index);
  const missing = REQUIRED_COLUMNS.filter((name) => !header.includes(name));
  if (unknown || repeated || missing.length) {
    throw new ImportRefused([missing.length && `Missing columns: ${missing.join(", ")}.`, unknown && `Columns that are not allowed: number ${unknown}.`,
      repeated && `Columns that appear twice: number ${repeated}.`].filter(Boolean).join(" "));
  }

  const rows: ImportRow[] = [];
  for (let index = 1; index < table.length; index++) {
    if (!blank(table[index])) rows.push(readRow(index + 1, header, table[index]));
  }
  if (rows.length === 0) throw new ImportRefused("The file has a header but no residents.");
  if (rows.length > MAX_ROWS) throw new ImportRefused(`The file has more than ${MAX_ROWS.toLocaleString("en")} residents.`);
  return rows;
}

export type ResidentProblem = { column: string | null; message: string };
export type ReadResident = Omit<ImportRow, "row" | "problems" | "notes"> & { problems: ResidentProblem[]; notes: ResidentProblem[] };

function readRow(row: number, header: string[], cells: string[]): ImportRow {
  const { problems, notes, ...read } = readResident(header.map((column, index) => [column, cells[index] ?? ""]));
  const tooMany = cells.slice(header.length).some((cell) => cell.trim() !== "");
  return {
    row, ...read,
    problems: [...(tooMany ? ["The row has more cells than there are columns. Put text with a comma in quotation marks."] : []),
      ...problems.map(({ column, message }) => (column ? `${column}: ${message}` : message))],
    notes: notes.map(({ column, message }) => `${column} ${message}`),
  };
}

/** The rules for one resident, from [column, text] pairs. Used by the command-line importer and the admin website. */
export function readResident(cells: Iterable<[column: string, text: string]>): ReadResident {
  const problems: ResidentProblem[] = [];
  const notes: ResidentProblem[] = [];
  const payload: Record<string, unknown> = {};
  const wrong = (column: string | null, message: string) => problems.push({ column, message });
  for (const [column, cell] of cells) {
    const value = cell.trim();
    if (column === "" || value === "") continue;
    if (/^#(n\/a|name\?|ref!|value!|div\/0!|null!|num!|spill!|#+)$/i.test(value)) { wrong(column, "the spreadsheet shows an error here."); continue; }
    if (WRONG_ENCODING.test(value)) wrong(column, "letters like Ñ look damaged. Export the sheet again as CSV UTF-8.");
    if (NAME_COLUMNS.includes(column) && value.includes("?")) wrong(column, "has a question mark, often a lost Ñ. Correct it.");
    if (["middle_name", "suffix"].includes(column) && /^(n\/?\s?a|none|not applicable)\.?$/i.test(value)) wrong(column, "leave it blank when there is none.");
    if (["contact_number", "resident_code"].includes(column) && /^\d+([.,]\d+)?e\+\d+$/i.test(value)) wrong(column, "the spreadsheet shortened this number. Format the column as Text.");
    if (column === "contact_number" && /^9\d{9}$/.test(value)) notes.push({ column, message: "seems to have lost its first 0." });
    payload[column] = column === "masterlist_status" ? value.toLowerCase().replace(/[\s-]+/g, "_") : value;
  }
  if (typeof payload.birthdate === "string") {
    const read = readBirthdate(payload.birthdate);
    if ("date" in read) payload.birthdate = read.date;
    else { wrong(null, read.problem); delete payload.birthdate; }
  }
  const { values, errors, status } = validateNewResident(payload);
  for (const [column, message] of Object.entries(errors)) wrong(column, String(message));
  const names = comparisonNames(values as ResidentWritableFields);
  if (!names && !errors.first_name && !errors.last_name) wrong(null, "The first or last name has no letters.");
  return { values: values as ResidentWritableFields, status, names: names ?? [], problems, notes };
}

// -- Deciding ------------------------------------------------------------------------

/**
 * new: will be added. existing: on record already. duplicate: repeats an earlier row. review: a person must look
 * first, so it is not added. invalid: must be corrected; stops the whole import.
 */
export type RowResult = "new" | "existing" | "duplicate" | "review" | "invalid";
export type RowFlag = "resident_code" | "possible_match" | "birthdate" | "suffix" | "same_name" | "reconcile" | "linked_account" | "approved";
export type PlannedRow = {
  row: number;
  result: RowResult;
  flags: Set<RowFlag>;
  reasons: string[];
  /** Whether "I looked, it is another person" is enough. A repeated resident code must be corrected instead. */
  canApprove: boolean;
  rows: Set<number>;
  records: Set<number>;
};
export type ImportPlan = { rows: PlannedRow[]; toAdd: ImportRow[]; code: string };
export type PlanInput = {
  rows: ImportRow[];
  existing: ComparableResident[];
  /** Rows confirmed as other people. Refused when one of them does not need it, or may not have it. */
  approved?: Iterable<number>;
  /** The same decision, asked per row while somebody is still working on the list. Only asked where it is allowed. */
  confirmed?: (row: PlannedRow) => boolean;
  fileHash: string;
  /** How a row is named in the reasons, when "row 5" does not say enough. */
  rowName?: (row: number) => string;
};

type Person = { names: string[]; birthdate: string | null; code: string; place: string };
const text = (value: unknown) => (typeof value === "string" ? value : "");
function personOf(names: string[], from: ResidentWritableFields | ComparableResident): Person {
  return {
    names,
    birthdate: from.birthdate ?? null,
    code: formattedKey(text(from.resident_code)).replace(/\s+/g, ""),
    place: JSON.stringify([from.purok, from.address, from.house_no].map((value) => formattedKey(text(value)))),
  };
}

const FIELD_WORDS: Record<NameDifference["field"], string> = {
  first_name: "first name", middle_name: "middle name", last_name: "last name", suffix: "suffix", name: "order of the name parts",
};
type Relation =
  | { kind: "same" }
  | { kind: "review" | "note"; flag: RowFlag; why: string }
  | null;

/** What two people on paper are to each other. Never guesses: whatever is not clear is for a person to decide. */
function relate(a: Person, b: Person): Relation {
  const compared = compareKeys(a.names, b.names);
  const sameBirthdate = a.birthdate !== null && a.birthdate === b.birthdate;
  const otherBirthdate = a.birthdate !== null && b.birthdate !== null && a.birthdate !== b.birthdate;
  if (compared.outcome === "equivalent") {
    if (otherBirthdate) return { kind: "review", flag: "birthdate", why: "same name but a different birthdate" };
    if (a.code && b.code && a.code !== b.code) return { kind: "review", flag: "same_name", why: "same name but a different resident code" };
    if (sameBirthdate || (a.code && a.code === b.code)) return { kind: "same" };
    if (a.birthdate !== b.birthdate) return { kind: "review", flag: "same_name", why: "same name, and only one of them has a birthdate" };
    return a.place === b.place ? { kind: "same" } : { kind: "review", flag: "same_name", why: "same name, no birthdate, and a different address" };
  }
  const parts = compared.differences.map((d) => FIELD_WORDS[d.field]).join(", ");
  if (compared.outcome === "possible") {
    return otherBirthdate
      ? { kind: "note", flag: "possible_match", why: "similar name, but a different birthdate, so taken as another person" }
      : { kind: "review", flag: "possible_match", why: `similar name (compare the ${parts})${sameBirthdate ? " and the same birthdate" : ""}` };
  }
  if (!compared.same_first_and_last) return null;
  const suffix = compared.differences.some((d) => d.field === "suffix" && d.kind === "different");
  if (sameBirthdate) return { kind: "review", flag: suffix ? "suffix" : "possible_match", why: `same first name, last name and birthdate, but a different ${parts}` };
  return suffix ? { kind: "note", flag: "suffix", why: "same name with another suffix, so taken as another person" } : null;
}

const list = (items: (number | string)[], between = ", ") => (items.length > 5 ? `${items.slice(0, 5).join(between)} and ${items.length - 5} more` : items.join(between));

/**
 * Decides about every row. `approved` holds the rows an administrator looked at and confirmed as other people.
 * The code stands for the whole plan: the file, the approved rows and every decision, so a change in the file or
 * in the records it was compared with after the check gives another code.
 */
export function planImport(input: PlanInput): ImportPlan {
  const steps = planSteps(input);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}
/** The same, in short turns, so that a server keeps answering others. `unwanted` stops it, see inTurns(). */
export const planImportInTurns = (input: PlanInput, unwanted?: () => boolean): Promise<ImportPlan> => inTurns(planSteps(input), unwanted);

type OnRecord = { record: ComparableResident; person: Person; official: boolean };
type RecordIndex = { names: ReturnType<typeof createNameIndex<OnRecord>>; codes: Map<string, OnRecord[]> };
const push = <T>(map: Map<string, T[]>, key: string, value: T) => { const all = map.get(key); if (all) all.push(value); else map.set(key, [value]); };
/** While a list is being corrected, it is compared again and again with the same copy of the masterlist. */
const recordIndexes = new WeakMap<ComparableResident[], RecordIndex>();
function* indexRecords(existing: ComparableResident[]): Generator<undefined, RecordIndex> {
  const known = recordIndexes.get(existing);
  if (known) return known;
  const index: RecordIndex = { names: createNameIndex<OnRecord>(), codes: new Map() };
  for (const record of existing) {
    yield;
    const names = comparisonNames(record);
    const entry: OnRecord = { record, person: personOf(names ?? [], record), official: (OFFICIAL_RECORD_SOURCES as readonly string[]).includes(record.record_source) };
    if (names) index.names.add(names, entry);
    if (entry.person.code) push(index.codes, entry.person.code, entry);
  }
  recordIndexes.set(existing, index);
  return index;
}

/** A row that was not corrected meets the same records again. */
type Alike = { other: OnRecord; relation: Relation }[];
const alikeRecords = new WeakMap<ImportRow, { existing: ComparableResident[]; alike: Alike }>();
function recordsLike(source: ImportRow, person: Person, existing: ComparableResident[], index: RecordIndex["names"]): Alike {
  const known = alikeRecords.get(source);
  if (known?.existing === existing) return known.alike;
  const alike = [...index.find(person.names)].flatMap((other) => { const relation = relate(person, other.person); return relation ? [{ other, relation }] : []; });
  alikeRecords.set(source, { existing, alike });
  return alike;
}

function* planSteps(input: PlanInput): Generator<undefined, ImportPlan> {
  const approved = new Set(input.approved ?? []);
  type OnFile = { source: ImportRow; person: Person; planned: PlannedRow; found: Map<string, { flag: RowFlag; numbers: number[] }> };
  const { names: recordIndex, codes: recordCodes } = yield* indexRecords(input.existing);
  const nameRows = (numbers: number[]) => (input.rowName ? list(numbers.map(input.rowName), "; ") : `row ${list(numbers)}`);

  const fileIndex = createNameIndex<OnFile>();
  const fileCodes = new Map<string, OnFile[]>();
  /** Notes that a row needs a look, once per reason, however many rows or records share it. */
  const mark = (entry: OnFile, target: "row" | "record", number: number, relation: { kind: string; flag: RowFlag; why: string }) => {
    entry.planned.flags.add(relation.flag);
    (target === "row" ? entry.planned.rows : entry.planned.records).add(number);
    const key = `${relation.why}|${target}`;
    const known = entry.found.get(key);
    if (!known) entry.found.set(key, { flag: relation.flag, numbers: [number] });
    else if (!known.numbers.includes(number)) known.numbers.push(number);
    if (relation.kind === "review" && entry.planned.result === "new") entry.planned.result = "review";
  };
  const REPEATED_CODE = { kind: "review", flag: "resident_code" as const, why: "the resident code is also used by someone else" };

  const entries = input.rows.map((source): OnFile => {
    const planned: PlannedRow = { row: source.row, result: source.problems.length ? "invalid" : "new", flags: new Set(), reasons: [...source.problems], canApprove: true, rows: new Set(), records: new Set() };
    return { source, planned, found: new Map(), person: personOf(source.names, source.values) };
  });

  for (const entry of entries) {
    yield;
    const { person, planned } = entry;
    if (planned.result === "invalid") continue;

    // Against the earlier rows of the file.
    const alike = [...fileIndex.find(person.names)].map((other) => ({ other, relation: relate(person, other.person) }));
    const first = alike.find(({ relation }) => relation?.kind === "same")?.other;
    if (first) {
      planned.result = "duplicate";
      planned.rows.add(first.planned.row);
      planned.reasons.push(`Repeats ${nameRows([first.planned.row])}.`);
      continue;
    }
    for (const { other, relation } of alike) {
      if (!relation || relation.kind === "same") continue;
      mark(entry, "row", other.planned.row, relation);
      mark(other, "row", planned.row, relation);
    }
    for (const other of (person.code && fileCodes.get(person.code)) || []) {
      mark(entry, "row", other.planned.row, REPEATED_CODE);
      mark(other, "row", planned.row, REPEATED_CODE);
    }
    fileIndex.add(person.names, entry);
    if (person.code) push(fileCodes, person.code, entry);
  }

  for (const entry of entries) {
    yield;
    const { person, planned, source } = entry;
    if (planned.result === "invalid" || planned.result === "duplicate") continue;

    // Against everyone on record: active, inactive, moved out, deceased, and approved outside the masterlist.
    const alike = recordsLike(source, person, input.existing, recordIndex);
    const sharing = ((person.code && recordCodes.get(person.code)) || []).filter((other) => relate(person, other.person)?.kind !== "same");
    const same = alike.filter(({ relation }) => relation?.kind === "same").map(({ other }) => other);
    const official = same.find((other) => other.official);
    if (official && sharing.length === 0) {
      const { record } = official;
      planned.result = "existing";
      planned.records.add(record.id);
      planned.flags.clear();
      entry.found.clear();
      planned.reasons.push(`Already on the masterlist as record ${record.id}. Nothing is changed.`);
      if (record.user_id !== null) { planned.flags.add("linked_account"); planned.reasons.push("That record is linked to an account."); }
      if (record.masterlist_status !== source.status) planned.reasons.push(`That record is ${record.masterlist_status.replaceAll("_", " ")}, the file says ${source.status.replaceAll("_", " ")}. Change it in the admin website if needed.`);
      continue;
    }
    for (const other of same) {
      if (other.record.user_id !== null) planned.flags.add("linked_account");
      if (other.official) { mark(entry, "record", other.record.id, { kind: "review", flag: "same_name", why: "already on the masterlist" }); planned.canApprove = false; continue; }
      mark(entry, "record", other.record.id, { kind: "review", flag: "reconcile", why: "the same person was approved as \"Not on the masterlist\"" });
      planned.canApprove = false;
    }
    for (const { other, relation } of alike) {
      if (!relation || relation.kind === "same") continue;
      mark(entry, "record", other.record.id, relation);
      if (!other.official && relation.kind === "review") {
        planned.flags.add("reconcile");
        mark(entry, "record", other.record.id, { kind: "review", flag: "reconcile", why: "may be a person approved as \"Not on the masterlist\"" });
      }
      if (other.record.user_id !== null && relation.kind === "review") planned.flags.add("linked_account");
    }
    for (const other of sharing) mark(entry, "record", other.record.id, REPEATED_CODE);
  }

  for (const { planned, found } of entries) {
    for (const [key, { numbers }] of found) {
      const [why, target] = key.split("|");
      planned.reasons.push(`${why.charAt(0).toUpperCase()}${why.slice(1)}: ${target === "row" ? nameRows(numbers) : `record ${list(numbers)}`}.`);
    }
    if (planned.flags.has("resident_code")) planned.canApprove = false;
    if (planned.flags.has("linked_account") && planned.result === "review") planned.reasons.push("A record listed here is linked to an account.");
    const confirmed = planned.result === "review" && planned.canApprove && input.confirmed?.(planned);
    if (!approved.has(planned.row) && !confirmed) continue;
    approved.delete(planned.row);
    if (planned.result !== "review") throw new ImportRefused(`Row ${planned.row} does not need your approval (${planned.result}). Take it out of --add-rows.`);
    if (!planned.canApprove) throw new ImportRefused(`Row ${planned.row} cannot be approved: ${planned.reasons.join(" ")} Correct the file, or leave the row out.`);
    planned.result = "new";
    planned.flags.add("approved");
    planned.reasons.push("An administrator confirmed that this is another person.");
  }
  if (approved.size) throw new ImportRefused(`--add-rows names rows that are not in the file: ${list([...approved])}.`);

  const adding = new Set(entries.filter(({ planned }) => planned.result === "new").map(({ planned }) => planned.row));
  const rows = entries.map(({ planned, source }) => { planned.reasons.push(...source.notes); return planned; });
  // With what the records say: a decision made while comparing with a record does not outlive a change in it.
  const onRecord = new Map(input.existing.map((record) => [record.id, record]));
  const code = sha256Hex(JSON.stringify([input.fileHash, rows.map((r) => [r.row, r.result, r.flags.has("approved"), [...r.records].sort((a, b) => a - b).map((id) => onRecord.get(id))])])).slice(0, 8).toUpperCase();
  return { rows, toAdd: input.rows.filter((source) => adding.has(source.row)), code };
}

// -- Reporting -------------------------------------------------------------------------

export function summarize(plan: ImportPlan): [label: string, count: number][] {
  const count = (test: (row: PlannedRow) => boolean) => plan.rows.filter(test).length;
  const flagged = (flag: RowFlag) => count((row) => row.result === "review" && row.flags.has(flag));
  return [
    ["Rows in the file", plan.rows.length],
    ["New residents, nothing to check", count((row) => row.result === "new" && !row.flags.has("approved"))],
    ["New residents you confirmed with --add-rows", count((row) => row.flags.has("approved"))],
    ["WILL BE ADDED", plan.toAdd.length],
    ["Already on the masterlist (skipped)", count((row) => row.result === "existing")],
    ["Repeated rows in the file (skipped)", count((row) => row.result === "duplicate")],
    ["NEED YOUR REVIEW (not added)", count((row) => row.result === "review")],
    ["  repeated resident code", flagged("resident_code")],
    ["  same name, different birthdate", flagged("birthdate")],
    ["  same name, not enough to tell", flagged("same_name")],
    ["  similar name", flagged("possible_match")],
    ["  same birthdate, different suffix", flagged("suffix")],
    ["  approved before as \"Not on the masterlist\"", flagged("reconcile")],
    ["  a listed record has an account", flagged("linked_account")],
    ["INVALID (must be corrected)", count((row) => row.result === "invalid")],
  ];
}

const RESULT_WORDS: Record<RowResult, string> = { new: "will be added", existing: "already on the masterlist", duplicate: "repeated row", review: "needs your review", invalid: "invalid" };

/** Every row that is not simply new, or that has something to say, most urgent first. */
export function attention(plan: ImportPlan): PlannedRow[] {
  const order: RowResult[] = ["invalid", "review", "new", "duplicate", "existing"];
  return plan.rows.filter((row) => row.reasons.length > 0).sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result) || a.row - b.row);
}
export const describeRow = (row: PlannedRow): string => `row ${row.row}, ${RESULT_WORDS[row.result]}: ${row.reasons.join(" ")}`;

/** The full report as CSV, for Excel. Row and record numbers only, no names. */
export function reportCsv(plan: ImportPlan): string {
  const cell = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
  const lines = attention(plan).map((row) => [row.row, RESULT_WORDS[row.result], row.result !== "review" ? "" : row.canApprove ? "yes, if it is another person" : "no", row.reasons.join(" "),
    [...row.rows].join(" "), [...row.records].join(" ")]);
  return `\uFEFF${[...summarize(plan).map(([label, count]) => [label.trim(), count]), [], ["Row", "Result", "Can be added with --add-rows", "Why", "Other rows", "Record numbers"], ...lines]
    .map((cells) => cells.map(cell).join(",")).join("\r\n")}\r\n`;
}

/** "4,7,20-35" */
export function readRowList(value: string): number[] {
  const rows = value.split(",").map((part) => part.trim()).filter(Boolean).flatMap((part) => {
    const range = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(part);
    const [from, to] = range ? [Number(range[1]), Number(range[2] ?? range[1])] : [1, 0];
    if (from > to || to - from >= MAX_ROWS) throw new ImportRefused("--add-rows needs row numbers like 4,7,20-35.");
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
  });
  return [...new Set(rows)];
}

// -- Saving -----------------------------------------------------------------------------

export type ImportOutcome = { added: number; plan: ImportPlan };
/** An import with this reference was saved before, for example just before the connection was lost. */
export class AlreadyImported extends Error {}

/**
 * Saves the import. Runs inside ONE transaction given by the caller: every error thrown here must undo it all.
 *
 * The masterlist is locked against other writers first (reading goes on), then compared again. If the result is
 * not the plan that was checked, nothing is written.
 */
export async function saveImport(client: TxClient, input: {
  actor: AuthenticatedUser;
  rows: ImportRow[];
  approved?: number[];
  fileHash: string;
  code: string;
  onProgress?: (done: number, total: number) => void;
  /** Names this import in the audit trail. The same reference is never saved twice. */
  reference?: string;
  /** More facts for the audit trail. Never names or other details of residents. */
  details?: Record<string, number | string>;
}): Promise<ImportOutcome> {
  await client.query("SET LOCAL lock_timeout = '10s'");
  // The administrator before the table: the order every other masterlist change uses, so two cannot deadlock.
  await assertAdminAuthority(client, input.actor);
  await client.query("LOCK TABLE residents IN SHARE ROW EXCLUSIVE MODE");

  if (input.reference && await audit.findImport(input.reference, client)) throw new AlreadyImported();
  const plan = await planImportInTurns({ rows: input.rows, existing: await residents.listForComparison(client), approved: input.approved, fileHash: input.fileHash });
  if (plan.rows.some((row) => row.result === "invalid")) throw new ImportRefused("The file has invalid rows. Nothing was imported.");
  if (plan.code !== input.code) throw new ImportRefused("The file, the approved rows or the masterlist changed since that check. Nothing was imported. Check again and use the new code.");

  const ids: number[] = [];
  for (let start = 0; start < plan.toAdd.length; start += BATCH_SIZE) {
    const batch = plan.toAdd.slice(start, start + BATCH_SIZE);
    const added = await residents.createResidents(client, batch.map((row) => ({ ...row.values, masterlist_status: row.status })));
    if (added.length !== batch.length) throw new Error("The database did not confirm every resident.");
    ids.push(...added);
    input.onProgress?.(ids.length, plan.toAdd.length);
  }
  if (ids.length > 0) {
    ids.sort((a, b) => a - b);
    const count = (result: RowResult) => plan.rows.filter((row) => row.result === result).length;
    await audit.recordAudit(client, "masterlist_imported", input.actor.id, null, {
      rows: plan.rows.length, created: ids.length, existing: count("existing"), repeated: count("duplicate"), left_for_review: count("review"),
      confirmed_as_other_people: input.approved ?? [], file_sha256_prefix: input.fileHash.slice(0, 16), check_code: plan.code, record_ids: idRanges(ids),
      ...(input.reference ? { reference: input.reference } : {}), ...input.details,
    });
  }
  return { added: ids.length, plan };
}

/** [[4, 9], [12, 12]]: which records an import added, short enough for the audit trail. */
export function idRanges(sorted: number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const id of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === id - 1) last[1] = id; else ranges.push([id, id]);
  }
  return ranges;
}
