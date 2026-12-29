/**
 * Opens the ZIP container of an XLSX or ODS file, within a fixed budget.
 *
 * The sizes written in a ZIP can lie, so every part is unpacked here with a hard limit, and only the parts that hold
 * cell values are handed on. Macros, links to other files, pictures and embedded objects are never unpacked at all.
 */
import { inflateRawSync } from "node:zlib";
import { ImportRefused } from "../../utils/delimitedText.ts";

const MAX_PARTS = 2_000;
const DAMAGED = "The file is damaged and could not be opened. Open it in Excel, save it again and choose the new copy.";
const TOO_LARGE = "The file unpacks to far more data than a resident list needs, so it was not opened. Copy the residents to a new workbook and choose that one.";

export type ZipEntry = { name: string; method: number; packed: number; offset: number; locked: boolean };

export function listZip(bytes: Buffer): ZipEntry[] {
  // The end record is in the last 64 KB, before an optional comment.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new ImportRefused(DAMAGED);
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  if (count > MAX_PARTS || at === 0xffffffff) throw new ImportRefused(TOO_LARGE);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) throw new ImportRefused(DAMAGED);
    const nameLength = bytes.readUInt16LE(at + 28);
    entries.push({
      name: bytes.toString("utf8", at + 46, at + 46 + nameLength).replaceAll("\\", "/").replace(/^\/+/, ""),
      locked: (bytes.readUInt16LE(at + 8) & 1) === 1, method: bytes.readUInt16LE(at + 10), packed: bytes.readUInt32LE(at + 20), offset: bytes.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return entries;
}

/** The wanted parts, unpacked. Together they may hold at most `budget` bytes. */
export function readZip(bytes: Buffer, entries: ZipEntry[], wanted: (name: string) => boolean, budget: number): Map<string, Buffer> {
  const parts = new Map<string, Buffer>();
  let left = budget;
  for (const entry of entries) {
    if (!wanted(entry.name) || parts.has(entry.name)) continue;
    if (entry.locked) throw new ImportRefused("The file is protected with a password. Remove the password in Excel, save it and choose it again.");
    if (entry.offset + 30 > bytes.length || bytes.readUInt32LE(entry.offset) !== 0x04034b50) throw new ImportRefused(DAMAGED);
    const start = entry.offset + 30 + bytes.readUInt16LE(entry.offset + 26) + bytes.readUInt16LE(entry.offset + 28);
    const packed = bytes.subarray(start, start + entry.packed);
    if (packed.length !== entry.packed) throw new ImportRefused(DAMAGED);
    let content: Buffer;
    if (entry.method === 0) content = packed;
    else if (entry.method === 8) {
      try {
        content = inflateRawSync(packed, { maxOutputLength: Math.max(1, left) });
      } catch (error) {
        throw new ImportRefused((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? TOO_LARGE : DAMAGED);
      }
    } else throw new ImportRefused(DAMAGED);
    left -= content.length;
    if (left < 0) throw new ImportRefused(TOO_LARGE);
    parts.set(entry.name, content);
  }
  return parts;
}
