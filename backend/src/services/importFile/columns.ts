/**
 * Finds the row with the column names, and suggests what each column holds. Only suggestions: the administrator sees
 * every one and can change it. A title with more than one meaning is marked as unsure or left without a suggestion.
 */
import { OPTIONAL_COLUMNS, REQUIRED_COLUMNS } from "../masterlistImport.ts";
import { formattedKey } from "../../utils/personName.ts";
import type { ImportSheet } from "./readFile.ts";

/** One column with the whole name. It is split into the four name fields, see fullName.ts. */
export const FULL_NAME = "full_name";
export const FIELDS = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS, FULL_NAME] as const;
export type Field = (typeof FIELDS)[number];
export const isField = (value: unknown): value is Field => (FIELDS as readonly unknown[]).includes(value);

/** Titles as barangay lists write them, in English and Filipino. Compared without case, accents, punctuation or notes in brackets. */
const TITLES: Record<Field, string[]> = {
  first_name: ["first name", "firstname", "first", "given name", "givenname", "given names", "fname", "unang pangalan"],
  middle_name: ["middle name", "middlename", "middle", "middle initial", "m i", "mi", "mname", "gitnang pangalan", "gitnang apelyido"],
  last_name: ["last name", "lastname", "last", "surname", "family name", "lname", "apelyido", "apelido"],
  suffix: ["suffix", "extension", "name extension", "extension name", "ext", "name ext", "ext name", "suffix name", "qualifier"],
  full_name: ["full name", "fullname", "name", "names", "resident name", "name of resident", "name of residents", "residents name", "complete name", "buong pangalan", "pangalan ng residente", "pangalan"],
  birthdate: ["birthdate", "birth date", "date of birth", "dob", "d o b", "birthday", "bday", "b day", "kaarawan", "kapanganakan", "petsa ng kapanganakan", "araw ng kapanganakan", "petsa ng kaarawan"],
  place_of_birth: ["place of birth", "birthplace", "birth place", "pob", "lugar ng kapanganakan"],
  gender: ["gender", "sex", "kasarian"],
  civil_status: ["civil status", "marital status", "katayuang sibil"],
  nationality: ["nationality", "citizenship", "pagkamamamayan"],
  occupation: ["occupation", "profession", "profession occupation", "occupation profession", "work", "job", "trabaho", "hanapbuhay"],
  educational_attainment: ["educational attainment", "education", "highest educational attainment", "edukasyon"],
  house_no: ["house no", "house number", "house", "hse no", "block and lot", "lot no", "numero ng bahay"],
  address: ["address", "residential address", "home address", "residence address", "complete address", "present address", "current address", "street", "street name", "tirahan"],
  purok: ["purok", "zone", "purok zone", "zone purok", "purok no", "purok number", "zone no", "zone number", "purok sitio", "sitio purok"],
  contact_number: ["contact number", "contact no", "contact", "contact nos", "mobile", "mobile number", "mobile no", "cellphone", "cellphone number", "cellphone no", "cp no", "cp number", "phone", "phone number", "phone no", "telephone number", "tel no", "numero ng telepono"],
  resident_code: ["resident code", "resident id", "resident no", "resident number", "resident id no", "resident id number", "code"],
  masterlist_status: ["residency status", "resident status", "masterlist status", "status of residency"],
  height: ["height", "taas", "tangkad"],
  weight: ["weight", "timbang"],
  weight_unit: ["weight unit", "unit of weight"],
};
const EXACT = new Map(Object.entries(TITLES).flatMap(([field, titles]) => titles.map((title) => [title, field as Field] as const)));
/** Meant as something else often enough that the administrator should look. */
const UNSURE = new Set(["first", "last", "middle", "code", "house", "street", "contact", "work", "extension", "ext", "block and lot", "lot no"]);
/** Long titles are recognised by a phrase inside them, unless they are about somebody else. */
const PHRASES: [string, Field][] = (["last_name", "first_name", "middle_name", "place_of_birth", "birthdate", "civil_status", "educational_attainment", "masterlist_status", "contact_number", "purok"] as Field[])
  .flatMap((field) => TITLES[field].filter((title) => title.length > 4 && title !== "first" && title !== "contact").map((title): [string, Field] => [title, field]))
  .sort((a, b) => b[0].length - a[0].length);
const SOMEONE_ELSE = /\b(mother|father|spouse|husband|wife|parent|guardian|head|emergency|beneficiary|child|children|partner|asawa|ama|ina|magulang)s?\b/;
const CIVIL = /^(single|married|widow|widowed|widower|separated|divorced|annulled|live in|common law|s|m|w)$/;
const RESIDENCY = /^(active|inactive|moved out|deceased)$/;

/** A title in the form it is compared in: "BIRTH DATE (mm/dd/yyyy)" is "birth date". */
export const titleKey = (title: string): string =>
  formattedKey(title.replace(/\([^)]*\)/g, " ")).normalize("NFD").replace(/\p{M}/gu, "").replaceAll("'", "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export type Suggestion = { field: Field; sure: boolean };
export function suggestField(title: string): Suggestion | null {
  const key = titleKey(title);
  if (!key) return null;
  const exact = EXACT.get(key);
  if (exact) return { field: exact, sure: !UNSURE.has(key) };
  if (SOMEONE_ELSE.test(key)) return null;
  const phrase = PHRASES.find(([words]) => ` ${key} `.includes(` ${words} `));
  return phrase ? { field: phrase[1], sure: false } : null;
}

/** The name of a column: its own cell, or, when that belongs to a merged cell, the title it is merged with. */
export function titleOf(sheet: ImportSheet, row: number, column: number): string {
  const own = (sheet.rows[row]?.[column] ?? "").trim();
  const origin = own === "" ? sheet.merged[`${row}:${column}`] : undefined;
  return (origin ? sheet.rows[origin[0]]?.[origin[1]] ?? "" : own).replace(/\s+/g, " ").trim().slice(0, 120);
}

const LOOK_AT = 60;
/** Counted from 0. `sure` when the titles are recognised; otherwise it is only the first row that could be one. */
export function findHeaderRow(sheet: ImportSheet): { row: number; sure: boolean } | null {
  let best: { row: number; score: number } | null = null;
  let first: number | null = null;
  for (let row = 0; row < Math.min(LOOK_AT, sheet.rows.length); row++) {
    const filled = sheet.rows[row].filter((cell) => cell.trim() !== "").length;
    if (filled >= 2) first ??= row;
    if (filled === 0) continue;
    const fields = new Set<Field>();
    // A title shared by several cells, such as NAME above LAST, FIRST and MIDDLE, counts only once.
    for (let column = 0; column < widthOf(sheet, row); column++) {
      const suggestion = suggestField(titleOf(sheet, row, column));
      if (suggestion) fields.add(suggestion.field);
    }
    if (fields.size >= 2 && (!best || fields.size > best.score)) best = { row, score: fields.size };
  }
  return best ? { row: best.row, sure: true } : first === null ? null : { row: first, sure: false };
}

const widthOf = (sheet: ImportSheet, row: number) => Math.max(sheet.rows[row]?.length ?? 0, sheet.rows[row - 1]?.length ?? 0, sheet.rows[row + 1]?.length ?? 0);

/** A, B, …, Z, AA: the way the spreadsheet names it. */
export function columnLetter(index: number): string {
  let letters = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

export type ImportColumn = { index: number; letter: string; title: string; hidden: boolean; samples: string[]; filled: number; suggestion: Field | null; sure: boolean };

/** `header` is -1 when no row holds the column names. They can then come from a table that this one continues. */
export function describeColumns(sheet: ImportSheet, header: number, names?: { sheet: ImportSheet; header: number }): ImportColumn[] {
  const columns: (ImportColumn & { values: Set<string> | null })[] = [];
  const width = sheet.rows.reduce((most, row, index) => (index < header ? most : Math.max(most, row.length)), 0);
  const titled = names ?? { sheet, header };
  for (let index = 0; index < width; index++) {
    const title = titled.header < 0 ? "" : titleOf(titled.sheet, titled.header, index);
    columns.push({ index, letter: columnLetter(index), title, hidden: sheet.hiddenColumns.includes(index), samples: [], filled: 0, suggestion: null, sure: false, values: titleKey(title) === "status" ? new Set() : null });
  }
  for (let r = header + 1; r < sheet.rows.length; r++) {
    sheet.rows[r].forEach((cell, index) => {
      const text = cell.trim();
      if (!text) return;
      const column = columns[index];
      column.filled += 1;
      if (column.samples.length < 3 && !column.samples.includes(text)) column.samples.push(text.slice(0, 120));
      if (column.values && column.values.size < 40) column.values.add(titleKey(text));
    });
  }

  const taken = new Set<Field>();
  const guesses = columns.map((column) => (column.values ? statusColumn(column.values) : suggestField(column.title)));
  const has = (field: Field) => guesses.some((guess) => guess?.field === field);
  const separate = has("last_name");
  // Sure ones first, so that an unsure title further left does not take their place.
  for (const sure of [true, false]) {
    guesses.forEach((guess, index) => {
      if (!guess || guess.sure !== sure) return;
      let { field } = guess;
      let certain = guess.sure;
      if (field === FULL_NAME && (separate || has("first_name"))) {
        // PANGALAN beside APELYIDO is the first name. Any other name column beside separate names has no clear place.
        if (separate && !has("first_name") && /^(pangalan|name)$/.test(titleKey(columns[index].title))) { field = "first_name"; certain = false; } else return;
      }
      if (taken.has(field)) return;
      taken.add(field);
      columns[index].suggestion = field;
      columns[index].sure = certain;
    });
  }
  return columns.filter(({ title, filled }) => title !== "" || filled > 0).map(({ values: _values, ...column }) => column);
}

/** STATUS alone can be the civil status or the residency status. The values tell, or nothing is suggested. */
function statusColumn(values: Set<string>): Suggestion | null {
  const all = [...values];
  if (all.length && all.every((value) => CIVIL.test(value))) return { field: "civil_status", sure: false };
  if (all.length && all.every((value) => RESIDENCY.test(value))) return { field: "masterlist_status", sure: false };
  return null;
}
