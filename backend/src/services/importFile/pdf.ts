/**
 * Reads the tables of a PDF as worksheets of text. Runs inside importWorker.ts.
 *
 * Only text and lines are looked at. Scripts, attachments, links, forms and pictures are never opened, nothing is
 * fetched, and there is no text recognition: a scanned page is refused. A PDF does not say what a table is, so
 * everything that is not certain is marked for the administrator (see pdfTables.ts).
 */
import { AnnotationMode, getDocument, VerbosityLevel, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { ImportRefused } from "../../utils/delimitedText.ts";
import { countLetters, readPage, type PageContent } from "./pdfPage.ts";
import { findTables, HEADING, type PageRow, type Part } from "./pdfTables.ts";
import type { ImportBook, ImportLimits, ImportSheet } from "./readFile.ts";

const USE_EXCEL = "Use the Excel or Word file the list was made from, or put the list in Excel.";
const LOCKED = `This PDF is protected with a password. Save a copy without the password, or better: ${USE_EXCEL.charAt(0).toLowerCase()}${USE_EXCEL.slice(1)}`;
const DAMAGED = `The PDF is damaged or incomplete and could not be read. ${USE_EXCEL}`;
const SCANNED = `This PDF is a scan or a picture: it has no text that can be read. ${USE_EXCEL}`;
const RECOGNISED = `The pages of this PDF are pictures, with text that a scanner recognised behind them. That text often has wrong letters and dates, so it is not used. ${USE_EXCEL}`;
const LETTERS = `Many letters in this PDF have no known meaning, so names would be wrong. ${USE_EXCEL}`;
const SIDEWAYS = `The text in this PDF is written sideways, so its table cannot be read reliably. ${USE_EXCEL}`;
const NO_TABLE = `No table was recognised in this PDF. Residents can only be read from a table with at least three columns, or with lines around its cells. ${USE_EXCEL}`;
const unreliable = (page: number) => `The text on page ${page} of this PDF could not be read reliably. ${USE_EXCEL}`;

/** Nothing from outside the file, no pictures, no forms, and no fonts of the computer. */
const OPTIONS = {
  verbosity: VerbosityLevel.ERRORS, maxImageSize: 0, enableXfa: false, useWasm: false, useWorkerFetch: false, useSystemFonts: false, disableFontFace: true,
  disableAutoFetch: true, disableStream: true, disableRange: true, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
};

export async function readPdf(bytes: Buffer, limits: ImportLimits): Promise<ImportBook> {
  // Read twice, in two ways that must agree: once for the places of the letters, and once for the text alone, where any
  // mistake in the file ends the reading instead of leaving out a piece without a word.
  const document = await open(bytes, false);
  const pages = limits.pages ?? 200;
  if (document.numPages > pages) throw new ImportRefused(`The PDF has ${document.numPages} pages. At most ${pages} can be read at once. Divide it over more files, or use the Excel file it was made from.`);
  const strict = await open(bytes, true);

  const parts: Part[] = [];
  const outside: { page: number; text: string }[] = [];
  const empty: number[] = [];
  const total = { letters: 0, hidden: 0, sideways: 0, unknown: 0, beyond: 0 };
  let cells = limits.cells;
  for (let number = 1; number <= document.numPages; number++) {
    let content: PageContent;
    let agree: boolean;
    try {
      content = await contentOf(await document.getPage(number));
      agree = sameLetters(content.count, await lettersOf(await strict.getPage(number)));
    } catch {
      throw new ImportRefused(unreliable(number));
    }
    if (!agree) throw new ImportRefused(unreliable(number));
    for (const key of ["letters", "hidden", "sideways", "unknown", "beyond"] as const) total[key] += content[key];
    if (content.letters === 0) { empty.push(number); continue; }
    const found = findTables(number, content);
    parts.push(...found.parts);
    outside.push(...found.outside.map((text) => ({ page: number, text })));
    for (const { rows } of found.parts) for (const row of rows) cells -= row.cells.filter(Boolean).length;
    if (cells < 0) throw new ImportRefused(`The PDF has more than ${limits.cells.toLocaleString("en")} filled cells. Divide the list over more files.`);
  }

  if (total.letters === 0) throw new ImportRefused(SCANNED);
  if (total.hidden > 0.5 * total.letters) throw new ImportRefused(RECOGNISED);
  if (total.sideways > 0.5 * total.letters) throw new ImportRefused(SIDEWAYS);
  if (total.unknown > 0.05 * total.letters) throw new ImportRefused(LETTERS);
  if (!parts.length) throw new ImportRefused(NO_TABLE);
  const tables = joinPages(parts);
  if (tables.length > limits.tables) throw new ImportRefused(`The PDF has more than ${limits.tables} tables. Divide it over more files, or put the residents in Excel.`);

  const titles = new Set(parts.map(({ title }) => title));
  const loose = outside.filter(({ text }) => !titles.has(text) && !/^(page\s*)?\d+(\s*(of|\/)\s*\d+)?$/i.test(text));
  const notes: string[] = [];
  if (empty.length) notes.push(`${pagesOf(empty)} no text that can be read, so nothing was read there. ${empty.length === 1 ? "It" : "They"} may be blank, or scanned.`);
  if (total.hidden) notes.push("The PDF has text that does not show on the page. It was not read.");
  if (total.sideways) notes.push("The PDF has text that is written sideways. It was not read.");
  if (total.beyond) notes.push("Part of the text lies beyond the side of the page, so it was not read. The list may be wider than its page.");
  if (loose.length) {
    notes.push(`${loose.length === 1 ? "One line of text is" : `${loose.length.toLocaleString("en")} lines of text are`} not in any table and ${loose.length === 1 ? "was" : "were"} not read. Check that no resident is among them. For example: ${loose.slice(0, 4).map(({ page, text }) => `“${text.slice(0, 80)}” (page ${page})`).join(", ")}.`);
  }
  if (await hasFilledForm(document)) notes.push("The PDF is a form with boxes that were filled in. What is in those boxes was not read.");
  return { format: "pdf", unit: "table", sheets: toSheets(tables, limits), notes };
}

const pagesOf = (pages: number[]) => (pages.length === 1 ? `Page ${pages[0]} has` : `Pages ${pages.slice(0, 10).join(", ")}${pages.length > 10 ? " and others" : ""} have`);

async function open(bytes: Buffer, strict: boolean): Promise<PDFDocumentProxy> {
  try {
    // A copy, because the library keeps what it is given.
    return await getDocument({ ...OPTIONS, data: new Uint8Array(bytes), stopAtErrors: strict }).promise;
  } catch (error) {
    // The library's own message is not passed on: it can quote the file.
    throw new ImportRefused((error as Error)?.name === "PasswordException" ? LOCKED : DAMAGED);
  }
}

async function contentOf(page: PDFPageProxy): Promise<PageContent> {
  const view = page.getViewport({ scale: 1 });
  const operators = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const fonts = new Map<string, number>();
  const unitOf = (font: string) => {
    if (!fonts.has(font)) fonts.set(font, (page.commonObjs.get(font) as { fontMatrix?: number[] } | null)?.fontMatrix?.[0] || 0.001);
    return fonts.get(font)!;
  };
  const content = readPage(operators, view.transform as [number, number, number, number, number, number], view, unitOf);
  page.cleanup();
  return content;
}

async function lettersOf(page: PDFPageProxy): Promise<Map<string, number>> {
  const count = new Map<string, number>();
  for (const item of (await page.getTextContent()).items) if ("str" in item) countLetters(count, item.str);
  page.cleanup();
  return count;
}

function sameLetters(a: Map<string, number>, b: Map<string, number>): boolean {
  let all = 0, different = 0;
  for (const letter of new Set([...a.keys(), ...b.keys()])) {
    const [one, other] = [a.get(letter) ?? 0, b.get(letter) ?? 0];
    all += Math.max(one, other);
    different += Math.abs(one - other);
  }
  // Letters on the very edge of the page may be counted by only one of the two.
  return different <= Math.max(2, 0.002 * all);
}

async function hasFilledForm(document: PDFDocumentProxy): Promise<boolean> {
  try {
    const fields = await document.getFieldObjects();
    return Object.values(fields ?? {}).flat().some((field) => { const { value } = field as { value?: unknown }; return typeof value === "string" && value.trim() !== "" && value !== "Off"; });
  } catch { return false; }
}

// -- Tables that go on over more pages ------------------------------------------------------

type Table = { parts: Part[]; /** Column names, for tables that repeat them on every page. */ header: string | null };

const sheetOf = (rows: PageRow[]): ImportSheet => ({
  name: "", hidden: false, rows: rows.map(({ cells }) => cells), marks: {}, hiddenRows: {}, hiddenColumns: [], problem: null,
  merged: Object.fromEntries(rows.flatMap(({ merged }, r) => Object.entries(merged).map(([c, origin]) => [`${r}:${c}`, origin]))),
});
const plainKey = (text: string) => text.normalize("NFD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Words that column names are made of. Only used to notice a repeated or a different heading; columns.ts matches them. */
const COLUMN_NAME = /\b(names?|surname|apelyido|apelido|pangalan|birth ?date|birthday|birth|dob|kaarawan|kapanganakan|address|tirahan|purok|zone|sex|gender|kasarian|status|code|no|number|age|occupation|contact|suffix)\b/;
function headerOf(part: Part): { row: number; key: string } | null {
  for (const [row, { cells }] of part.rows.slice(0, 4).entries()) {
    if (cells.filter((cell) => cell && COLUMN_NAME.test(plainKey(cell))).length >= 2 && !cells.some((cell) => /\d/.test(cell ?? ""))) return { row, key: cells.map((cell) => plainKey(cell ?? "")).join("|") };
  }
  return null;
}
const sameTitle = (a: string, b: string) => {
  const plain = (title: string) => title.replace(/\bpage\s*\d+(\s*(of|\/)\s*\d+)?/gi, "").replace(/^\d+$/, "").trim();
  return !plain(b) || plain(a) === plain(b);
};
function sameColumns(a: Part, b: Part): boolean {
  if (a.ruled !== b.ruled || a.edges.length !== b.edges.length) return false;
  if (a.ruled) return a.edges.every((edge, index) => Math.abs(edge - b.edges[index]) <= 3);
  // Without lines, the place of a column depends on how long its texts are.
  return a.edges.slice(1, -1).every((edge, index) => b.edges[index + 1] > (a.edges[index] + edge) / 2 && b.edges[index + 1] < (edge + a.edges[index + 2]) / 2);
}

/** The first table of a page continues the last one of the page before when its columns are the same and it has no other names or title. */
function joinPages(parts: Part[]): Table[] {
  const tables: Table[] = [];
  parts.forEach((part, index) => {
    const before = parts[index - 1];
    const table = tables[tables.length - 1];
    const header = headerOf(part);
    if (before && before.page === part.page - 1 && sameColumns(before, part) && sameTitle(table.parts[0].title, part.title) && (!header || header.key === table.header)) {
      const first = part.rows[header ? header.row + 1 : 0];
      const last = before.rows[before.rows.length - 1];
      if (first && last && incomplete(first, table)) {
        last.doubt ??= `The first row on page ${part.page} is incomplete, and may be the rest of this row.`;
        first.doubt ??= `This row starts page ${part.page} and is incomplete. It may be the rest of the last row on page ${before.page}.`;
      }
      table.parts.push(part);
    } else tables.push({ parts: [part], header: header?.key ?? null });
  });
  return tables;
}
function incomplete(row: PageRow, { parts }: Table): boolean {
  const filled = (one: PageRow) => one.cells.filter(Boolean).length;
  if (filled(row) === 1 && HEADING.test(row.cells.find(Boolean) ?? "")) return false;
  const rows = parts.flatMap((part) => part.rows).filter((one) => filled(one) >= 3);
  if (!rows.length) return false;
  const usual = rows.map(filled).sort((a, b) => a - b)[rows.length >> 1];
  return filled(row) < 0.5 * usual || (!row.cells[0] && rows.filter(({ cells }) => cells[0]).length >= 0.8 * rows.length);
}

/** Excel prints the columns that do not fit on pages of their own. Their rows are at exactly the same heights. */
function sideOf(table: Table, earlier: Table[]): number {
  const heights = ({ parts }: Table) => parts.map((part) => part.rows.map(({ top }) => top));
  const own = heights(table);
  if (own.flat().length < 3) return -1;
  if (earlier.some((other) => other.parts.length > 0 && sameColumns(other.parts[0], table.parts[0]))) return -1;
  return earlier.findIndex((other) => {
    const theirs = heights(other);
    return theirs.length === own.length && other.parts[0].page !== table.parts[0].page && theirs.every((rows, part) => rows.length === own[part].length && rows.every((top, row) => Math.abs(top - own[part][row]) < 2));
  });
}

function toSheets(tables: Table[], limits: ImportLimits): ImportSheet[] {
  const sides = tables.map((table, index) => sideOf(table, tables.slice(0, index)));
  return tables.map(({ parts }, index): ImportSheet => {
    const rows = parts.flatMap((part) => part.rows);
    const first = parts[0].page, last = parts[parts.length - 1].page;
    let problem: string | null = null;
    if (sides[index] >= 0) problem = `These look like more columns of Table ${sides[index] + 1}, printed on pages of their own because the list was too wide. They cannot be joined reliably. In Excel, set Page Layout, Width to 1 page and save the PDF again, or use the Excel file itself.`;
    else if (rows.length > limits.rows) problem = `It has more than ${limits.rows.toLocaleString("en")} rows. Divide the list over more files.`;
    else if (parts[0].edges.length - 1 > limits.columns) problem = `It has more than ${limits.columns} columns. Copy only the resident columns to Excel.`;
    const notes: string[] = [];
    const missing = sides.flatMap((side, other) => (side === index ? [other + 1] : []));
    if (missing.length) notes.push(`Table ${missing.join(", ")} looks like more columns of this list, which did not fit on the page. They will be missing. It is better to use the Excel file.`);
    if (!parts[0].ruled) notes.push("This table has no lines between its columns. Check that every detail is in the right column.");
    const sheet: ImportSheet = {
      ...sheetOf([]), name: `Table ${index + 1}`, title: parts[0].title, rows: problem ? rows.slice(0, 20).map(({ cells }) => cells) : rows.map(({ cells }) => cells), problem,
      pages: [first, last], places: parts.flatMap((part) => part.rows.map((_, row): [number, number] => [part.page, row + 1])), notes, doubts: {},
    };
    if (problem) return sheet;
    const before = index ? tables[index - 1].parts : null;
    if (before && !parts[0].ruled && tables[index].header === null && before[before.length - 1].page === first - 1 && before[0].edges.length !== parts[0].edges.length) {
      const doubt = `Page ${first} has another number of columns than page ${first - 1}, so details may be in the wrong place.`;
      rows.forEach((_, row) => { sheet.doubts![row] = doubt; });
      notes.push(`${doubt} It is better to use the Excel file.`);
    }
    const mixed = new Set(parts.flatMap((part) => part.mixed));
    if (mixed.size) notes.push("Some columns of this table are so close together that they could not be told apart. It is better to use the Excel file.");
    let start = 0;
    for (const part of parts) {
      part.rows.forEach((row, r) => {
        row.cells.forEach((cell, c) => { if (cell && mixed.has(c)) sheet.marks[`${start + r}:${c}`] = "crosses"; });
        for (const [c, mark] of Object.entries(row.marks)) sheet.marks[`${start + r}:${c}`] = mark;
        for (const [c, [from, column]] of Object.entries(row.merged)) sheet.merged[`${start + r}:${c}`] = [start + from, column];
        if (row.doubt) sheet.doubts![start + r] = row.doubt;
      });
      start += part.rows.length;
    }
    return sheet;
  });
}
