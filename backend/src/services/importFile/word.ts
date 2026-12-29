/**
 * Reads the tables of a Word document (.docx) as worksheets of text. Runs inside importWorker.ts.
 *
 * Only the text of the document itself is looked at. Macros, embedded objects, pictures, links, comments, headers and
 * footers are other parts of the file and are never opened. Text outside tables is not a list of residents.
 */
import { ImportRefused } from "../../utils/delimitedText.ts";
import type { ImportLimits, ImportSheet } from "./readFile.ts";

const DAMAGED = "The Word document is damaged and could not be read. Open it in Word, save it again and choose the new copy.";
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|(<)/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (text: string) => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (whole, hex, decimal, name) => {
  if (name) return ENTITIES[name] ?? whole;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
const valueOf = (attributes: string) => /\bw:val\s*=\s*["']([^"']*)["']/.exec(attributes)?.[1];

type Cell = { lines: string[]; line: string; span: number; continues: boolean; nested: boolean };
type Table = { sheet: ImportSheet; row: string[]; column: number; cell: Cell | null; cells: { column: number; cell: Cell }[]; above: Map<number, number> };
/** Deleted or moved text, and the older copy that Word keeps of newer drawings. */
const LEFT_OUT = new Set(["w:del", "w:moveFrom", "mc:Fallback"]);

export function readWord(xml: string, limits: ImportLimits & { tables: number }): ImportSheet[] {
  if (/<!DOCTYPE/i.test(xml.slice(0, 2_000))) throw new ImportRefused(DAMAGED);
  const sheets: ImportSheet[] = [];
  const open: Table[] = [];
  let cells = limits.cells;
  let ignoring = 0;
  let inText = false;
  let outside = "";
  let title = "";

  for (const [, literal, closing, name, attributes, selfClosing, text, stray] of xml.matchAll(TOKEN)) {
    if (stray) throw new ImportRefused(DAMAGED);
    const table = open[open.length - 1];
    const cell = table?.cell ?? null;
    const add = (more: string) => { if (cell) cell.line += more; else if (!table && outside.length < 200) outside += more; };
    if (name === undefined) {
      if (inText && !ignoring) add(literal ?? plain(text ?? ""));
      continue;
    }
    if (LEFT_OUT.has(name) && !selfClosing) ignoring += closing ? -1 : 1;
    if (ignoring) continue;

    if (name === "w:t") inText = !closing && !selfClosing;
    else if (closing) {
      if (name === "w:p") {
        if (cell) { if (cell.line.trim()) cell.lines.push(cell.line.replace(/\s+/g, " ").trim()); cell.line = ""; }
        else if (!table) { if (outside.trim()) title = outside.replace(/\s+/g, " ").trim().slice(0, 80); outside = ""; }
      } else if (name === "w:tc" && table && cell) {
        if (cell.line.trim()) cell.lines.push(cell.line.replace(/\s+/g, " ").trim());
        table.cells.push({ column: table.column, cell });
        table.column += cell.span;
        table.cell = null;
      } else if (name === "w:tr" && table) {
        cells -= endRow(table, limits);
        if (cells < 0) throw new ImportRefused(`The document has more than ${limits.cells.toLocaleString("en")} filled cells. Copy only the resident list to a new document.`);
      } else if (name === "w:tbl") { open.pop(); title = ""; }
    } else if (name === "w:tbl" && !selfClosing) {
      if (sheets.length >= limits.tables) throw new ImportRefused(`The document has more than ${limits.tables} tables. Copy the tables with residents to a new document or to Excel.`);
      if (open.length >= 10) throw new ImportRefused(DAMAGED);
      if (cell) cell.nested = true;
      const sheet: ImportSheet = { name: `Table ${sheets.length + 1}`, title: cell ? "" : title, hidden: false, rows: [], marks: {}, merged: {}, hiddenRows: {}, hiddenColumns: [], problem: null };
      sheets.push(sheet);
      open.push({ sheet, row: [], column: 0, cell: null, cells: [], above: new Map() });
    } else if (name === "w:tr" && table) { table.column = 0; table.cells = []; }
    else if (name === "w:gridBefore" && table && !cell) table.column = Math.min(200, Number(valueOf(attributes)) || 0);
    else if (name === "w:tc" && table && !selfClosing) table.cell = { lines: [], line: "", span: 1, continues: false, nested: false };
    else if (name === "w:gridSpan" && cell) cell.span = Math.min(200, Math.max(1, Number(valueOf(attributes)) || 1));
    else if (name === "w:vMerge" && cell) cell.continues = valueOf(attributes) !== "restart";
    else if (name === "w:br" || name === "w:cr") { if (cell && cell.line.trim()) { cell.lines.push(cell.line.replace(/\s+/g, " ").trim()); cell.line = ""; } else add(" "); }
    else if (name === "w:tab" && !attributes.includes("w:pos")) add(" ");
    else if (name === "w:noBreakHyphen") add("-");
    // A picture of a letter from a symbol font. A question mark in a name must be corrected.
    else if (name === "w:sym") add("?");
  }
  if (open.length || ignoring) throw new ImportRefused(DAMAGED);
  if (!sheets.some((sheet) => sheet.rows.some((row) => row.length))) {
    throw new ImportRefused("The document has no table. Residents can only be read from a table. In Word, select the list and choose Insert, Table, Convert Text to Table, or copy the list into Excel.");
  }
  for (const { rows } of sheets) while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return sheets;
}

/** Puts the cells of a finished row in place. Returns how many hold text. */
function endRow({ sheet, cells, above }: Table, limits: ImportLimits): number {
  if (sheet.problem) return 0;
  const r = sheet.rows.length;
  const row: string[] = [];
  let filled = 0;
  for (const { column, cell } of cells) {
    if (column + cell.span > limits.columns) { sheet.problem = `It has more than ${limits.columns} columns. Copy only the resident columns to a new table.`; break; }
    const text = cell.lines.join(" ");
    const from = cell.continues && !text ? above.get(column) : undefined;
    if (from === undefined) above.set(column, r);
    else sheet.merged[`${r}:${column}`] = [from, column];
    for (let c = column + 1; c < column + cell.span; c++) sheet.merged[`${r}:${c}`] = [from ?? r, column];
    if (cell.nested) sheet.marks[`${r}:${column}`] = "nested";
    else if (cell.lines.length > 1) sheet.marks[`${r}:${column}`] = "lines";
    if (!text) continue;
    while (row.length < column) row.push("");
    row.push(text);
    filled += 1;
  }
  sheet.rows.push(row);
  if (sheet.rows.length > limits.rows) sheet.problem = `It has more than ${limits.rows.toLocaleString("en")} rows. Divide the list over more files.`;
  if (sheet.problem) { sheet.rows = sheet.rows.slice(0, 20); sheet.marks = {}; sheet.merged = {}; }
  return filled;
}
