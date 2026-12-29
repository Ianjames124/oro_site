/**
 * Turns what the phone read from a government ID into registration fields.
 *
 * The phone sends text only: the content of a National ID's QR code, or the
 * words its own text recognition found on the card. No image leaves for a
 * third party. The rules for each card live here, in one place, so they can be
 * corrected without a new app.
 *
 * Reading is not proof. The QR code's signature is NOT checked (that needs the
 * PSA's public key from the PSA itself), so nothing here may be shown as "the
 * ID is genuine". A field that is not clear is left empty, or listed in
 * `check` so the resident looks at it again.
 */
import { inflateSync } from "node:zlib";
import { decodeBase45, decodeCbor } from "../utils/cbor.ts";
import type { SupportedIdType } from "../config/constants.ts";

export const READ_SOURCES = ["qr", "text"] as const;
export type ReadSource = (typeof READ_SOURCES)[number];
/** An electronic National ID's QR code carries a small photo, so it can hold up to about 4,300 characters. */
export const MAX_READ_TEXT = 8000;

export type IdFields = {
  first_name: string;
  middle_name: string;
  last_name: string;
  suffix: string;
  birthdate: string;
  place_of_birth: string;
  gender: string;
  address: string;
  id_number: string;
};
export type IdField = keyof IdFields;
export type IdReading = { source: ReadSource; id_type: SupportedIdType; fields: IdFields; check: IdField[] };

const EMPTY: IdFields = {
  first_name: "", middle_name: "", last_name: "", suffix: "", birthdate: "", place_of_birth: "", gender: "", address: "", id_number: "",
};

/** A reason the resident can act on. The message is shown on the phone as written. */
export class UnreadableId extends Error {}

const ID_LABELS: Record<SupportedIdType, string> = {
  national_id: "National ID", drivers_license: "Driver’s License", postal_id: "Postal ID",
};

export function readId(idType: SupportedIdType, source: ReadSource, raw: string): IdReading {
  if (source === "text") return readCardText(idType, raw);
  if (idType !== "national_id") throw new UnreadableId("Only a National ID can be read from its QR code. Take a photo of this ID instead.");
  return readNationalIdQr(raw);
}

// -- Shared cleaning ------------------------------------------------------------

const squeeze = (value: string) => value.replace(/[\p{Z}\s]+/gu, " ").trim();

const SUFFIXES: Record<string, string> = { jr: "Jr.", sr: "Sr.", ii: "II", iii: "III", iv: "IV" };
const suffixOf = (word: string) => SUFFIXES[word.replace(/[.,]/g, "").toLowerCase()] ?? "";

/** Cards print capitals; the barangay record does not. "DELA CRUZ" becomes "Dela Cruz". */
function nameCase(value: string): string {
  return squeeze(value).toLocaleLowerCase("en").replace(/(^|[\s\-.'’(/])(\p{L})/gu, (_all, before: string, letter: string) => before + letter.toLocaleUpperCase("en"));
}

/** The same for places, with a space after every comma: "LEGAZPI,ALBAY" becomes "Legazpi, Albay". */
const placeCase = (value: string) => nameCase(value.replace(/\s*,\s*/g, ", ")).replace(/\b(Of|Ng|Sa)\b/g, (word) => word.toLowerCase());

const NAME = /^[\p{L}][\p{L} .'’-]*$/u;
/** A name with a digit or a stray sign was not read properly, so it is not used. */
const cleanName = (value: string): string => {
  const text = squeeze(value).replace(/^[^\p{L}]+|[^\p{L}.]+$/gu, "");
  return NAME.test(text) && text.length <= 100 ? nameCase(text) : "";
};

/** Takes "Jr." and the like out of a name so it lands in its own box. */
function withoutSuffix(value: string): { name: string; suffix: string } {
  const words = squeeze(value).split(" ");
  const found = words.findIndex((word, index) => index > 0 && suffixOf(word) !== "");
  if (found === -1) return { name: squeeze(value), suffix: "" };
  return { name: words.filter((_word, index) => index !== found).join(" "), suffix: suffixOf(words[found]) };
}

const PARTICLES = new Set(["de", "del", "dela", "delos", "delas", "la", "las", "los", "san", "santa", "sta", "sto", "santo", "von", "van", "di", "da", "y"]);
/** Splits off the last surname, keeping "Dela", "De los" and "San" with it. */
function lastSurname(words: string[]): { before: string[]; surname: string[] } {
  let start = words.length - 1;
  while (start > 1 && PARTICLES.has(words[start - 1].replace(".", "").toLowerCase())) start -= 1;
  return { before: words.slice(0, start), surname: words.slice(start) };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A real past date as YYYY-MM-DD, or "" for anything that could be read two ways. */
function realDate(year: number, month: number, day: number): string {
  const text = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const date = new Date(`${text}T00:00:00Z`);
  if (year < 1900 || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) return "";
  return text <= new Date().toISOString().slice(0, 10) ? text : "";
}

/** Two-digit years on a Postal ID: 05 is 2005 and 90 is 1990. */
const fullYear = (text: string): number => {
  if (text.length === 4) return Number(text);
  const thisYear = new Date().getUTCFullYear();
  const recent = Math.floor(thisYear / 100) * 100 + Number(text);
  return recent > thisYear - 5 ? recent - 100 : recent;
};

/** Every date printed on the card that has only one possible meaning. */
function datesIn(text: string): string[] {
  const found: string[] = [];
  const add = (year: number, month: number, day: number) => { const date = realDate(year, month, day); if (date) found.push(date); };
  for (const [, y, m, d] of text.matchAll(/(?<!\d)(\d{4})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(\d{1,2})(?!\d)/g)) add(Number(y), Number(m), Number(d));
  for (const [, name, d, y] of text.matchAll(/(?<!\p{L})(\p{L}{3,9})\.?\s*(\d{1,2})\s?[,.]?\s?(\d{4})(?!\d)/gu)) {
    const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
    if (month >= 0) add(Number(y), month + 1, Number(d));
  }
  for (const [, d, name, y] of text.matchAll(/(?<!\d)(\d{1,2})[\s-]?(\p{L}{3,9})\.?[\s,-]*(\d{4}|\d{2})(?!\d)/gu)) {
    const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
    if (month >= 0) add(fullYear(y), month + 1, Number(d));
  }
  for (const [, a, b, y] of text.matchAll(/(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/g)) {
    const first = Number(a);
    const second = Number(b);
    if (first > 12) add(Number(y), second, first);
    else if (second > 12 || first === second) add(Number(y), first, second);
  }
  return found;
}

const genderOf = (value: string): string => (/^\s*(m|male|lalaki)\s*$/i.test(value) ? "Male" : /^\s*(f|female|babae)\s*$/i.test(value) ? "Female" : "");
const cardNumber = (value: string): string => value.replace(/\D/g, "").replace(/^(\d{4})(\d{4})(\d{4})(\d{4})$/, "$1-$2-$3-$4");

// -- National ID QR code ----------------------------------------------------------

const NOT_NATIONAL_ID = "That is not the QR code of a National ID. Scan the square code printed on your National ID.";

type Lookup = (key: string) => string;
const lookup = (source: unknown): Lookup => (key) => {
  const value = source instanceof Map ? source.get(key) : source && typeof source === "object" ? (source as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" || typeof value === "number" ? squeeze(String(value)) : "";
};

function readNationalIdQr(raw: string): IdReading {
  const text = raw.trim();
  try {
    if (text.startsWith("{")) {
      // The plastic card and the paper print-out: plain JSON.
      const card = JSON.parse(text) as { Issuer?: unknown; subject?: unknown };
      if (card.Issuer !== "PSA") throw new UnreadableId(NOT_NATIONAL_ID);
      const of = lookup(card.subject);
      return fromQr({ first: of("fName"), middle: of("mName"), last: of("lName"), suffix: of("Suffix"), sex: of("sex"), born: of("DOB"), place: of("POB"), number: of("PCN") });
    }
    if (/^PH\d:/.test(text)) {
      // The electronic National ID: Base45, sometimes compressed, then a signed CBOR record.
      let bytes = decodeBase45(text.slice(4));
      if (bytes[0] === 0x78) bytes = new Uint8Array(inflateSync(bytes, { maxOutputLength: 256 * 1024 }));
      const signed = decodeCbor(bytes);
      const claims = Array.isArray(signed) && signed[2] instanceof Uint8Array ? decodeCbor(signed[2]) : null;
      const card = claims instanceof Map ? claims.get("169") : null;
      if (!(card instanceof Map)) throw new UnreadableId(NOT_NATIONAL_ID);
      const of = lookup(card.get("sb"));
      return fromQr({ first: of("fn"), middle: of("mn"), last: of("ln"), suffix: of("sf"), sex: of("s"), born: of("DOB"), place: of("POB"), number: of("PCN") });
    }
  } catch (error) {
    if (error instanceof UnreadableId) throw error;
    // The text of the QR code is personal, so the reason is never logged with it.
    throw new UnreadableId("The QR code could not be read completely. Hold the phone steady and scan it again.");
  }
  throw new UnreadableId(NOT_NATIONAL_ID);
}

function fromQr(card: Record<"first" | "middle" | "last" | "suffix" | "sex" | "born" | "place" | "number", string>): IdReading {
  const check: IdField[] = [];
  // Some cards print "?" where the name has an Ñ.
  const name = (field: IdField, value: string): string => {
    if (!value.includes("?")) return cleanName(value);
    check.push(field);
    return cleanName(value.replaceAll("?", "ñ"));
  };
  const given = withoutSuffix(card.first);
  const family = withoutSuffix(card.last);
  const fields: IdFields = {
    ...EMPTY,
    first_name: name("first_name", given.name),
    middle_name: name("middle_name", card.middle),
    last_name: name("last_name", family.name),
    suffix: suffixOf(card.suffix) || given.suffix || family.suffix,
    birthdate: datesIn(card.born)[0] ?? "",
    place_of_birth: placeCase(card.place).slice(0, 150),
    gender: genderOf(card.sex),
    id_number: cardNumber(card.number).slice(0, 100),
  };
  if (!fields.first_name || !fields.last_name) throw new UnreadableId(NOT_NATIONAL_ID);
  return { source: "qr", id_type: "national_id", fields, check };
}

// -- Printed words ----------------------------------------------------------------

/** Words that appear on only one of the three cards. */
const MARKS: Record<SupportedIdType, RegExp> = {
  national_id: /philippine\s*identification|pambansang\s*pagkakakilanlan|philsys|phil\s?id\b|apelyido|mga\s*pangalan/i,
  drivers_license: /driver.{0,3}s?\s*licen[sc]e|land\s*transportation|licen[sc]e\s*n[o0]/i,
  postal_id: /postal\s*(identity|id)|philippine\s*postal|phlpost|post\s*office/i,
};

/** A line that is a caption or a heading, never a value. */
const CAPTION = /republic|republika|department|office|corporation|driver.{0,3}s?\s*licen|identification|identity\s*card|pagkakakilanlan|philippine|nationality|date\s*of|birth|kapanganakan|petsa|address|tirahan|licen[sc]e\s*n|expir|valid|agency|blood|eyes|condition|weight|height|signature|sex\b|given|surname|apelyido|pangalan|\bname\b|\bprn\b|issu/i;

function readCardText(idType: SupportedIdType, raw: string): IdReading {
  // The phone sends one row per line and separates columns with a tab.
  const rows = raw.replace(/\r\n?/g, "\n").split("\n").map((row) => row.split("\t").map(squeeze).filter(Boolean)).filter((row) => row.length > 0);
  const lines = rows.map((row) => row.join(" "));
  const text = lines.join("\n");
  if (!MARKS[idType].test(text)) {
    const other = (Object.keys(MARKS) as SupportedIdType[]).find((type) => type !== idType && MARKS[type].test(text));
    throw new UnreadableId(other
      ? `This looks like a ${ID_LABELS[other]}, not a ${ID_LABELS[idType]}. Choose the right ID type or take a photo of the other ID.`
      : `The words of a ${ID_LABELS[idType]} could not be found in this photo. Take a clearer photo, or type your details in the next step.`);
  }
  const reading = idType === "drivers_license" ? driversLicense(lines, text) : idType === "postal_id" ? postalId(lines, text) : nationalIdFront(lines, text);

  const born = birthdateOn(lines);
  reading.fields.birthdate = born.date;
  if (!born.sure) reading.check.push("birthdate");

  const { first_name, last_name, birthdate, id_number } = reading.fields;
  if (![first_name && last_name, birthdate, id_number].some(Boolean)) {
    throw new UnreadableId(`The details on this ${ID_LABELS[idType]} could not be read. Take a clearer photo, or type your details in the next step.`);
  }
  return { source: "text", id_type: idType, fields: reading.fields, check: [...new Set(reading.check)].filter((field) => reading.fields[field] !== "") };
}

/** The date beside or just under the "Date of Birth" caption. Any other date is a last resort and is marked for checking. */
function birthdateOn(lines: string[]): { date: string; sure: boolean } {
  const at = lines.findIndex((line) => /birth|kapanganakan/i.test(line));
  const near = at === -1 ? [] : lines.slice(at, at + 3).filter((line) => !/valid|expir|until|issue[dt]?\s*on/i.test(line));
  for (const line of near) {
    const [date] = datesIn(line);
    if (date) return { date, sure: /\d{4}/.test(line) };
  }
  // Issue and expiry dates are recent, so only a date from at least 15 years ago can be a birth date here.
  const latest = new Date().getUTCFullYear() - 15;
  const others = lines.filter((line) => !/valid|expir|until/i.test(line)).flatMap(datesIn).filter((date) => Number(date.slice(0, 4)) <= latest);
  return { date: others.sort()[0] ?? "", sure: false };
}

type Draft = { fields: IdFields; check: IdField[] };

/** The first line under a caption that is not itself a caption, or the words after the caption on the same line. */
function under(lines: string[], caption: RegExp, accept: (line: string) => string): string {
  const at = lines.findIndex((line) => caption.test(line));
  if (at === -1) return "";
  const beside = accept(lines[at].replace(caption, "").replace(/^[\s:/.-]+/, ""));
  if (beside && !CAPTION.test(beside)) return beside;
  for (const line of lines.slice(at + 1, at + 3)) if (!CAPTION.test(line)) return accept(line);
  return "";
}

/** The lines between the address caption and the next caption. */
function addressUnder(lines: string[]): string {
  const caption = /(tirahan\s*\/?\s*)?address|tirahan/i;
  const at = lines.findIndex((line) => caption.test(line));
  if (at === -1) return "";
  const parts = [lines[at].replace(caption, "").replace(/^[\s:/.-]+/, "")];
  for (const line of lines.slice(at + 1, at + 4)) {
    if (CAPTION.test(line) || /^[A-Z]\d{2}-\d{2}/.test(line) || datesIn(line).length > 0) break;
    parts.push(line);
  }
  const address = squeeze(parts.filter(Boolean).join(" ")).replace(/\s+,/g, ",");
  return /\p{L}{3}/u.test(address) && address.length <= 500 ? placeCase(address) : "";
}

/** Letters that text recognition confuses with digits. Used only where the card always has a digit. */
const digits = (value: string) => value.toUpperCase().replace(/[OQD]/g, "0").replace(/[IL|]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");

function driversLicense(lines: string[], text: string): Draft {
  const fields: IdFields = { ...EMPTY };
  const check: IdField[] = [];
  const names = under(lines, /last\s*name.*?(first\s*name.*?)?(middle\s*name)?$/i, (line) => (line.includes(",") ? line : ""))
    || lines.find((line) => /^[\p{L} .'’-]+,\s*[\p{L} .'’-]+/u.test(line) && !CAPTION.test(line)) || "";
  const [family, given = "", middle = ""] = names.split(",").map(squeeze);
  if (family && given) {
    const person = withoutSuffix(given);
    fields.last_name = cleanName(withoutSuffix(family).name);
    fields.suffix = person.suffix || withoutSuffix(family).suffix;
    if (middle) {
      const last = withoutSuffix(middle);
      fields.suffix ||= last.suffix;
      fields.first_name = cleanName(person.name);
      fields.middle_name = cleanName(last.name);
    } else {
      // "JUAN PEDRO SANTOS": the card does not mark where the first name ends.
      const words = person.name.split(" ");
      const { before, surname } = lastSurname(words);
      fields.first_name = cleanName((before.length > 0 ? before : words).join(" "));
      fields.middle_name = before.length > 0 ? cleanName(surname.join(" ")) : "";
      check.push("first_name", "middle_name");
    }
  }
  const number = text.match(/(?<![A-Z0-9])([A-Z])\s?([0-9OQDILSBZ]{2})\s?[-–—]\s?([0-9OQDILSBZ]{2})\s?[-–—]\s?([0-9OQDILSBZ]{6})(?![A-Z0-9])/i);
  if (number) {
    const printed = `${number[2]}-${number[3]}-${number[4]}`;
    fields.id_number = `${number[1].toUpperCase()}${digits(printed)}`;
    if (digits(printed) !== printed) check.push("id_number");
  }
  fields.gender = genderOf(text.match(/\b(?:PHL|FIL|FILIPINO)\s+([MF])\b/i)?.[1] ?? "");
  fields.address = addressUnder(lines);
  if (fields.address) check.push("address");
  return { fields, check };
}

function postalId(lines: string[], text: string): Draft {
  const fields: IdFields = { ...EMPTY };
  const check: IdField[] = [];
  const whole = under(lines, /first\s*name.*(surname|last\s*name|suffix)|^name\b/i, (line) => line);
  const person = withoutSuffix(whole.replace(/,/g, " "));
  const words = person.name.split(" ").filter(Boolean);
  if (words.length >= 2 && words.every((word) => NAME.test(word))) {
    // Printed as first, middle, surname with nothing between them.
    const { before, surname } = lastSurname(words);
    const inner = before.length > 1 ? lastSurname(before) : { before, surname: [] };
    fields.first_name = cleanName(inner.before.join(" "));
    fields.middle_name = cleanName(inner.surname.join(" "));
    fields.last_name = cleanName(surname.join(" "));
    fields.suffix = person.suffix;
    check.push("first_name", "middle_name", "last_name");
  }
  const number = text.match(/(?<!\d)(\d{4})\s?(\d{4})\s?(\d{4})(?:\s?([A-Z]))?(?![A-Z0-9])/i);
  if (number) fields.id_number = `${number[1]}${number[2]}${number[3]}${number[4] ? ` ${number[4].toUpperCase()}` : ""}`;
  fields.address = addressUnder(lines);
  if (fields.address) check.push("address");
  return { fields, check };
}

function nationalIdFront(lines: string[], text: string): Draft {
  const fields: IdFields = { ...EMPTY };
  const check: IdField[] = [];
  const middle = /(gitnang\s*apelyido\s*\/?\s*)?middle\s*name|gitnang\s*apelyido/i;
  // "Gitnang Apelyido" also contains "Apelyido", so its lines are kept away from the last name.
  const last = under(lines, /^(?!.*gitna)(.*?apelyido\s*\/?\s*)?last\s*name|^(?!.*gitna).*apelyido/i, cleanName);
  const given = withoutSuffix(under(lines, /(mga\s*pangalan\s*\/?\s*)?given\s*names?|mga\s*pangalan/i, cleanName));
  fields.last_name = last;
  fields.first_name = given.name;
  fields.suffix = given.suffix;
  fields.middle_name = under(lines, middle, cleanName);
  const number = text.match(/(?<!\d)(\d{4})\s?[-–—]?\s?(\d{4})\s?[-–—]?\s?(\d{4})\s?[-–—]?\s?(\d{4})(?!\d)/);
  if (number) fields.id_number = number.slice(1, 5).join("-");
  fields.address = addressUnder(lines);
  if (fields.address) check.push("address");
  return { fields, check };
}
