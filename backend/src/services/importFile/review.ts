/**
 * The list while an administrator looks it over: corrections, decisions, and what they lead to.
 *
 * Everything here is in memory. The masterlist is only read, and compared by the importer's own rules
 * (services/masterlistImport.ts), which also decide again when the list is saved. After every change the whole list is
 * compared again, because correcting one row can change what another row is.
 */
import { createHash } from "node:crypto";
import { validationFailed } from "../../errors/AppError.ts";
import type { ComparableResident } from "../../repositories/residentRepository.ts";
import { inTurns } from "../../utils/turns.ts";
import { searchWords } from "../../utils/personName.ts";
import { planImportInTurns, readResident, REQUIRED_COLUMNS, type ImportPlan, type ImportRow, type PlannedRow } from "../masterlistImport.ts";
import { OFFICIAL_RECORD_SOURCES } from "../residentMatchingService.ts";
import { FULL_NAME, type Field } from "./columns.ts";
import type { ImportSheet } from "./readFile.ts";
import { fieldWords, NAME_FIELDS, readRows, type SheetChoice, type SheetSummary, type SourceRow, type Values } from "./rows.ts";

export type DateFormat = "mdy" | "dmy";
/**
 * ready: will be added. existing: on the masterlist already. held: approved before as "Not on the masterlist", for a
 * separate review. skipped: a repeated row. left_out: not a resident. open: somebody must decide first.
 */
export type RowStatus = "open" | "ready" | "existing" | "held" | "skipped" | "excluded" | "left_out";
export type RowTag = "duplicate" | "match" | "code" | "unofficial" | "invalid" | "missing" | "check" | "compare" | "hidden" | "undecided" | "linked" | "edited" | "distinct" | "no_birthdate";
export const FILTERS = ["all", "open", "ready", "existing", "held", "skipped", "excluded", "left_out", "duplicate", "match", "code", "unofficial", "invalid", "missing", "check", "compare", "hidden", "edited", "distinct", "no_birthdate"] as const;
export type RowFilter = (typeof FILTERS)[number];

type Problem = { field: Field | null; missing: boolean; text: string };
type Row = SourceRow & {
  n: number;
  edits: Values;
  /** include: also when it is hidden or does not look like a resident. */
  choice: "include" | "exclude" | null;
  skipped: boolean;
  /** What the row was compared with when it was confirmed as another person. Anything else later undoes that. */
  distinct: string | null;
  confirmed: Set<string>;
  /** For a row from a PDF: how its birthdate was read when somebody compared the row with the PDF. Null before that. */
  compared: string | null;
  // What follows from the above.
  current: Values;
  /** The birthdate, when the order of day and month was chosen for the whole list. */
  reading: string;
  problems: Problem[];
  notes: { field: Field; text: string }[];
  entry: ImportRow;
  search: string;
  planned: PlannedRow | null;
  status: RowStatus;
  tags: Set<RowTag>;
};
export type Review = {
  key: string;
  sheets: SheetSummary[];
  rows: Row[];
  dateFormats: Record<number, DateFormat>;
  existing: ComparableResident[];
  records: Map<number, ComparableResident>;
  comparedAt: number;
  /** Goes up with every change, so that a confirmation or a count that was shown earlier is recognised as old. */
  revision: number;
  plan: ImportPlan | null;
  /** What the administrator is asked to confirm. */
  final: { revision: number; code: string; reference: string } | null;
};
type Unwanted = () => boolean;

export async function startReview(input: { key: string; book: ImportSheet[]; choices: SheetChoice[]; existing: ComparableResident[] }, unwanted: Unwanted): Promise<Review> {
  const source = await inTurns(readRows(input.book, input.choices), unwanted);
  const review: Review = { key: input.key, sheets: source.sheets, rows: [], dateFormats: {}, existing: [], records: new Map(), comparedAt: 0, revision: 0, plan: null, final: null };
  await inTurns((function* () {
    for (const row of source.rows) {
      yield;
      const made = { ...row, n: review.rows.length + 1, edits: {}, choice: null, skipped: false, distinct: null, confirmed: new Set<string>(), compared: null, planned: null, status: "open", tags: new Set<RowTag>() } as unknown as Row;
      evaluate(review, made);
      review.rows.push(made);
    }
  })(), unwanted);
  useRecords(review, input.existing);
  await compare(review, unwanted);
  return review;
}

export function useRecords(review: Review, existing: ComparableResident[]): void {
  review.existing = existing;
  review.records = new Map(existing.map((record) => [record.id, record]));
  review.comparedAt = Date.now();
}

// -- One row by itself ------------------------------------------------------------------

const NUMERIC_DATE = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})$/;
export const isNumericDate = (text: string | undefined): boolean => NUMERIC_DATE.test(text ?? "");
/** Only a real day in the chosen order; anything else keeps its text and stays a problem. */
export function readNumericDate(text: string, format: DateFormat): string | null {
  const parts = NUMERIC_DATE.exec(text);
  if (!parts) return null;
  const [month, day] = format === "mdy" ? [parts[1], parts[2]] : [parts[2], parts[1]];
  const date = `${parts[3]}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const real = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== date ? null : date;
}

/** "address: letters look damaged" as staff read it. Whole sentences stay as they are. */
const sentence = (field: Field, message: string) => (/^[a-z]/.test(message) ? `${fieldWords(field)}: ${message}` : message);

function evaluate(review: Review, row: Row): void {
  const current: Values = {};
  for (const [field, text] of Object.entries({ ...row.values, ...row.edits }) as [Field, string][]) if (text) current[field] = text;
  const format = review.dateFormats[row.sheet];
  const chosen = format && row.edits.birthdate === undefined && current.birthdate ? readNumericDate(current.birthdate, format) : null;
  if (chosen) current.birthdate = chosen;
  row.reading = chosen ?? "";

  const { [FULL_NAME]: _whole, ...cells } = current;
  const read = readResident(Object.entries(cells) as [string, string][]);
  row.problems = REQUIRED_COLUMNS.filter((field) => !current[field]).map((field) => ({ field, missing: true, text: `${fieldWords(field)} is missing.` }));
  for (const { column, message } of read.problems) {
    const field = (column ?? (/birthdate/i.test(message) ? "birthdate" : "first_name")) as Field;
    // A blank that is needed was reported above.
    if (!current[field] && (REQUIRED_COLUMNS as readonly string[]).includes(field)) continue;
    const text = field === "birthdate" && isNumericDate(current.birthdate) ? numericDateProblem(current.birthdate!, format) : sentence(field, message);
    row.problems.push({ field, missing: false, text });
  }
  row.notes = read.notes.map(({ column, message }) => ({ field: column as Field, text: sentence(column as Field, message) }));
  if (read.values.birthdate) current.birthdate = String(read.values.birthdate);
  if (current.masterlist_status && !row.problems.some(({ field }) => field === "masterlist_status")) current.masterlist_status = read.status;
  row.current = current;
  row.entry = { row: row.n, values: read.values, status: read.status, names: read.names, problems: row.problems.map(({ text }) => text), notes: [] };
  row.search = ` ${searchWords(Object.values(current).join(" ")).words.join(" ")} ${searchWords([current.first_name, current.last_name].join(" ")).words.join("")}`;
}
function numericDateProblem(text: string, format: DateFormat | undefined): string {
  if (!readNumericDate(text, "mdy") && !readNumericDate(text, "dmy")) return "The birthdate is not a real date.";
  return format ? `The birthdate does not fit ${DATE_WORDS[format]}.` : "The birthdate is written with numbers only, so the day and the month could be mixed up.";
}
export const DATE_WORDS: Record<DateFormat, string> = { mdy: "month/day/year", dmy: "day/month/year" };

/** What the spreadsheet leaves uncertain, without what was corrected or confirmed. */
export function openChecks(row: Row): { field: Field | null; text: string }[] {
  const corrected = (field: Field | null) => field !== null && (field === FULL_NAME ? NAME_FIELDS.some((name) => row.edits[name] !== undefined) : row.edits[field] !== undefined);
  return [...row.checks.filter(({ field }) => !corrected(field)), ...row.notes].filter(({ text }) => !row.confirmed.has(text));
}

/** Every row of a PDF is compared by a person, also when nothing looks wrong. Another reading of its birthdate asks again. */
export const mustCompare = (row: Row): boolean => row.in_pdf !== null && (row.compared === null || (row.reading !== "" && row.reading !== row.compared));

// -- All rows together ------------------------------------------------------------------

const takesPart = (row: Row) => row.choice === "include" || (row.choice === null && row.left_out === null);
export const rowPlace = (review: Review, n: number): string => {
  const row = review.rows[n - 1];
  return `${row.place}${review.sheets.length > 1 ? ` of ${review.sheets.find(({ index }) => index === row.sheet)!.name}` : ""}`;
};

/** Everything that was on the screen when somebody said "this is another person". */
const comparedWith = (review: Review, row: Row, planned: PlannedRow): string => JSON.stringify([
  row.entry.values, [...planned.flags].filter((flag) => flag !== "approved").sort(),
  [...planned.rows].sort((a, b) => a - b).map((n) => [n, review.rows[n - 1].entry.values]), [...planned.records].sort((a, b) => a - b).map((id) => review.records.get(id)),
]);

/** Compares every row with the others and with the masterlist. `binding` goes into the plan's check code. */
export async function compare(review: Review, unwanted: Unwanted, binding = ""): Promise<void> {
  const plan = await planImportInTurns({
    rows: review.rows.filter(takesPart).map((row) => row.entry), existing: review.existing, fileHash: binding, rowName: (n) => rowPlace(review, n),
    confirmed: (planned) => { const row = review.rows[planned.row - 1]; return row.distinct !== null && row.distinct === comparedWith(review, row, planned); },
  }, unwanted);
  review.plan = plan;
  const planned = new Map(plan.rows.map((row) => [row.row, row]));
  for (const row of review.rows) decide(row, planned.get(row.n) ?? null);
}

/** The same person, approved earlier as "Not on the masterlist". Joining the two is a separate decision. */
const isHeld = (planned: PlannedRow) => planned.result === "review" && !planned.canApprove && planned.flags.has("reconcile") && !planned.flags.has("resident_code") && !planned.flags.has("same_name");

function decide(row: Row, planned: PlannedRow | null): void {
  row.planned = planned;
  const tags = new Set<RowTag>();
  row.tags = tags;
  if (row.hidden && !row.left_out) tags.add("hidden");
  if (Object.keys(row.edits).length) tags.add("edited");
  if (!planned) { row.status = row.choice === "exclude" ? "excluded" : "left_out"; return; }

  if (!row.current.birthdate) tags.add("no_birthdate");
  if (planned.flags.has("linked_account")) tags.add("linked");
  if (planned.flags.has("approved")) tags.add("distinct"); else row.distinct = null;
  const compare = mustCompare(row);
  // Also when it would not be imported: a wrong value can make somebody look like another person.
  const waits = () => { if (compare) { tags.add("compare"); if (openChecks(row).length) tags.add("check"); } return compare; };
  if (planned.result === "existing") { row.status = waits() ? "open" : "existing"; return; }
  if (planned.result === "duplicate") { tags.add("duplicate"); row.status = row.skipped ? "skipped" : "open"; return; }
  row.skipped = false;
  if (planned.result === "review") {
    if (planned.flags.has("resident_code")) tags.add("code");
    if (planned.flags.has("reconcile")) tags.add("unofficial");
    if (["possible_match", "birthdate", "suffix", "same_name"].some((flag) => planned.flags.has(flag as never))) tags.add("match");
    if (isHeld(planned)) { row.status = waits() ? "open" : "held"; return; }
  }
  for (const { missing } of row.problems) tags.add(missing ? "missing" : "invalid");
  if (openChecks(row).length) tags.add("check");
  if (compare) tags.add("compare");
  if (row.hidden && row.choice === null) tags.add("undecided");
  row.status = planned.result !== "new" || compare || tags.has("check") || tags.has("undecided") ? "open" : "ready";
}

export type Counts = Record<RowFilter | "total" | "undecided_hidden" | "undecided_filtered", number>;
export function countRows(review: Review): Counts {
  const counts = Object.fromEntries([...FILTERS, "total", "undecided_hidden", "undecided_filtered"].map((key) => [key, 0])) as Counts;
  for (const row of review.rows) {
    counts[row.status] += 1;
    for (const tag of row.tags) if (tag in counts) counts[tag as RowFilter] += 1;
    if (row.tags.has("undecided")) counts[row.hidden === "filtered" ? "undecided_filtered" : "undecided_hidden"] += 1;
    if (row.status !== "left_out") counts.total += 1;
  }
  counts.all = counts.total;
  return counts;
}

export function findRows(review: Review, { search = "", filter = "all", sheet }: { search?: string; filter?: RowFilter; sheet?: number }): Row[] {
  const { words } = searchWords(search);
  if (search.trim() && !words.length) return [];
  return review.rows.filter((row) => (filter === "all" ? row.status !== "left_out" : row.status === filter || row.tags.has(filter as RowTag))
    && (sheet === undefined || row.sheet === sheet) && words.every((word) => row.search.includes(word)));
}

// -- What an administrator sees -----------------------------------------------------------

type Issue = { tag: RowTag | "info"; field: Field | null; text: string; action: string };
const FIX_OR_EXCLUDE = "Correct it, or exclude this row.";

function issuesOf(row: Row): Issue[] {
  const { planned } = row;
  if (!planned) return [];
  const issues: Issue[] = row.problems.map(({ field, missing, text }) => ({ tag: missing ? "missing" : "invalid", field, text, action: missing ? "Fill it in, or exclude this row." : FIX_OR_EXCLUDE }));
  const reasons = planned.reasons.filter((reason) => !row.entry.problems.includes(reason));
  if (reasons.length) {
    const say = (tag: Issue["tag"], action: string) => issues.unshift({ tag, field: null, text: reasons.join(" "), action });
    if (planned.result === "existing") say("info", row.tags.has("compare") ? "The record on the masterlist stays as it is." : "Nothing to do. The record on the masterlist stays as it is.");
    else if (planned.result === "duplicate") say("duplicate", row.skipped ? "This row is skipped. Nothing more to do." : "Skip this row. If it is another person, correct what shows the difference, such as the birthdate.");
    else if (planned.result !== "review") say("info", "");
    else if (row.tags.has("code")) say("code", "Check which resident really has this code and correct the wrong row, or exclude it. Two people cannot share a code.");
    else if (isHeld(planned)) say("unofficial", "Not imported. Review that person’s record separately; nothing is joined automatically.");
    else if (!planned.canApprove) say("match", "Exclude this row and look at the records in the masterlist first.");
    else say(row.tags.has("unofficial") ? "unofficial" : "match", "Compare them. If this is another person, confirm that. If it is the same person, exclude this row.");
  }
  if (row.status === "existing" || row.status === "skipped" || row.status === "held") return issues;
  for (const { field, text } of openChecks(row)) issues.push({ tag: "check", field, text, action: "Compare with the original list. Correct it, or confirm that it is right." });
  if (row.tags.has("compare")) issues.push({ tag: "compare", field: null, text: `Read from a PDF, and not compared with it yet. It is in ${row.in_pdf}.`, action: "Compare every detail with the PDF. Correct what is wrong, or confirm that it is all right." });
  if (row.tags.has("undecided")) issues.push({ tag: "hidden", field: null, text: row.hidden === "filtered" ? "A filter hides this row in the spreadsheet." : "This row is hidden in the spreadsheet.", action: "Decide whether to include it or exclude it." });
  return issues;
}

export function describeRow(review: Review, row: Row) {
  return {
    n: row.n, sheet: review.sheets.find(({ index }) => index === row.sheet)!.name, row: row.row, place: row.place, status: row.status, tags: [...row.tags], hidden: row.hidden, left_out: row.left_out,
    values: row.current, issues: issuesOf(row),
  };
}

const COMPARED: Field[] = ["first_name", "middle_name", "last_name", "suffix", "birthdate", "resident_code", "purok", "address", "house_no"];
const MATCHES = 10;
export function describeInDetail(review: Review, n: number) {
  const row = rowAt(review, n);
  const { planned } = row;
  return {
    ...describeRow(review, row), original: row.values, edited: Object.keys(row.edits), blank: row.in_pdf ? row.blank.filter((field) => !row.current[field]) : [],
    can: {
      distinct: planned?.result === "review" && planned.canApprove, undo_distinct: row.tags.has("distinct"), skip: row.status === "open" && row.tags.has("duplicate"), undo_skip: row.status === "skipped",
      confirm: row.tags.has("check") || row.tags.has("compare"), exclude: row.status !== "excluded" && row.status !== "left_out", include: !planned || row.tags.has("undecided"), reset: Object.keys(row.edits).length > 0,
    },
    matches: planned ? {
      total: planned.rows.size + planned.records.size,
      rows: [...planned.rows].slice(0, MATCHES).map((other) => ({ n: other, place: rowPlace(review, other).replace(/^./, (letter) => letter.toUpperCase()), values: pick(review.rows[other - 1].current) })),
      records: [...planned.records].slice(0, MATCHES).flatMap((id) => {
        const record = review.records.get(id);
        return record ? [{ id, official: (OFFICIAL_RECORD_SOURCES as readonly string[]).includes(record.record_source), linked: record.user_id !== null, values: { ...pick(record), masterlist_status: record.masterlist_status } }] : [];
      }),
    } : null,
  };
}
const pick = (from: Values | ComparableResident) => Object.fromEntries(COMPARED.map((field) => [field, (from as Values)[field] ?? ""]));

/** Things about a whole worksheet that one action can settle. */
export function describeSheets(review: Review) {
  return review.sheets.map((sheet) => {
    const rows = review.rows.filter((row) => row.sheet === sheet.index && takesPart(row));
    const numeric = rows.filter((row) => row.edits.birthdate === undefined && isNumericDate(row.values.birthdate));
    const fits = (format: DateFormat) => numeric.filter((row) => readNumericDate(row.values.birthdate!, format)).length;
    return {
      ...sheet, residents: rows.length, without_purok: rows.filter((row) => !row.current.purok).length,
      dates: numeric.length ? {
        numeric: numeric.length, mdy: fits("mdy"), dmy: fits("dmy"), chosen: review.dateFormats[sheet.index] ?? null, examples: [...new Set(numeric.map((row) => row.values.birthdate!))].slice(0, 3),
        // Excel may have read some of the same dates by itself, possibly with day and month exchanged.
        mixed: rows.some((row) => /^\d{4}-\d\d-\d\d$/.test(row.values.birthdate ?? "")),
      } : null,
    };
  });
}

// -- Changes -------------------------------------------------------------------------------

export function rowAt(review: Review, n: number): Row {
  const row = review.rows[n - 1];
  if (!row) throw validationFailed("That row is not in this list.");
  return row;
}

export const ROW_ACTIONS = ["edit", "reset", "exclude", "include", "skip", "undo_skip", "distinct", "undo_distinct", "confirm"] as const;
export type RowAction = (typeof ROW_ACTIONS)[number];
/** Changes one staged row. The caller compares the list again afterwards. */
export function changeRow(review: Review, n: number, action: RowAction, values: Values = {}): void {
  const row = rowAt(review, n);
  const { planned } = row;
  switch (action) {
    case "edit":
      if (!planned) throw validationFailed("Include this row before correcting it.");
      for (const [field, text] of Object.entries(values) as [Field, string][]) {
        const value = text.trim();
        if (value === (row.current[field] ?? "")) continue;
        if (value === (row.values[field] ?? "")) delete row.edits[field]; else row.edits[field] = value;
      }
      evaluate(review, row);
      return;
    case "reset":
      row.edits = {};
      row.confirmed.clear();
      row.compared = null;
      evaluate(review, row);
      return;
    case "exclude": row.choice = "exclude"; return;
    case "include": row.choice = row.hidden || row.left_out ? "include" : null; return;
    case "skip":
      if (planned?.result !== "duplicate") throw validationFailed("This row does not repeat another row any more. Look at it again.");
      row.skipped = true;
      return;
    case "undo_skip": row.skipped = false; return;
    case "distinct":
      if (planned?.result === "review" && planned.canApprove) { row.distinct = comparedWith(review, row, planned); return; }
      throw validationFailed(planned?.flags.has("resident_code") ? "Two people cannot share a resident code. Correct the code, or exclude the row."
        : planned?.result === "review" ? "This is the same person as on record, so the row cannot be added as another person." : "There is nothing to confirm for this row any more.");
    case "undo_distinct": row.distinct = null; return;
    case "confirm":
      if (!planned) throw validationFailed("Include this row before confirming it.");
      for (const { text } of openChecks(row)) row.confirmed.add(text);
      row.compared = row.reading;
  }
}

export type Target = { rows: number[] } | { sheet: number } | { search?: string; filter?: RowFilter; in_sheet?: number };
export type BulkAction =
  | { action: "purok"; target: Target; value: string; overwrite: boolean }
  | { action: "date_format"; sheet: number; format: DateFormat | null }
  | { action: "exclude" | "include"; target: Target }
  | { action: "hidden"; kind: "hidden" | "filtered"; include: boolean }
  | { action: "skip_duplicates" }
  | { action: "confirm"; target: { rows: number[] } };
export type BulkEffect = { affected: number; /** Rows that already hold something else, and are left alone unless asked. */ different: number; /** Rows it cannot help. */ unusable: number };

/** Counts what a bulk action does, and does it unless `dryRun`. There is none for confirming other people, or anything read from a PDF. */
export async function changeMany(review: Review, input: BulkAction, dryRun: boolean, unwanted: Unwanted): Promise<BulkEffect> {
  const effect: BulkEffect = { affected: 0, different: 0, unusable: 0 };
  const rowsOf = (target: Target): Row[] => ("rows" in target ? [...new Set(target.rows)].map((n) => rowAt(review, n)) : "sheet" in target ? review.rows.filter((row) => row.sheet === target.sheet)
    : findRows(review, { search: target.search, filter: target.filter, sheet: target.in_sheet }));
  const changes: { row: Row; change: () => void }[] = [];
  const add = (row: Row, change: () => void) => { effect.affected += 1; changes.push({ row, change }); };

  if (input.action === "purok") {
    for (const row of rowsOf(input.target)) {
      if (!row.planned || row.current.purok === input.value) continue;
      if (row.current.purok) { effect.different += 1; if (!input.overwrite) continue; }
      add(row, () => { row.edits.purok = input.value; });
    }
  } else if (input.action === "date_format") {
    const { sheet, format } = input;
    if (!review.sheets.some(({ index }) => index === sheet)) throw validationFailed("That worksheet is not in this list.");
    for (const row of review.rows) {
      if (row.sheet !== sheet || row.edits.birthdate !== undefined || !isNumericDate(row.values.birthdate)) continue;
      if (format && !readNumericDate(row.values.birthdate!, format)) effect.unusable += 1;
      add(row, () => {});
    }
    effect.affected -= effect.unusable;
    if (!dryRun) { if (format) review.dateFormats[sheet] = format; else delete review.dateFormats[sheet]; }
  } else if (input.action === "skip_duplicates") {
    for (const row of review.rows) if (!row.in_pdf && row.status === "open" && row.tags.has("duplicate")) add(row, () => { row.skipped = true; });
  } else if (input.action === "hidden") {
    for (const row of review.rows) if (row.hidden === input.kind && row.tags.has("undecided")) add(row, () => { row.choice = input.include ? "include" : "exclude"; });
  } else if (input.action === "confirm") {
    for (const row of rowsOf(input.target)) if (!row.in_pdf && row.planned && openChecks(row).length) add(row, () => { for (const { text } of openChecks(row)) row.confirmed.add(text); });
  } else {
    const excluding = input.action === "exclude";
    for (const row of rowsOf(input.target)) {
      if (excluding ? row.status === "excluded" || row.status === "left_out" : row.status !== "excluded" && !row.tags.has("undecided")) continue;
      add(row, () => changeRow(review, row.n, input.action as RowAction));
    }
  }
  if (!dryRun) await inTurns((function* () { for (const { row, change } of changes) { yield; change(); evaluate(review, row); } })(), unwanted);
  return effect;
}

// -- Before saving --------------------------------------------------------------------------

/** Stands for the file, the matched columns, every value and every decision. */
export async function bindingOf(review: Review, fileHash: string, unwanted: Unwanted): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify([fileHash, review.key, review.dateFormats]));
  await inTurns((function* () {
    for (const row of review.rows) { yield; hash.update(JSON.stringify([row.n, row.choice, row.skipped, row.distinct !== null, [...row.confirmed], row.compared, row.entry.values, row.entry.status])); }
  })(), unwanted);
  return hash.digest("hex");
}

export const entriesOf = (review: Review): ImportRow[] => review.rows.filter(takesPart).map((row) => row.entry);
export const distinctRows = (review: Review): number[] => review.rows.filter((row) => row.tags.has("distinct")).map((row) => row.n);
