/**
 * The rows of the chosen worksheets, as they are read with the chosen columns, with everything about the spreadsheet
 * itself that needs a look: formulas, merged cells, hidden rows and names that could be divided in more than one way.
 * Whether a value is right is decided in review.ts.
 */
import { REQUIRED_COLUMNS } from "../masterlistImport.ts";
import { FULL_NAME, titleKey, titleOf, type Field } from "./columns.ts";
import { splitFullName } from "./fullName.ts";
import type { HiddenRow, ImportSheet } from "./readFile.ts";

export type SheetChoice = { index: number; header: number; columns: Record<number, Field>; /** In a PDF: only these pages. */ pages?: [from: number, to: number] };
export type Values = Partial<Record<Field, string>>;
/** Something in the spreadsheet that a person must confirm, unless the field is corrected. */
export type SheetCheck = { /** Null when it is about the whole row. */ field: Field | null; text: string };
export type SourceRow = {
  /** Which worksheet, counted from 0, and the row number that the spreadsheet shows. */
  sheet: number;
  row: number;
  /** The same as staff find it: "row 12", or "page 3, row 12" in a PDF. */
  place: string;
  hidden: HiddenRow | null;
  values: Values;
  checks: SheetCheck[];
  /** Why the row does not look like a resident, or null. */
  left_out: string | null;
  /** Where the row stands in a PDF, also when it came here through a corrected list. Such a row is compared by hand, one at a time. */
  in_pdf: string | null;
  /** Details that have a column, but nothing in it. */
  blank: Field[];
};
export type SheetSummary = { index: number; name: string; residents: number; missing_columns: Field[] };

const WORDS: Partial<Record<Field, string>> = {
  first_name: "First name", middle_name: "Middle name", last_name: "Last name", full_name: "Full name", suffix: "Suffix", birthdate: "Birthdate", house_no: "House number",
  contact_number: "Mobile number", resident_code: "Resident code", masterlist_status: "Residency status", place_of_birth: "Place of birth", civil_status: "Civil status",
  educational_attainment: "Education", weight_unit: "Weight unit",
};
export const fieldWords = (field: Field): string => WORDS[field] ?? field.charAt(0).toUpperCase() + field.slice(1);

export const NAME_FIELDS: Field[] = ["first_name", "middle_name", "last_name", "suffix"];
const FOOTER = /^((grand |sub ?)?total\b|(prepared|certified|noted|checked|verified|approved|submitted|attested|encoded) (true |correct |and correct )?by\b|(notes?|legend|sources?|remarks?)\s*:|page \d|nothing follows|\W*nothing follows)/i;

/** The column of a downloaded, corrected list that keeps what nobody had settled yet, so that it is asked again. */
export const STILL_TO_CHECK = "Still to check";
export const LEFT_FROM_BEFORE = "From an earlier review:";
/** Also written in that column. A PDF that became a corrected list is not more certain than before. */
export const notCompared = (place: string): string => `Not compared with the PDF yet (${place}).`;
const NOT_COMPARED = /Not compared with the PDF yet \(([^()]{1,100})\)\.?/;

export const placeOf = (sheet: ImportSheet, r: number): string => { const at = sheet.places?.[r]; return at ? `page ${at[0]}, row ${at[1]}` : `row ${r + 1}`; };

/** A generator, so that a long list is read in short turns (see inTurns). */
export function* readRows(sheets: ImportSheet[], choices: SheetChoice[]): Generator<undefined, { rows: SourceRow[]; sheets: SheetSummary[] }> {
  const rows: SourceRow[] = [];
  const summary: SheetSummary[] = [];
  for (const { index, header, columns, pages } of choices) {
    const sheet = sheets[index];
    const mapped = Object.entries(columns).map(([column, field]) => [Number(column), field] as const);
    const fields = new Set<Field>(mapped.map(([, field]) => field));
    if (fields.has(FULL_NAME)) NAME_FIELDS.forEach((field) => fields.add(field));
    const width = sheet.rows[header]?.length ?? 0;
    const titles = Array.from({ length: Math.max(width, ...mapped.map(([column]) => column + 1)) }, (_, column) => titleKey(titleOf(sheet, header, column)));
    const unsettled = header < 0 ? -1 : titles.indexOf(titleKey(STILL_TO_CHECK));
    const usual = header < 0 ? 0 : sheet.parts?.[header] ?? 0;
    let residents = 0;
    for (let r = header + 1; r < sheet.rows.length; r++) {
      yield;
      const page = sheet.places?.[r]?.[0];
      if (pages && page && (page < pages[0] || page > pages[1])) continue;
      const filled = sheet.rows[r].flatMap((cell, column) => (cell.trim() ? [column] : []));
      const marked = mapped.some(([column]) => sheet.marks[`${r}:${column}`] !== undefined);
      if (filled.length === 0 && !marked) continue;
      const left_out = marked ? null : notAResident(sheet, r, filled, titles, mapped.map(([column]) => column));
      const { values, checks } = readRow(sheet, r, mapped);
      if (sheet.doubts?.[r]) checks.push({ field: null, text: sheet.doubts[r] });
      const parts = sheet.parts?.[r] ?? 0;
      if (usual && parts !== usual && (parts > usual ? filled.some((column) => column >= usual) : sheet.exact)) {
        checks.push({ field: null, text: `This line has ${parts} parts and the line with the column names has ${usual}, so details may be in the wrong place.` });
      }
      const before = unsettled < 0 ? "" : sheet.rows[r][unsettled] ?? "";
      const left = before.replace(NOT_COMPARED, "").trim();
      if (left) checks.push({ field: null, text: `${LEFT_FROM_BEFORE} ${left.slice(0, 500)}` });
      const in_pdf = sheet.places ? `${sheet.name}, ${placeOf(sheet, r)}` : NOT_COMPARED.exec(before)?.[1] ?? null;
      // Whatever the row says, so that nobody has to look it up in the file.
      if (left_out && !values.full_name) values.full_name = filled.slice(0, 3).map((column) => sheet.rows[r][column].trim().slice(0, 80)).join(" · ");
      rows.push({ sheet: index, row: r + 1, place: placeOf(sheet, r), hidden: sheet.hiddenRows[r] ?? null, values, checks, left_out, in_pdf, blank: mapped.flatMap(([, field]) => (values[field] ? [] : [field])) });
      if (!left_out) residents += 1;
    }
    summary.push({ index, name: sheet.name, residents, missing_columns: REQUIRED_COLUMNS.filter((field) => !fields.has(field)) });
  }
  return { rows, sheets: summary };
}

/** Titles repeated on a new page, group headings, totals and signatures. They are left out, but always shown. */
function notAResident(sheet: ImportSheet, r: number, filled: number[], titles: string[], mapped: number[]): string | null {
  const cells = sheet.rows[r];
  const same = filled.filter((column) => titles[column] && titleKey(cells[column]) === titles[column]).length;
  if (filled.length >= 2 && same >= 2 && same >= filled.length * 0.7) return "The column names, repeated";
  const start = cells[filled[0]].trim();
  if (filled.length <= 3 && FOOTER.test(start)) return "A total, a note or a signature line";
  if (!filled.some((column) => mapped.includes(column))) return "Nothing in the matched columns";
  const across = Array.from({ length: titles.length }, (_, column) => sheet.merged[`${r}:${column}`]).filter((origin) => origin && origin[0] === r).length;
  if (filled.length <= 2 && across >= 2) return "A heading across several columns";
  if (filled.length === 1 && mapped.length >= 3) return "Only one cell is filled";
  return null;
}

function readRow(sheet: ImportSheet, r: number, mapped: (readonly [number, Field])[]): { values: Values; checks: SheetCheck[] } {
  const values: Values = {};
  const checks: SheetCheck[] = [];
  const check = (field: Field, text: string) => checks.push({ field, text });
  for (const [column, field] of mapped) {
    const text = (sheet.rows[r][column] ?? "").trim();
    const mark = sheet.marks[`${r}:${column}`];
    if (text) values[field] = text;
    if (mark === "formula") check(field, `${fieldWords(field)} is the result of a formula. Check that it is right for this resident.`);
    if (mark === "formula_empty") check(field, `${fieldWords(field)} is a formula without a saved result, so it was read as blank.`);
    if (mark === "lines") check(field, `${fieldWords(field)} was written on several lines in one cell, and was read as one text.`);
    if (mark === "crosses") check(field, `${fieldWords(field)} may be cut off, or mixed with the text beside it, in the PDF.`);
    if (mark === "letters") check(field, `${fieldWords(field)} has a letter that the PDF does not explain, shown as \uFFFD.`);
    if (mark === "nested") check(field, `${fieldWords(field)} is in a cell that holds another table. That table is listed by itself.`);
    if (mark === "month_only") check(field, `${fieldWords(field)} shows no day in the spreadsheet, so the day may not be real.`);
    const origin = text ? undefined : sheet.merged[`${r}:${column}`];
    if (origin) check(field, `${fieldWords(field)} is part of a merged cell that starts in ${placeOf(sheet, origin[0])}. Nothing was copied from it.`);
  }
  if (values.full_name) {
    const { unclear, ...parts } = splitFullName(values.full_name);
    // A suffix in its own column counts more than one found in the name.
    for (const [field, text] of Object.entries(parts) as [Field, string][]) if (text && !values[field]) values[field] = text;
    if (unclear) check(FULL_NAME, unclear);
  }
  return { values, checks };
}
