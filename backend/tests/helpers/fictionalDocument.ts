/** Builds small Word documents in memory for the import tests. Everyone in them is invented. */
import { zipSync } from "./zip.ts";

const safe = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
export const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${safe(text)}</w:t></w:r></w:p>`;
/** A cell: its text, or its text with cell properties, such as a merge. */
export type WordCell = string | { text?: string; props?: string; inside?: string };
export const table = (rows: WordCell[][]) => `<w:tbl><w:tblPr/>${rows.map((row) => `<w:tr>${row.map((cell) => {
  const { text = "", props = "", inside } = typeof cell === "string" ? { text: cell } : cell;
  return `<w:tc><w:tcPr>${props}</w:tcPr>${inside ?? p(text)}</w:tc>`;
}).join("")}</w:tr>`).join("")}</w:tbl>`;
export const xmlOf = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`;
export const wordDocument = (body: string, more: Record<string, string> = {}) => zipSync({ "[Content_Types].xml": "<Types/>", "word/document.xml": xmlOf(body), ...more });
