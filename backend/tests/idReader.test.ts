/** Reading IDs. Every person, number and address here is made up. */
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { philippineMobile, phoneSchema } from "../src/middleware/validate.ts";
import { readId, UnreadableId } from "../src/services/idReader.ts";
import { decodeCbor } from "../src/utils/cbor.ts";

// -- A small writer, so the tests do not check the reader against itself --------------
const head = (major: number, size: number) => size < 24 ? Buffer.from([(major << 5) | size]) : size < 256 ? Buffer.from([(major << 5) | 24, size]) : Buffer.from([(major << 5) | 25, size >> 8, size & 255]);
function cbor(value: unknown): Buffer {
  if (typeof value === "number") return head(0, value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = [...(value as Map<unknown, unknown>)];
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
const map = (value: Record<string, unknown>) => new Map(Object.entries(value));
const SIGNS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
function base45(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 2) {
    const two = i + 1 < bytes.length;
    const n = two ? bytes[i] * 256 + bytes[i + 1] : bytes[i];
    out += SIGNS[n % 45] + SIGNS[Math.floor(n / 45) % 45] + (two ? SIGNS[Math.floor(n / 2025)] : "");
  }
  return out;
}
const PERSON = { fn: "MARIA CLARA", mn: "REYES", ln: "DELA CRUZ", sf: "", s: "Female", DOB: "1994-03-07", POB: "City of Legazpi,Albay", PCN: "1234567890123456", BF: "[1,9]" };
const signed = (person: Record<string, unknown> = PERSON) => cbor([
  cbor(new Map([[1, 8]])), new Map(), cbor(new Map<unknown, unknown>([[1, "PH"], [169, map({ d: "2023-01-05", i: "PSA", img: Buffer.alloc(400, 7), sb: map(person) })]])), Buffer.alloc(64, 1),
]);
const card = (subject: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => JSON.stringify({
  DateIssued: "05 January 2023", Issuer: "PSA",
  subject: { Suffix: "", lName: "DELA CRUZ", fName: "JUAN", mName: "SANTOS", sex: "Male", BF: "[1,9]", DOB: "January 09, 1990", POB: "City of Legazpi,Albay", PCN: "1234-5678-9012-3456", ...subject },
  alg: "EDDSA", signature: "x", ...more,
});

test("the National ID card's QR code fills the name, birth date, birthplace and number", () => {
  const { fields, check, source } = readId("national_id", "qr", card());
  assert.equal(source, "qr");
  assert.deepEqual(fields, { first_name: "Juan", middle_name: "Santos", last_name: "Dela Cruz", suffix: "", birthdate: "1990-01-09",
    place_of_birth: "City of Legazpi, Albay", gender: "Male", address: "", id_number: "1234-5678-9012-3456" });
  assert.deepEqual(check, []);
});

test("a lost Ñ is put back and marked for checking, and a suffix inside a name goes to its own box", () => {
  const read = readId("national_id", "qr", card({ lName: "PE?A", fName: "JOSE JR." }));
  assert.equal(read.fields.last_name, "Peña");
  assert.equal(read.fields.first_name, "Jose");
  assert.equal(read.fields.suffix, "Jr.");
  assert.deepEqual(read.check, ["last_name"]);
});

test("the electronic National ID is read, compressed or not", () => {
  for (const bytes of [signed(), deflateSync(signed())]) {
    const { fields } = readId("national_id", "qr", `PH1:${base45(bytes)}`);
    assert.equal(`${fields.first_name}|${fields.middle_name}|${fields.last_name}`, "Maria Clara|Reyes|Dela Cruz");
    assert.equal(fields.birthdate, "1994-03-07");
    assert.equal(fields.gender, "Female");
    assert.equal(fields.id_number, "1234-5678-9012-3456");
  }
});

test("other QR codes, cut ones and harmful ones are refused in plain words", () => {
  const whole = `PH1:${base45(signed())}`;
  for (const bad of ["https://example.com", "{", card({}, { Issuer: "ME" }), card({ fName: "", lName: "" }), "PH1:", whole.slice(0, 200), "PH1:" + "A".repeat(300)]) {
    assert.throws(() => readId("national_id", "qr", bad), (error: Error) => error instanceof UnreadableId && /QR code/.test(error.message) && !/DELA|CBOR|Base45/i.test(error.message), bad.slice(0, 30));
  }
  assert.throws(() => readId("postal_id", "qr", card()), /Only a National ID/);
  // A tiny file that unpacks to a huge one stops at the limit.
  assert.throws(() => readId("national_id", "qr", `PH1:${base45(deflateSync(Buffer.alloc(5_000_000)))}`), UnreadableId);
  // A list that claims to be longer than its data, and one nested without end.
  assert.throws(() => decodeCbor(Uint8Array.from([0x9a, 0xff, 0xff, 0xff, 0xff])));
  assert.throws(() => decodeCbor(new Uint8Array(500).fill(0x81)));
});

const LICENSE = `REPUBLIC OF THE PHILIPPINES
DEPARTMENT OF TRANSPORTATION
LAND TRANSPORTATION OFFICE
NON-PROFESSIONAL DRIVER'S LICENSE
Last Name, First Name, Middle Name
DELA CRUZ, JUAN PEDRO DE LEON
Nationality\tSex\tDate of Birth\tWeight (kg)\tHeight(m)
PHL\tM\t1990/01/09\t70\t1.70
Address
12 PUROK 2 BRGY 34 ORO SITE,
LEGAZPI CITY, ALBAY
License No.\tExpiration Date\tAgency Code
N01-12-345678\t2032/01/09\tN01`;

test("a driver's license gives the name, birth date, sex, address and number", () => {
  const { fields, check } = readId("drivers_license", "text", LICENSE);
  assert.deepEqual(fields, { first_name: "Juan Pedro", middle_name: "De Leon", last_name: "Dela Cruz", suffix: "", birthdate: "1990-01-09",
    place_of_birth: "", gender: "Male", address: "12 Purok 2 Brgy 34 Oro Site, Legazpi City, Albay", id_number: "N01-12-345678" });
  // The card does not show where the first name ends, so the resident checks it.
  assert.deepEqual(check, ["first_name", "middle_name", "address"]);
});

test("letters read in place of digits are corrected only in the license number, and marked", () => {
  const read = readId("drivers_license", "text", LICENSE.replace("N01-12-345678", "NO1-I2-34567B"));
  assert.equal(read.fields.id_number, "N01-12-345678");
  assert.ok(read.check.includes("id_number"));
  assert.equal(read.fields.last_name, "Dela Cruz");
});

const POSTAL = `REPUBLIC OF THE PHILIPPINES
PHILIPPINE POSTAL CORPORATION
POSTAL IDENTITY CARD
First Name  Middle Name  Surname, Suffix
JUAN SANTOS DELA CRUZ JR
Address
PUROK 3 ORO SITE LEGAZPI CITY
Date of Birth\tNationality\tIssuing Post Office
09 Jan 90\tFilipino\tLegazpi CPO
PRN 100141234567 P
Valid Until 15 Feb 28`;

test("a Postal ID gives the name to check, the birth date, the address and the number", () => {
  const { fields, check } = readId("postal_id", "text", POSTAL);
  assert.equal(`${fields.first_name}|${fields.middle_name}|${fields.last_name}|${fields.suffix}`, "Juan|Santos|Dela Cruz|Jr.");
  assert.equal(fields.birthdate, "1990-01-09");
  assert.equal(fields.id_number, "100141234567 P");
  assert.equal(fields.address, "Purok 3 Oro Site Legazpi City");
  assert.deepEqual(check, ["first_name", "middle_name", "last_name", "address", "birthdate"]);
  // With no birth date caption, the expiry date is never used in its place.
  assert.equal(readId("postal_id", "text", POSTAL.replace("Date of Birth", "Dxx").replace("09 Jan 90", "")).fields.birthdate, "");
});

test("the front of a National ID adds the address that its QR code leaves out", () => {
  const { fields } = readId("national_id", "text", `REPUBLIKA NG PILIPINAS
PAMBANSANG PAGKAKAKILANLAN
Philippine Identification Card
1234-5678-9012-3456
Apelyido/Last Name
DELA CRUZ
Mga Pangalan/Given Names
JUAN PEDRO
Gitnang Apelyido/Middle Name
SANTOS
Petsa ng Kapanganakan/Date of Birth
JANUARY 09, 1990
Tirahan/Address
12 PUROK 2, ORO SITE, CITY OF LEGAZPI, ALBAY`);
  assert.equal(`${fields.first_name}|${fields.middle_name}|${fields.last_name}`, "Juan Pedro|Santos|Dela Cruz");
  assert.equal(fields.birthdate, "1990-01-09");
  assert.equal(fields.id_number, "1234-5678-9012-3456");
  assert.equal(fields.address, "12 Purok 2, Oro Site, City of Legazpi, Albay");
});

test("an unclear field stays empty instead of being guessed", () => {
  // The day and month could be swapped, and the name has a digit in it.
  const read = readId("drivers_license", "text", "LAND TRANSPORTATION OFFICE\nDELA CRU2, JUAN\n03/04/1990\nN01-12-345678");
  assert.equal(read.fields.birthdate, "");
  assert.equal(read.fields.last_name, "");
  assert.equal(read.fields.id_number, "N01-12-345678");
});

test("the wrong card and an unreadable photo are explained", () => {
  assert.throws(() => readId("postal_id", "text", LICENSE), /looks like a Driver’s License, not a Postal ID/);
  assert.throws(() => readId("postal_id", "text", "a receipt\ntotal 120"), /could not be found in this photo/);
  assert.throws(() => readId("drivers_license", "text", "LAND TRANSPORTATION OFFICE"), /could not be read/);
});

test("every way of typing a mobile number is stored as one form", () => {
  for (const typed of ["09171234567", "0917 123 4567", "+63 917-123-4567", "639171234567", "0063 917 123 4567", "(0917) 123.4567"]) {
    assert.equal(philippineMobile(typed), "09171234567", typed);
    assert.equal(phoneSchema.parse(typed), "09171234567");
  }
  for (const wrong of ["", "12345", "0528201234", "0917123456", "091712345678", "0917123456a"]) assert.equal(phoneSchema.safeParse(wrong).success, false, wrong);
});
