/** Builds small spreadsheets in memory for the import tests. Everyone in them is invented. */
import * as XLSX from "xlsx";
import { listZip, readZip } from "../../src/services/importFile/unzip.ts";
import { zipSync } from "./zip.ts";

export type Cell = string | number | null | { v?: string | number; t?: string; z?: string; f?: string };
export type SheetInput = { name: string; rows: Cell[][]; merges?: string[]; hidden?: boolean; /** Row numbers as the spreadsheet shows them. */ hiddenRows?: number[]; filter?: string };

export function workbook(sheets: SheetInput[], type: "xlsx" | "biff8" | "ods" = "xlsx"): Buffer {
  const book = XLSX.utils.book_new();
  for (const { name, rows, merges, hiddenRows, filter } of sheets) {
    const sheet: XLSX.WorkSheet = {};
    let width = 1;
    rows.forEach((row, r) => row.forEach((cell, c) => {
      width = Math.max(width, c + 1);
      if (cell === null) return;
      const full = typeof cell === "object" ? cell : { v: cell };
      const { f, ...rest } = full;
      const made = { t: typeof full.v === "number" ? "n" : "s", ...rest } as XLSX.CellObject & { bf?: Uint8Array };
      if (f !== undefined) made.f = f;
      sheet[XLSX.utils.encode_cell({ r, c })] = made;
    }));
    sheet["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, rows.length - 1), c: width - 1 } });
    if (merges) sheet["!merges"] = merges.map((range) => XLSX.utils.decode_range(range));
    if (hiddenRows) { sheet["!rows"] = []; for (const row of hiddenRows) sheet["!rows"][row - 1] = { hidden: true }; }
    if (filter) sheet["!autofilter"] = { ref: filter };
    XLSX.utils.book_append_sheet(book, sheet, name);
  }
  book.Workbook = { Sheets: sheets.map(({ name, hidden }) => ({ name, Hidden: hidden ? 1 : 0 })) };
  return XLSX.write(book, { type: "buffer", bookType: type });
}

/** Hides a row of the last worksheet of an XLS file, which the library itself cannot write. */
export function hideInXls(file: Buffer, row: number): Buffer {
  const container = XLSX.CFB.read(file, { type: "buffer" });
  const stream = XLSX.CFB.find(container, "/Workbook")!;
  const bytes = Buffer.from(stream.content as Uint8Array);
  const record = Buffer.alloc(20);
  record.writeUInt16LE(0x0208, 0);
  record.writeUInt16LE(16, 2);
  record.writeUInt16LE(row - 1, 4);
  record.writeUInt16LE(0x20, 16);
  // Just before the record that ends the worksheet.
  let end = 0;
  for (let at = 0; at + 4 <= bytes.length; at += 4 + bytes.readUInt16LE(at + 2)) if (bytes.readUInt16LE(at) === 0x000a) end = at;
  stream.content = Buffer.concat([bytes.subarray(0, end), record, bytes.subarray(end)]) as never;
  stream.size = (stream.content as unknown as Buffer).length;
  return Buffer.from(XLSX.CFB.write(container, { type: "buffer" }) as Uint8Array);
}
/** Hides rows of a one-sheet ODS file. */
export function hideInOds(file: Buffer, rows: Record<number, "collapse" | "filter">): Buffer {
  const parts = Object.fromEntries([...readZip(file, listZip(file), () => true, 10_000_000)].map(([name, data]) => [name, data.toString("utf8")]));
  let row = 0;
  parts["content.xml"] = parts["content.xml"].replace(/<table:table-row\b/g, (tag) => { row += 1; return rows[row] ? `${tag} table:visibility="${rows[row]}"` : tag; });
  return zipSync(parts);
}

/** The serial number Excel keeps for a date. */
export const serial = (date: string): number => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000) + 25_569;
export const day = (date: string, z = "mm/dd/yyyy"): Cell => ({ v: serial(date), t: "n", z });
