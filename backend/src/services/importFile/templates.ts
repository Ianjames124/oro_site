/** Blank templates and invented examples. The columns come from the importer itself, so they always fit it. */
import { REQUIRED_COLUMNS } from "../masterlistImport.ts";
import type { Field } from "./columns.ts";
import { LIST_FIELDS } from "./reports.ts";
import { fieldWords } from "./rows.ts";
import type { SheetToWrite } from "./spreadsheet.ts";

const HOW: Partial<Record<Field, [how: string, example: string]>> = {
  first_name: ["All first names, as on the birth certificate or ID. Keep Ñ, accents, hyphens and apostrophes.", "Maria Niña"],
  middle_name: ["The full middle name if you know it, otherwise the initial. Leave it blank when there is none; do not write N/A.", "Santos"],
  last_name: ["The whole last name, with De, Dela or San when it belongs to it.", "Dela Peña"],
  suffix: ["Only Jr., Sr., II, III and so on. Leave it blank when there is none.", "Jr."],
  birthdate: ["Year-month-day, so that day and month cannot be mixed up. Leave it blank when it is not known.", "1985-03-14 is March 14, 1985"],
  purok: ["The purok, the same way for everybody.", "1"],
  address: ["Street, block and lot.", "12 Sample Street"],
  house_no: ["Only when it is not part of the address.", "12"],
  resident_code: ["The barangay's own number for this resident, with its zeros. Two residents can never have the same code. Leave it blank when there is none.", "00042"],
  masterlist_status: ["Active, Inactive, Moved out or Deceased. Blank means Active.", "Active"],
  contact_number: ["Starts with 0. Leave it blank when there is none.", "09170000001"],
  gender: ["Male or Female.", "Female"], civil_status: ["Single, Married, Widowed or Separated.", "Married"],
  place_of_birth: ["City or municipality.", "Legazpi City"], nationality: ["", "Filipino"], occupation: ["", "Teacher"], educational_attainment: ["The highest level finished.", "High School Graduate"],
  height: ["With the unit.", "155 cm"], weight: ["Only the number.", "52.5"], weight_unit: ["kg or lb.", "kg"],
};
const needed = (field: Field) => (REQUIRED_COLUMNS as readonly string[]).includes(field);
const heading = LIST_FIELDS.map((field) => `${fieldWords(field)} (${needed(field) ? "required" : "optional"})`);
const widths = LIST_FIELDS.map((field, index) => Math.max(heading[index].length + 2, field === "address" ? 34 : 14));

const instructions: SheetToWrite = {
  name: "Instructions", widths: [26, 14, 74, 34],
  rows: [
    ["How to use this template", "", "", ""],
    ["1. Write one resident per row in the worksheet Residents. Do not change its first row.", "", "", ""],
    ["2. Leave a cell blank when something is not known. Do not guess.", "", "", ""],
    ["3. Do not merge cells and do not use formulas. The cells are prepared as text, so 00042 keeps its zeros.", "", "", ""],
    ["4. This file will hold personal information. Keep it private and do not send it through group chats.", "", "", ""],
    ["5. In the admin website choose Residents, Import masterlist. You can review everything before anything is saved.", "", "", ""],
    ["", "", "", ""],
    ["Column", "Must be filled", "How to write it", "Example"],
    ...LIST_FIELDS.map((field) => [fieldWords(field), needed(field) ? "Required" : "Optional", HOW[field]?.[0] ?? "", HOW[field]?.[1] ?? ""]),
  ],
};

type Person = Partial<Record<Field, string>>;
const list = (name: string, people: Person[], textUntil = 0): SheetToWrite => ({ name, widths, textUntil, rows: [heading, ...people.map((person) => LIST_FIELDS.map((field) => person[field] ?? ""))] });
const p = (code: string, first_name: string, middle_name: string, last_name: string, birthdate: string, purok: string, more: Person = {}): Person => ({ resident_code: code, first_name, middle_name, last_name, birthdate, purok, address: `${Number(code) || 9} Sample Street`, ...more });
const NOTICE = (text: string[]): SheetToWrite => ({ name: "About this file", widths: [110], rows: [["Everyone in this file is invented. Use it only to practice, never on the real masterlist."], ...text.map((line) => [line])] });

export const TEMPLATE_ROWS = 1_000;
const SAMPLE = [
  list("Purok 1", [
    p("00001", "MARIA NIÑA", "SANTOS", "DELA PEÑA", "1985-03-14", "1", { gender: "Female", civil_status: "Married", contact_number: "09170000001" }), p("00002", "José", "Rizaldo", "Sampleño", "1990-12-01", "1", { gender: "Male" }),
    p("00003", "Ana-Lucia", "", "Testado-Reyes", "2001-02-28", "1"), p("00004", "Juan Miguel", "D.", "De los Ejemplos", "1978-07-09", "1", { suffix: "Jr." }), p("00005", "Luz", "O'Sample", "D'Imbento", "1966-10-30", "1", { masterlist_status: "Inactive" }),
  ]),
  list("Purok 2", [
    p("00006", "PEDRO", "", "SAN SAMPLE", "1955-01-06", "2", { suffix: "SR." }), p("00007", "Chloé", "Peñas", "Halimbawa", "1999-09-19", "2"), p("00008", "Ma. Theresa", "Likha", "Kathang-Isip", "1988-04-23", "2", { occupation: "Teacher" }),
    p("00009", "Ramón", "", "Imbentado", "1972-11-11", "2", { suffix: "III" }), p("", "Baby Girl", "", "Sampleño", "", "2"),
  ]),
];
const PRACTICE = [list("Practice", [
  p("00101", "Carlo", "", "Praktis", "1980-05-05", "1"), p("00101", "CARLO", "", "PRAKTIS", "1980-05-05", "1", { address: "101 Sample Street" }), p("00102", "Elena", "", "Subok", "03/04/1985", "1"), p("00103", "Dario", "", "Subok", "25/12/1985", "1"),
  p("00104", "Fe", "", "", "1970-01-31", "1"), p("00105", "Gina", "", "Walang-Purok", "1992-06-15", ""), p("00106", "Hector", "", "Unang-Code", "1983-08-08", "1"), p("00106", "Irma", "", "Ikalawang-Code", "1984-09-09", "1"),
  p("00107", "Niño", "", "Peñaranda", "", "1"), p("00108", "Nino", "", "Penaranda", "", "1"), p("00109", "Karen", "N/A", "Pagsusulit", "1991-02-30", "1"), p("00110", "Lito", "", "Maayos", "1975-12-12", "1"),
])];

export const TEMPLATES = {
  "masterlist-template.xlsx": [list("Residents", [], TEMPLATE_ROWS), instructions],
  "masterlist-sample.xlsx": [...SAMPLE, NOTICE(["It shows names in capital letters, Ñ, accents, apostrophes, hyphens, names of more than one word, suffixes and two puroks. Every row should be ready to import."])],
  "masterlist-practice.xlsx": [...PRACTICE, NOTICE(["It holds mistakes on purpose, to practice the review:", "a repeated resident; birthdates that can mean two days, and one that only fits day/month/year; a missing last name; a missing purok;", "two people with the same resident code; two names that differ only in Ñ; N/A as a middle name; and February 30."])],
} satisfies Record<string, SheetToWrite[]>;
/** The names that the command-line importer uses, which the website recognises as well. */
export const CSV_TEMPLATE = `\uFEFF${LIST_FIELDS.join(",")}\r\n`;
