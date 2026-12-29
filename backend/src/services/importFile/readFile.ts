/**
 * Turns an uploaded file into plain worksheets of text. Runs inside importWorker.ts, never in the server's own thread.
 *
 * What the file is comes from its content, not from its name. Nothing in it is run: a formula is read as the result
 * that Excel saved, and marked, because that result can be out of date. Text files are read by our own reader, since
 * a spreadsheet library would turn 01/02/1990 into a guessed date and 007 into 7.
 */
import * as XLSX from "xlsx";
import * as codepages from "xlsx/dist/cpexcel.full.mjs";
import { ImportRefused, parseDelimited } from "../../utils/delimitedText.ts";
import { listZip, readZip } from "./unzip.ts";
import { readWord } from "./word.ts";

// Very old Excel files store letters such as Ñ in the code page of the computer that made them.
XLSX.set_cptable(codepages);

export type ImportLimits = { rows: number; columns: number; cells: number; sheets: number; /** In a document. */ tables: number; /** In a PDF. */ pages?: number; unpackedBytes: number };
export type FileFormat = "xlsx" | "xls" | "ods" | "csv" | "tsv" | "txt" | "docx" | "pdf";
/** What a file is divided into, as the administrator reads it. */
export type Unit = "worksheet" | "table" | "list";
export const SEPARATORS = { comma: ",", semicolon: ";", tab: "\t", bar: "|" } as const;
export type Separator = keyof typeof SEPARATORS;
/**
 * formula: a saved result. formula_empty: a formula without one. month_only: a date shown without its day.
 * lines: written on several lines of one cell. nested: the cell holds another table, which is listed by itself.
 * In a PDF, crosses: the text runs over the side of its cell. letters: a letter has no known meaning.
 */
export type CellMark = "formula" | "formula_empty" | "month_only" | "lines" | "nested" | "crosses" | "letters";
/** filtered: a filter in the spreadsheet hides it. hidden: hidden by hand, or by a filter that the file does not name. */
export type HiddenRow = "hidden" | "filtered";
export type ImportSheet = {
  name: string;
  /** The text just above a table in a document. */
  title?: string;
  hidden: boolean;
  /** rows[0] is row 1 of the spreadsheet. Blank cells at the end of a row are left out. */
  rows: string[][];
  /** By "row:column", both counted from 0. */
  marks: Record<string, CellMark>;
  /** Blank cells that belong to a merged cell, with the row and column that hold its text. */
  merged: Record<string, [row: number, column: number]>;
  /** Rows that do not show in the spreadsheet, counted from 0. They are read like any other row. */
  hiddenRows: Record<number, HiddenRow>;
  /** Columns that do not show in the spreadsheet, counted from 0. */
  hiddenColumns: number[];
  /** In a text file: how many parts each line has. A line with more or fewer than the column names may have shifted. */
  parts?: number[];
  /** Also a line with fewer parts is uncertain. Not in CSV files, where blank parts at the end are often left out. */
  exact?: boolean;
  /** In a PDF: the first and the last page, and for every row its page and its number in the part on that page. */
  pages?: [first: number, last: number];
  places?: [page: number, row: number][];
  /** What to look out for in this table. */
  notes?: string[];
  /** Rows that need a look as a whole, counted from 0, and why. */
  doubts?: Record<number, string>;
  /** Why the worksheet cannot be used, or null. */
  problem: string | null;
};
export type ImportBook = { format: FileFormat; unit: Unit; sheets: ImportSheet[]; /** Only in a text file. */ separator?: { used: Separator; sure: boolean }; /** What was not read. */ notes?: string[] };

export const EXTENSIONS = ["xlsx", "xls", "ods", "csv", "tsv", "docx", "pdf", "txt"] as const;
const SAVE_AS_EXCEL = "Open it in Excel or WPS, choose Save As, and save it as an Excel Workbook (.xlsx).";
const UNREADABLE = `The file could not be read. It may be damaged. ${SAVE_AS_EXCEL}`;
const LOCKED = "The file is protected with a password. Remove the password in Excel, save it and choose it again.";

/** Every kind of file except PDF, which importWorker.ts hands to pdf.ts. */
export function readFile(bytes: Buffer, extension: string, limits: ImportLimits, separator?: Separator): ImportBook {
  if (bytes.length === 0) throw new ImportRefused("The file is empty.");
  const starts = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte);
  const text = extension === "csv" || extension === "tsv" || extension === "txt";
  if (starts(0x50, 0x4b)) return readZipped(bytes, limits);
  if (starts(0xd0, 0xcf, 0x11, 0xe0)) return readOldExcel(bytes, limits);
  if (text) return readText(bytes, extension, limits, separator);
  if (/^\s*</.test(bytes.toString("latin1", 0, 200).replace(/^ï»¿/, ""))) throw new ImportRefused(`This is a web page saved with an Excel name, not a real Excel file. ${SAVE_AS_EXCEL}`);
  if (extension === "pdf") throw new ImportRefused("This is not a PDF, although its name says so. Use the Excel or Word file the list was made from.");
  if (extension === "docx") throw new ImportRefused("This is not a Word document, although its name says so. Open it in Word, choose Save As, and save it as a Word Document (.docx).");
  throw new ImportRefused(`This is not an Excel or ODS file, although its name says so. ${SAVE_AS_EXCEL}`);
}

// -- Excel and ODS ------------------------------------------------------------------

/** Values, number formats and the worksheet list. Not: macros, comments, drawings, links to other files, embedded files. */
const XLSX_PARTS = /^(\[Content_Types\]\.xml|_rels\/\.rels|xl\/(workbook|sharedStrings|styles|metadata)\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/worksheets\/[^/]+\.xml)$/i;
const ODS_PARTS = /^(mimetype|content\.xml|styles\.xml|META-INF\/manifest\.xml)$/;

function readZipped(bytes: Buffer, limits: ImportLimits): ImportBook {
  const entries = listZip(bytes);
  const has = (test: RegExp) => entries.some(({ name }) => test.test(name));
  if (has(/^word\/document\.xml$/i)) {
    if (has(/^word\/vbaProject\.bin$/i)) throw new ImportRefused("This document can hold macros, so it is not opened. In Word, choose Save As and then Word Document (.docx).");
    const document = [...readZip(bytes, entries, (name) => /^word\/document\.xml$/i.test(name), limits.unpackedBytes).values()][0];
    return { format: "docx", unit: "table", sheets: readWord(document.toString("utf8"), limits) };
  }
  if (has(/^xl\/workbook\.bin$/i)) throw new ImportRefused(`This is an Excel Binary Workbook (.xlsb), which cannot be read. ${SAVE_AS_EXCEL}`);
  const ods = !has(/^xl\/workbook\.xml$/i);
  if (ods && !(has(/^mimetype$/) && has(/^content\.xml$/))) throw new ImportRefused(`This is not an Excel or ODS file. ${SAVE_AS_EXCEL}`);

  const parts = readZip(bytes, entries, (name) => (ods ? ODS_PARTS : XLSX_PARTS).test(name), limits.unpackedBytes);
  if (ods) {
    if (parts.get("mimetype")?.toString("latin1").trim() !== "application/vnd.oasis.opendocument.spreadsheet") throw new ImportRefused(`This is not an ODS spreadsheet. ${SAVE_AS_EXCEL}`);
    if (parts.get("META-INF/manifest.xml")?.includes("encryption-data")) throw new ImportRefused(LOCKED);
    if (!parts.has("styles.xml")) parts.set("styles.xml", Buffer.from("<office:document-styles/>"));
  }
  const container = XLSX.CFB.utils.cfb_new();
  for (const [name, content] of parts) XLSX.CFB.utils.cfb_add(container, `/${name}`, content);
  const parse = (XLSX as unknown as { parse_zip(zip: unknown, options: XLSX.ParsingOptions): XLSX.WorkBook }).parse_zip;
  const sheets = sheetsOf(guarded(() => parse(container, options(limits))), limits);
  // The library does not tell which rows are hidden in an ODS file.
  if (ods) hiddenInOds(parts.get("content.xml")!.toString("utf8"), sheets);
  return { format: ods ? "ods" : "xlsx", unit: "worksheet", sheets };
}

function readOldExcel(bytes: Buffer, limits: ImportLimits): ImportBook {
  // Word 97 to 2003 uses the same kind of container. The names inside it are in UTF-16.
  if (bytes.includes(Buffer.from("WordDocument", "utf16le"))) throw new ImportRefused("This is an old Word document (.doc), which cannot be read reliably. Open it in Word, choose Save As, and save it as a Word Document (.docx).");
  if (bytes.includes(Buffer.from("EncryptedPackage", "utf16le"))) throw new ImportRefused(LOCKED);
  return { format: "xls", unit: "worksheet", sheets: sheetsOf(guarded(() => XLSX.read(bytes, { ...options(limits), type: "buffer" })), limits) };
}

/**
 * `sheetStubs` keeps cells without a value, so a formula that has no saved result is noticed instead of vanishing.
 * `cellStyles` is what makes the library tell which rows are hidden.
 */
const options = (limits: ImportLimits): XLSX.ParsingOptions => ({
  dense: true, cellFormula: true, cellNF: true, sheetStubs: true, cellText: false, cellHTML: false, cellStyles: true, bookVBA: false, bookDeps: false, sheetRows: limits.rows + 1,
});

/** The library's own messages can quote the file, so they are never passed on. */
function guarded(read: () => XLSX.WorkBook): XLSX.WorkBook {
  try {
    return read();
  } catch (error) {
    throw new ImportRefused(/password|encrypt/i.test(String((error as Error)?.message)) ? LOCKED : UNREADABLE);
  }
}

function sheetsOf(book: XLSX.WorkBook, limits: ImportLimits): ImportSheet[] {
  if (!book.SheetNames.length) throw new ImportRefused("The file has no worksheets.");
  if (book.SheetNames.length > limits.sheets) throw new ImportRefused(`The file has more than ${limits.sheets} worksheets. Copy the ones with residents to a new workbook.`);
  const date1904 = book.Workbook?.WBProps?.date1904 === true;
  const budget = { cells: limits.cells };
  return book.SheetNames.map((name, index) => {
    const sheet = book.Sheets[name];
    const hidden = Boolean(book.Workbook?.Sheets?.[index]?.Hidden);
    const read = sheet ? readSheet(sheet, date1904, limits, budget) : { rows: [], marks: {}, merged: {}, hiddenRows: {}, hiddenColumns: [], problem: null };
    delete book.Sheets[name];
    return { name: name.slice(0, 100), hidden, ...read };
  });
}

type Cell = XLSX.CellObject | undefined;
function readSheet(sheet: XLSX.WorkSheet, date1904: boolean, limits: ImportLimits, budget: { cells: number }): Omit<ImportSheet, "name" | "hidden"> {
  const data = (sheet as unknown as { "!data"?: Cell[][] })["!data"] ?? [];
  const rows: string[][] = [];
  const marks: Record<string, CellMark> = {};
  let problem: string | null = null;
  for (let r = 0; r < data.length; r++) {
    const row: string[] = [];
    const cells = data[r] ?? [];
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c];
      if (!cell) continue;
      const { text, mark } = readCell(cell, date1904);
      if (text === "" && !mark) continue;
      if (c >= limits.columns) { problem = `It has more than ${limits.columns} columns. Copy only the resident columns to a new worksheet.`; break; }
      while (row.length < c) row.push("");
      row.push(text);
      if (mark) marks[`${r}:${c}`] = mark;
      if (--budget.cells < 0) throw new ImportRefused(`The file has more than ${limits.cells.toLocaleString("en")} filled cells. Copy only the resident list to a new workbook.`);
    }
    if (r >= limits.rows && row.length) problem = tooManyRows(limits);
    rows.push(row);
  }
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  if (problem) return { rows: rows.slice(0, 20), marks: {}, merged: {}, hiddenRows: {}, hiddenColumns: [], problem };
  const hiddenColumns = (sheet["!cols"] ?? []).slice(0, limits.columns).flatMap((column, index) => (column?.hidden ? [index] : []));
  return { rows, marks, merged: mergedCells(sheet["!merges"] ?? [], rows, limits), hiddenRows: hiddenRows(sheet, rows.length), hiddenColumns, problem };
}

function hiddenRows(sheet: XLSX.WorkSheet, length: number): ImportSheet["hiddenRows"] {
  const found: ImportSheet["hiddenRows"] = {};
  let filter: XLSX.Range | null = null;
  try { filter = sheet["!autofilter"]?.ref ? XLSX.utils.decode_range(sheet["!autofilter"].ref) : null; } catch { /* A filter that cannot be read: the rows are still hidden. */ }
  const all = sheet["!rows"] ?? [];
  for (let r = 0; r < Math.min(all.length, length); r++) {
    if (all[r]?.hidden) found[r] = filter && r > filter.s.r && r <= filter.e.r ? "filtered" : "hidden";
  }
  return found;
}

const ODS_ROW = /<(\/?)table:table(-row|-column)?(?=[\s/>])([^>]*)>/g;
function hiddenInOds(content: string, sheets: ImportSheet[]): void {
  let sheet = -1;
  let row = 0;
  let column = 0;
  for (const [, closing, part, attributes] of content.matchAll(ODS_ROW)) {
    if (closing) continue;
    if (!part) { sheet += 1; row = 0; column = 0; continue; }
    if (part === "-column") {
      const wide = Number(/table:number-columns-repeated="(\d{1,7})"/.exec(attributes)?.[1] ?? 1);
      const width = sheets[sheet]?.rows.reduce((most, { length }) => Math.max(most, length), 0) ?? 0;
      if (/table:visibility="(filter|collapse)"/.test(attributes)) for (let c = column; c < Math.min(column + wide, width); c++) sheets[sheet].hiddenColumns.push(c);
      column += wide;
      continue;
    }
    const times = Number(/table:number-rows-repeated="(\d{1,7})"/.exec(attributes)?.[1] ?? 1);
    const how = /table:visibility="(filter|collapse)"/.exec(attributes)?.[1];
    const current = sheets[sheet];
    if (how && current) for (let r = row; r < Math.min(row + times, current.rows.length); r++) current.hiddenRows[r] = how === "filter" ? "filtered" : "hidden";
    row += times;
  }
}

const tooManyRows = (limits: ImportLimits) => `It has more than ${limits.rows.toLocaleString("en")} rows. Divide the list over more files.`;

const ERRORS: Record<number, string> = { 0: "#NULL!", 7: "#DIV/0!", 15: "#VALUE!", 23: "#REF!", 29: "#NAME?", 36: "#NUM!", 42: "#N/A" };

function readCell(cell: XLSX.CellObject, date1904: boolean): { text: string; mark?: CellMark } {
  const formula = cell.f !== undefined;
  if (cell.t === "z") return formula ? { text: "", mark: "formula_empty" } : { text: "" };
  let text: string;
  let mark: CellMark | undefined;
  if (cell.t === "n") ({ text, mark } = readNumber(cell.v as number, String(cell.z ?? "General"), date1904));
  else if (cell.t === "e") text = ERRORS[cell.v as number] ?? "#VALUE!";
  else if (cell.t === "b") text = cell.v ? "TRUE" : "FALSE";
  else text = cell.v === undefined || cell.v === null ? "" : String(cell.v);
  // A formula without a result can also arrive as an empty text.
  if (formula) return { text, mark: text === "" ? "formula_empty" : "formula" };
  return mark ? { text, mark } : { text };
}

/** A number as the barangay sees it, without losing digits: dates as YYYY-MM-DD, and the zeros of a 0000 format. */
function readNumber(value: number, format: string, date1904: boolean): { text: string; mark?: CellMark } {
  // Without colours, conditions and quoted text, which may hold letters like "d".
  const shape = format.replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, "").split(";")[0];
  if (XLSX.SSF.is_date(format) && /[dy]/i.test(shape) && value >= 1) {
    const date = XLSX.SSF.parse_date_code(value, { date1904 });
    if (date) {
      const text = `${String(date.y).padStart(4, "0")}-${String(date.m).padStart(2, "0")}-${String(date.d).padStart(2, "0")}`;
      return /d/i.test(shape) ? { text } : { text, mark: "month_only" };
    }
  }
  // 0000 shows 7 as 0007. Only such formats are applied; others, such as 1,234.50, would change what was typed.
  if (/^0{2}/.test(shape) && /^[0\s().+-]*$/.test(shape) && !shape.includes(".")) return { text: XLSX.SSF.format(format, value) };
  return { text: String(value) };
}

/** Never copies text into a merged cell; only remembers where it is, so that a blank one can be explained. */
function mergedCells(ranges: XLSX.Range[], rows: string[][], limits: ImportLimits): ImportSheet["merged"] {
  const merged: ImportSheet["merged"] = {};
  let left = limits.cells;
  for (const { s, e } of ranges) {
    const lastRow = Math.min(e.r, rows.length - 1);
    const lastColumn = Math.min(e.c, limits.columns - 1);
    for (let r = s.r; r <= lastRow; r++) {
      for (let c = s.c; c <= lastColumn; c++) {
        if (r === s.r && c === s.c) continue;
        if (--left < 0) return merged;
        merged[`${r}:${c}`] = [s.r, s.c];
      }
    }
  }
  return merged;
}

// -- CSV and TSV ----------------------------------------------------------------------

function readText(bytes: Buffer, extension: string, limits: ImportLimits, chosen?: Separator): ImportBook {
  const text = decode(bytes, extension);
  const separator = chosen ? { used: chosen, sure: true } : extension === "tsv" ? { used: "tab" as const, sure: true } : findSeparator(text);
  if (!separator || (extension === "txt" && chosen && widthsOf(text, SEPARATORS[chosen]).usual < 2)) {
    if (extension === "txt") throw new ImportRefused(chosen ? "The lines cannot be divided with this separator. Choose another one." : "No list was recognised in this text. Every resident needs a line of their own, and every detail must be separated by a comma, tab, semicolon or vertical bar ( | ). Otherwise, put the list in Excel.");
  }
  const used = separator?.used ?? "comma";
  const rows = parseDelimited(text, SEPARATORS[used]);
  // The lines that some programs draw between rows. The row numbers stay the same.
  if (extension === "txt") for (const row of rows) if (row.some((cell) => /[-=_+]{3}/.test(cell)) && row.every((cell) => /^[-=_+:\s]*$/.test(cell))) row.length = 0;
  const parts = rows.map((row) => row.length);
  const isBlank = (row: string[]) => row.every((cell) => cell.trim() === "");
  while (rows.length && isBlank(rows[rows.length - 1])) rows.pop();
  if (!rows.length) throw new ImportRefused("The file is empty.");
  let cells = 0;
  let problem = rows.length > limits.rows ? tooManyRows(limits) : null;
  for (const row of rows) {
    while (row.length && row[row.length - 1].trim() === "") row.pop();
    if (row.length > limits.columns) problem = `It has more than ${limits.columns} columns. Copy only the resident columns to a new file.`;
    cells += row.length;
  }
  if (cells > limits.cells) throw new ImportRefused(`The file has more than ${limits.cells.toLocaleString("en")} cells. Copy only the resident list to a new file.`);
  return {
    format: extension as FileFormat, unit: "list", separator: { used, sure: separator?.sure ?? false },
    sheets: [{ name: extension.toUpperCase(), hidden: false, rows: problem ? rows.slice(0, 20) : rows, marks: {}, merged: {}, hiddenRows: {}, hiddenColumns: [], parts, exact: extension === "txt", problem }],
  };
}

const LOOK_AT = 200;
/** How many parts most of the first lines have with this separator, and which share of the lines agrees. */
function widthsOf(text: string, separator: string): { usual: number; agree: number } {
  let rows: string[][];
  try {
    rows = parseDelimited(text, separator);
  } catch { return { usual: 0, agree: 0 }; }
  const widths = rows.filter((row) => row.some((cell) => cell.trim())).slice(0, LOOK_AT).map((row) => row.length);
  const times = new Map<number, number>();
  for (const width of widths) times.set(width, (times.get(width) ?? 0) + 1);
  const [usual = 0, many = 0] = [...times].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [];
  return { usual, agree: widths.length ? many / widths.length : 0 };
}
/** The separator that divides the lines most evenly. Not sure when another one does so as well, or when lines differ much. */
function findSeparator(text: string): { used: Separator; sure: boolean } | null {
  const found = (Object.keys(SEPARATORS) as Separator[]).map((used) => ({ used, ...widthsOf(text, SEPARATORS[used]) })).filter(({ usual, agree }) => usual >= 2 && agree >= 0.5)
    .sort((a, b) => b.agree * Math.min(b.usual, 6) - a.agree * Math.min(a.usual, 6));
  if (!found.length) return null;
  const [best, next] = found;
  return { used: best.used, sure: best.agree >= 0.8 && best.usual >= 3 && !(next && next.agree >= 0.8 && next.usual >= 3) };
}

/** Excel's "Unicode Text" is UTF-16 and says so in its first two bytes. Everything else must be valid UTF-8. */
function decode(bytes: Buffer, extension: string): string {
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe;
  let text: string;
  try {
    text = new TextDecoder(wide ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ImportRefused(extension === "txt" ? "The file is not saved as UTF-8, so letters like Ñ would be damaged. In Notepad, choose Save As and set Encoding to UTF-8."
      : "The file is not saved as UTF-8, so letters like Ñ would be damaged. In Excel, choose Save As and then CSV UTF-8 (Comma delimited), or use the Excel file itself.");
  }
  if (/[\u0000-\u0008\u000E-\u001F]/.test(text)) throw new ImportRefused(`This is not a text file, although its name ends in .${extension}. Use the Excel file itself.`);
  if (text.includes("\uFFFD")) throw new ImportRefused("The file has damaged letters (shown as \uFFFD). Export it again from the original list as UTF-8.");
  return text;
}
