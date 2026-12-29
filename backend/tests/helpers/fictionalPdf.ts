/** Draws fictional PDFs. Every person in them is invented. Positions count from the top left of a Letter page, in points. */
import { once } from "node:events";
import { createDeflate } from "node:zlib";
import { degrees, PDFDocument, PDFHexString, PDFName, setTextRenderingMode, StandardFonts, TextRenderingMode, type PDFFont, type PDFPage } from "pdf-lib";

export const HEADS = ["Resident Code", "Last Name", "First Name", "Birthdate", "Address"];
export const WIDTHS = [80, 100, 110, 80, 150];
const TOP = 792;
export type Pen = {
  text: (x: number, y: number, words: string, size?: number) => void;
  line: (x0: number, y0: number, x1: number, y1: number) => void;
  width: (words: string, size?: number) => number;
  page: PDFPage; document: PDFDocument; font: PDFFont;
};
export async function pdfOf(...pages: ((pen: Pen) => void | Promise<void>)[]): Promise<Buffer> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const draw of pages) {
    const page = document.addPage([612, TOP]);
    await draw({
      page, document, font, width: (words, size = 9) => font.widthOfTextAtSize(words, size),
      text: (x, y, words, size = 9) => page.drawText(words, { x, y: TOP - y, size, font }),
      line: (x0, y0, x1, y1) => page.drawLine({ start: { x: x0, y: TOP - y0 }, end: { x: x1, y: TOP - y1 }, thickness: 0.5 }),
    });
  }
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

export type TableStyle = { x?: number; y?: number; widths?: number[]; ruled?: boolean; height?: number; size?: number };
/** One table. A cell with line breaks is written on that many lines. Returns where it ends. */
export function drawTable(pen: Pen, rows: string[][], { x = 40, y = 60, widths = WIDTHS, ruled = true, height = 18, size = 9 }: TableStyle = {}): number {
  const full = widths.reduce((sum, width) => sum + width, 0);
  let top = y;
  for (const row of rows) {
    const lines = Math.max(...row.map((cell) => cell.split("\n").length));
    const bottom = top + height + (lines - 1) * (size + 2);
    let left = x;
    row.forEach((cell, index) => {
      cell.split("\n").forEach((words, line) => { if (words) pen.text(left + 4, top + size + 3 + line * (size + 2), words, size); });
      if (ruled) pen.line(left, top, left, bottom);
      left += widths[index];
    });
    if (ruled) { pen.line(x + full, top, x + full, bottom); pen.line(x, top, x + full, top); pen.line(x, bottom, x + full, bottom); }
    top = bottom;
  }
  return top;
}

/** A page that holds only a picture, as a scanner makes it. With `hidden`, text recognised by the scanner lies behind it. */
export const scanned = (hidden?: string[][]) => async ({ page, document, font }: Pen): Promise<void> => {
  const dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  page.drawImage(await document.embedPng(dot), { x: 0, y: 0, width: 612, height: TOP });
  if (!hidden) return;
  page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
  hidden.forEach((row, r) => row.forEach((cell, c) => page.drawText(cell, { x: 40 + c * 100, y: 700 - r * 18, size: 9, font })));
};
export const sideways = (rows: string[][]) => ({ page, font }: Pen): void => {
  rows.forEach((row, r) => row.forEach((cell, c) => page.drawText(cell, { x: 100 + r * 18, y: 40 + c * 120, size: 9, font, rotate: degrees(90) })));
};

/** Asks for a password. There is none that opens it. */
export async function locked(): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.addPage();
  const bytes = PDFHexString.of("ab".repeat(32));
  document.context.trailerInfo.Encrypt = document.context.register(document.context.obj({ Filter: "Standard", V: 1, R: 2, O: bytes, U: bytes, P: -4 }));
  document.context.trailerInfo.ID = document.context.obj([bytes, bytes]);
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

/** A small file that becomes `megabytes` large when it is read. */
export async function swelling(megabytes: number): Promise<Buffer> {
  const document = await PDFDocument.create();
  const page = document.addPage();
  // In pieces, so that making it does not need the memory itself.
  const packer = createDeflate({ level: 1 });
  const packed: Buffer[] = [];
  packer.on("data", (piece: Buffer) => packed.push(piece));
  const blank = Buffer.alloc(1_000_000, " ");
  for (let i = 0; i < megabytes; i++) if (!packer.write(blank)) await once(packer, "drain");
  packer.end();
  await once(packer, "end");
  const content = Buffer.concat(packed);
  page.node.set(PDFName.of("Contents"), document.context.register(document.context.stream(content, { Filter: "FlateDecode", Length: content.length })));
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

/** With a script that runs when the file is opened, a link and an attached file. */
export async function withExtras(rows: string[][]): Promise<Buffer> {
  const document = await PDFDocument.load(await pdfOf((pen) => { drawTable(pen, rows); }));
  document.addJavaScript("start", "app.alert('This must never run')");
  document.catalog.set(PDFName.of("OpenAction"), document.context.obj({ S: "URI", URI: "http://127.0.0.1:9/never" }));
  await document.attach(Buffer.from("never opened"), "attached.txt", { mimeType: "text/plain" });
  return Buffer.from(await document.save({ useObjectStreams: false }));
}

const LAST = ["DELA CRUZ", "Santos", "PEÑA", "O'Brien", "Reyes-Lim", "De los Reyes", "García"];
const FIRST = ["JUAN MIGUEL", "Maria Clara", "Niño", "Ma. Theresa", "José"];
/** `count` invented residents, each with another code. */
export const residents = (count: number, from = 1): string[][] => Array.from({ length: count }, (_, index) => {
  const n = from + index;
  return [String(n).padStart(5, "0"), LAST[n % 7], FIRST[n % 5], `${String((n % 12) + 1).padStart(2, "0")}/${String((n % 28) + 1).padStart(2, "0")}/${1950 + (n % 50)}`, `${n} Sampaguita St.`];
});
