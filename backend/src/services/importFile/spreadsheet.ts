/** Writes a small Excel workbook. Runs inside importWorker.ts, never in the server's own thread. */
import * as XLSX from "xlsx";

export type SheetToWrite = { name: string; rows: string[][]; /** In characters, per column. */ widths: number[]; /** Prepared as text down to this row, so that a code typed later keeps its zeros. */ textUntil?: number };

/**
 * Every cell is text and is formatted as text. So 00042 keeps its zeros, a date is not turned around, and something
 * like =1+1 is shown and never calculated. There are no formulas, macros or links in these files.
 */
export function writeSpreadsheet(sheets: SheetToWrite[]): Uint8Array {
  const book = XLSX.utils.book_new();
  for (const { name, rows, widths, textUntil = 0 } of sheets) {
    const columns = Math.max(1, widths.length, ...rows.map((row) => row.length));
    const data: XLSX.CellObject[][] = [];
    for (let r = 0; r < Math.max(rows.length, textUntil); r++) {
      const row: XLSX.CellObject[] = [];
      for (let c = 0; c < columns; c++) {
        // 32,767 characters is the most that Excel takes. Control characters would make the file unreadable.
        const text = (rows[r]?.[c] ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").slice(0, 32_000);
        if (text) row[c] = { t: "s", v: text, z: "@" };
        else if (r < textUntil) row[c] = { t: "z", z: "@" };
      }
      data.push(row);
    }
    const sheet = { "!data": data, "!ref": XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, data.length - 1), c: columns - 1 } }), "!cols": widths.map((wch) => ({ wch })) };
    XLSX.utils.book_append_sheet(book, sheet as unknown as XLSX.WorkSheet, name.slice(0, 31));
  }
  return new Uint8Array(XLSX.write(book, { type: "buffer", bookType: "xlsx", bookSST: true, compression: true, sheetStubs: true } as XLSX.WritingOptions) as Buffer);
}
