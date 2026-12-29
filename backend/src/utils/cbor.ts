/** Reads the small part of CBOR that a signed National ID QR code uses. Read-only, bounded, no code from the data is run. */
const MAX_DEPTH = 8;

export function decodeCbor(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;

  const take = (count: number): number => {
    const start = at;
    if (count < 0 || start + count > bytes.length) throw new Error("CBOR ends too early.");
    at = start + count;
    return start;
  };
  const length = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return view.getUint8(take(1));
    if (info === 25) return view.getUint16(take(2));
    if (info === 26) return view.getUint32(take(4));
    if (info === 27) {
      const value = view.getBigUint64(take(8));
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR number is too large.");
      return Number(value);
    }
    throw new Error("CBOR length is not supported.");
  };

  const read = (depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Error("CBOR is nested too deeply.");
    const first = view.getUint8(take(1));
    const major = first >> 5;
    const info = first & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      if (info === 26) return view.getFloat32(take(4));
      if (info === 27) return view.getFloat64(take(8));
      throw new Error("CBOR value is not supported.");
    }
    const size = length(info);
    if (major === 0) return size;
    if (major === 1) return -1 - size;
    if (major === 2) { const start = take(size); return bytes.slice(start, start + size); }
    if (major === 3) { const start = take(size); return new TextDecoder().decode(bytes.subarray(start, start + size)); }
    if (major === 6) return read(depth + 1);
    // Every entry takes at least one byte, so a count beyond what is left is a lie.
    if (size > bytes.length - at) throw new Error("CBOR list is longer than its data.");
    if (major === 4) return Array.from({ length: size }, () => read(depth + 1));
    const map = new Map<string, unknown>();
    for (let index = 0; index < size; index += 1) {
      const key = String(read(depth + 1));
      map.set(key, read(depth + 1));
    }
    return map;
  };
  return read(0);
}

const BASE45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

export function decodeBase45(text: string): Uint8Array {
  if (text.length % 3 === 1) throw new Error("Base45 text has a wrong length.");
  const out: number[] = [];
  for (let index = 0; index < text.length; index += 3) {
    const part = [...text.slice(index, index + 3)].map((char) => BASE45.indexOf(char));
    if (part.includes(-1)) throw new Error("Base45 text has a wrong character.");
    const value = part[0] + part[1] * 45 + (part[2] ?? 0) * 2025;
    if (part.length === 3) {
      if (value > 0xffff) throw new Error("Base45 value is too large.");
      out.push(value >> 8, value & 0xff);
    } else {
      if (value > 0xff) throw new Error("Base45 value is too large.");
      out.push(value);
    }
  }
  return Uint8Array.from(out);
}
