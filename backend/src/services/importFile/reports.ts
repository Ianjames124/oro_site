/**
 * What an administrator can download while a list is reviewed, and after it was imported.
 *
 * The report names worksheets, rows and what is wrong with them. Names and other details are only in it when they are
 * asked for. The corrected list holds them by its nature.
 */
import type { SheetToWrite } from "./spreadsheet.ts";
import { FIELDS, FULL_NAME, type Field } from "./columns.ts";
import type { HistoryEntry } from "./finish.ts";
import { countRows, describeRow, mustCompare, openChecks, type Review, type RowStatus } from "./review.ts";
import { fieldWords, LEFT_FROM_BEFORE, notCompared, STILL_TO_CHECK } from "./rows.ts";

const RESULTS: Record<RowStatus, string> = {
  open: "Needs a decision", ready: "Ready to import", existing: "Already on the masterlist", held: "Held for separate review", skipped: "Skipped, repeated", excluded: "Excluded", left_out: "Not a resident",
};
/** In the order of a list: who, when, where, then the rest. */
export const LIST_FIELDS: Field[] = ["first_name", "middle_name", "last_name", "suffix", "birthdate", "purok", "address", "house_no", "resident_code", "masterlist_status", "contact_number", "gender", "civil_status"];
for (const field of FIELDS) if (field !== FULL_NAME && !LIST_FIELDS.includes(field)) LIST_FIELDS.push(field);
const PERSONAL: Field[] = ["first_name", "middle_name", "last_name", "suffix", "birthdate", "resident_code", "purok", "address"];

/** Reasons name rows and record numbers. A few quote a part of the name, or a text from the file itself. */
const withoutDetails = (text: string) => (text.startsWith(LEFT_FROM_BEFORE) ? "Something was left to check in an earlier review." : text.replace(/The text “[^”]*”/g, "A text").replace(/“[^”]*”/g, "A part of the name"));

export function* reviewReport(review: Review, options: { file: string; details: boolean }): Generator<undefined, SheetToWrite[]> {
  const counts = countRows(review);
  const head = ["Worksheet or table", "Row", "Result", "What was found", "What to do", ...(options.details ? PERSONAL.map(fieldWords) : [])];
  const widths = [20, 16, 24, 60, 60, ...(options.details ? PERSONAL.map(() => 18) : [])];
  const all: string[][] = [], conflicts: string[][] = [], invalid: string[][] = [], aside: string[][] = [];
  for (const row of review.rows) {
    yield;
    const { sheet, status, issues, left_out, values, tags } = describeRow(review, row);
    if (status === "ready" && !issues.length) continue;
    const clean = (text: string) => (options.details ? text : withoutDetails(text));
    const line = [sheet, row.place.replace(/^row /, ""), RESULTS[status], left_out ?? issues.map(({ text }) => clean(text)).join(" "), issues.map(({ action }) => action).filter((action, index, list) => action && list.indexOf(action) === index).join(" "),
      ...(options.details ? PERSONAL.map((field) => values[field] ?? "") : [])];
    all.push(line);
    if (tags.some((tag) => ["duplicate", "match", "code", "unofficial"].includes(tag))) conflicts.push(line);
    if (tags.some((tag) => ["invalid", "missing", "check"].includes(tag))) invalid.push(line);
    if (["excluded", "skipped", "held", "left_out"].includes(status)) aside.push(line);
  }
  const part = (name: string, lines: string[][]): SheetToWrite => ({ name, widths, rows: [head, ...(lines.length ? lines : [["None"]])] });
  const summary: [string, number][] = [["Residents in the file", counts.total], ["Need a decision", counts.open], ["Ready to import", counts.ready], ["Already on the masterlist", counts.existing], ["Repeated rows", counts.duplicate], ["Possible matches", counts.match],
    ["Resident codes in use by somebody else", counts.code], ["Approved earlier as not on the masterlist", counts.unofficial], ["Rows with invalid details", counts.invalid], ["Rows with missing details", counts.missing], ["Rows to check in the file", counts.check], ...(review.rows.some(({ in_pdf }) => in_pdf) ? [["Rows not compared with the PDF yet", counts.compare] as [string, number]] : []),
    ["Skipped, repeated", counts.skipped], ["Excluded", counts.excluded], ["Rows that are not residents", counts.left_out], ["Without a birthdate", counts.no_birthdate]];
  return [
    { name: "Summary", widths: [44, 40], rows: [["Masterlist review", ""], ["Nothing in this report is saved in the masterlist yet.", ""], ["File", options.file], ["Compared with the masterlist", manila(new Date(review.comparedAt))], ...summary.map(([label, count]) => [label, String(count)])] },
    part("All findings", all), part("Duplicates and conflicts", conflicts), part("Invalid and incomplete", invalid), part("Set aside", aside),
  ];
}

/** The list as it is after the corrections, in the columns of the template, so that it can be chosen again later. */
export function* correctedList(review: Review): Generator<undefined, SheetToWrite[]> {
  const used = new Set<Field>(["first_name", "middle_name", "last_name", "suffix", "birthdate", "purok", "address", "resident_code"]);
  for (const row of review.rows) if (row.planned || row.choice === "exclude") for (const field of Object.keys(row.current) as Field[]) used.add(field);
  const fields = LIST_FIELDS.filter((field) => used.has(field));
  const rows: string[][] = [];
  for (const row of review.rows) {
    yield;
    if (row.status === "left_out") continue;
    // What is not settled must be asked again: a new file knows nothing about hidden rows, formulas or merged cells.
    const open = [...(mustCompare(row) ? [notCompared(row.in_pdf!)] : []), ...(row.status === "excluded" ? ["This row was excluded."] : row.tags.has("undecided") ? ["This row was hidden in the file."] : []), ...openChecks(row).map(({ text }) => text)]
      .map((text) => text.replace(LEFT_FROM_BEFORE, "").trim());
    rows.push([...fields.map((field) => row.current[field] ?? ""), open.join(" "), `${review.sheets.find(({ index }) => index === row.sheet)!.name}, ${row.place}`, RESULTS[row.status]]);
  }
  return [{ name: "Residents", widths: [...fields.map((field) => (field === "address" ? 34 : 18)), 40, 24, 26], rows: [[...fields.map(fieldWords), STILL_TO_CHECK, "Was in", "Result of the review"], ...rows] }];
}

const words = (value: number | string | null) => (value === null ? "Not recorded" : String(value));
/** One import from the history. Only what the audit trail holds: numbers, and no resident. */
export function resultReport(entry: HistoryEntry): SheetToWrite[] {
  return [{
    name: "Import result", widths: [36, 60], rows: [
      ["Masterlist import", ""], ["Import reference", words(entry.reference)], ["Date and time (Philippine time)", manila(new Date(entry.saved_at))], ["Administrator", words(entry.administrator)], ["Status", "Completed"], ["File", words(entry.file_name)], ["Kind of file", words(entry.file_format?.toUpperCase() ?? null)],
      ["Residents imported", words(entry.imported)], ["Already on the masterlist, not changed", words(entry.existing)], ["Repeated rows skipped", words(entry.skipped)], ["Rows excluded", words(entry.excluded)], ["Held for separate review", words(entry.held)],
      ["Rows corrected during the review", words(entry.corrected)], ["Confirmed as other people", words(entry.confirmed)], ["Record numbers added", entry.records.map(([from, to]) => (from === to ? `${from}` : `${from} to ${to}`)).join(", ") || "Not recorded"],
    ],
  }];
}

const manila = (at: Date) => new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "long", timeStyle: "short" }).format(at).replace(/\u202f/g, " ");
