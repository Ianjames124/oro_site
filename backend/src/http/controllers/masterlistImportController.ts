/**
 * Importing a resident list in the administrator website: upload, worksheets, columns, review and saving.
 *
 * Only `confirm` writes to the database, through the importer's atomic save. Nothing here stores the file or logs what
 * is in it. Every route needs an administrator, and a file belongs to the one who uploaded it.
 */
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { env } from "../../config/env.ts";
import { badRequest, conflict, notFound, validationFailed } from "../../errors/AppError.ts";
import type { AppEnv } from "../../middleware/auth.ts";
import { paginationSchema, parseBody, parseIdParam, parseQuery, searchSchema, toLimitOffset, z } from "../../middleware/validate.ts";
import { describeColumns, FIELDS, findHeaderRow, FULL_NAME, isField, type Field } from "../../services/importFile/columns.ts";
import * as finish from "../../services/importFile/finish.ts";
import { changeMany, changeRow as applyChange, compare, countRows, describeInDetail, describeRow, describeSheets, FILTERS, findRows, ROW_ACTIONS, startReview as makeReview, type BulkAction, type Review } from "../../services/importFile/review.ts";
import { fieldWords, placeOf, type SheetChoice } from "../../services/importFile/rows.ts";
import { EXTENSIONS, SEPARATORS, type ImportSheet, type Separator } from "../../services/importFile/readFile.ts";
import { readInWorker, writeInWorker } from "../../services/importFile/readInWorker.ts";
import { correctedList, resultReport, reviewReport } from "../../services/importFile/reports.ts";
import type { SheetToWrite } from "../../services/importFile/spreadsheet.ts";
import { CSV_TEMPLATE, TEMPLATES } from "../../services/importFile/templates.ts";
import * as audit from "../../repositories/auditRepository.ts";
import * as sessions from "../../services/importFile/sessions.ts";
import type { ImportSession } from "../../services/importFile/sessions.ts";
import { REQUIRED_COLUMNS } from "../../services/masterlistImport.ts";
import { sha256Hex } from "../../utils/crypto.ts";
import { inTurns, WorkStopped } from "../../utils/turns.ts";
import { failure, ok, okEmpty } from "../respond.ts";

const limits = env.masterlistImport;
const megabytes = Math.round((limits.maxFileBytes / 1_000_000) * 10) / 10;
const TOO_BIG = `The file is larger than ${megabytes} MB. Copy only the resident list to a new workbook, without pictures.`;

/** Stops reading as soon as the request is too large, whatever size it claims to have. */
export const uploadLimit = bodyLimit({ maxSize: limits.maxFileBytes + 10_000, onError: (c) => failure(c, 413, TOO_BIG, "VALIDATION_ERROR") });

export function info(c: Context<AppEnv>) {
  return ok(c, {
    max_bytes: limits.maxFileBytes, max_rows: limits.maxRows, extensions: EXTENSIONS,
    fields: FIELDS.map((key) => ({ key, label: fieldWords(key), required: (REQUIRED_COLUMNS as readonly string[]).includes(key) })),
  }, "Import information loaded.");
}

/** In seconds as well, because the clock of the administrator's computer can be wrong. */
const stay = ({ startedAt }: ImportSession) => {
  const ends = startedAt + limits.maxHours * 3_600_000;
  return { idle_minutes: limits.idleMinutes, ends_at: new Date(ends).toISOString(), seconds_left: Math.max(0, Math.round((ends - Date.now()) / 1000)) };
};
const REFUSED: Record<string, string> = {
  xlsm: "This workbook can hold macros, so it is not opened. In Excel, choose Save As and then Excel Workbook (.xlsx).",
  docm: "This document can hold macros, so it is not opened. In Word, choose Save As and then Word Document (.docx).",
  doc: "Old Word files (.doc) cannot be read reliably. Open the file in Word, choose Save As, and save it as a Word Document (.docx).",
};
export async function upload(c: Context<AppEnv>) {
  const user = c.get("user");
  sessions.assertRoomForSession(user.id);
  let file: unknown;
  let separator: unknown;
  try {
    const form = await c.req.formData();
    file = form.get("file");
    separator = form.get("separator") ?? undefined;
  } catch {
    throw badRequest("The upload was interrupted. Choose the file again.");
  }
  if (!(file instanceof File)) throw badRequest("Choose a file first.");
  if (file.size > limits.maxFileBytes) throw validationFailed(TOO_BIG);
  const name = file.name.replace(/^.*[\\/]/, "").replace(/\p{C}/gu, "").slice(-120);
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "";
  if (!(EXTENSIONS as readonly string[]).includes(extension)) {
    throw validationFailed(REFUSED[extension] ?? "This kind of file cannot be used. Choose an Excel (.xlsx or .xls), Word (.docx), PDF, ODS, CSV, TSV or text (.txt) file.");
  }
  if (separator !== undefined && !(typeof separator === "string" && Object.hasOwn(SEPARATORS, separator))) throw validationFailed("Choose a separator from the list.");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = sha256Hex(bytes);
  const book = await readInWorker(bytes, extension, {
    rows: limits.maxRows, columns: limits.maxColumns, cells: limits.maxCells, sheets: limits.maxSheets, tables: limits.maxTables, pages: limits.maxPages, unpackedBytes: limits.maxUnpackedBytes, memoryMb: limits.memoryMb, seconds: limits.maxSeconds,
  }, separator as Separator | undefined, c.req.raw.signal);
  const session = sessions.openSession(user.id, { name, size: file.size, sha256 }, book);
  const widthOf = (sheet: ImportSheet) => sheet.rows.reduce((most, row) => Math.max(most, row.length), 0);
  let named: { index: number; width: number } | null = null;
  const sheets = book.sheets.map((sheet, index) => {
    const header = sheet.problem ? null : findHeaderRow(sheet);
    if (header?.sure) named = { index, width: widthOf(sheet) };
    return {
      index, name: sheet.name, title: sheet.title ?? "", pages: sheet.pages ?? null, notes: sheet.notes ?? [], hidden: sheet.hidden, problem: sheet.problem,
      // A long table is often divided over several, and only the first one has the column names.
      continues: header && !header.sure && book.unit === "table" && named && named.width === widthOf(sheet) ? named.index : null,
      filled_rows: sheet.problem ? null : sheet.rows.filter((row) => row.some((cell) => cell.trim() !== "")).length,
      header_row: header ? header.row + 1 : null, header_place: header ? placeOf(sheet, header.row) : null, header_sure: header?.sure ?? false,
    };
  });
  return ok(c, { import: { id: session.id, file: { name, size: file.size, format: book.format, unit: book.unit }, separator: book.separator ?? null, notes: book.notes ?? [], ...stay(session), sheets } }, "The file was read. Nothing was saved.");
}

const open = (c: Context<AppEnv>) => sessions.getSession(c.get("user").id, c.req.param("id") ?? "");
function sheetAt(sheets: ImportSheet[], index: number): ImportSheet {
  const sheet = sheets[index];
  if (!sheet) throw validationFailed("That worksheet is not in this file.");
  if (sheet.problem) throw validationFailed(sheet.problem);
  return sheet;
}
/** Row 0 means that no row holds the column names. */
const headerAt = (sheet: ImportSheet, row: number) => {
  if (row === 0) return -1;
  if (!sheet.rows[row - 1]?.some((cell) => cell.trim() !== "")) throw validationFailed("Choose a row that holds the column names.");
  return row - 1;
};
const sheetIndex = z.coerce.number().int().min(0).max(1_000);
const rowNumber = z.coerce.number().int().min(0).max(100_000);
/** Keeps the file open while somebody is still busy with it, and tells how long it can stay. */
export function status(c: Context<AppEnv>) {
  return ok(c, stay(open(c)), "The file is still open.");
}

/** The worksheet as it is, to recognise it and to point out the row with the column names. */
export function rows(c: Context<AppEnv>) {
  const query = parseQuery(c, paginationSchema.extend({ sheet: sheetIndex }));
  const sheet = sheetAt(open(c).book.sheets, query.sheet);
  const { limit, offset } = toLimitOffset(query);
  const page = sheet.rows.slice(offset, offset + limit);
  return ok(c, {
    total: sheet.rows.length, columns: page.reduce((most, row) => Math.max(most, row.length), 0),
    rows: page.map((cells, index) => ({ row: offset + index + 1, place: placeOf(sheet, offset + index), cells: cells.map((cell) => cell.slice(0, 200)) })),
  }, "Worksheet loaded.");
}

export function columns(c: Context<AppEnv>) {
  const query = parseQuery(c, z.object({ sheet: sheetIndex, header_row: rowNumber, like: sheetIndex.optional(), like_row: rowNumber.optional() }));
  const { sheets } = open(c).book;
  const sheet = sheetAt(sheets, query.sheet);
  const like = query.header_row === 0 && query.like !== undefined ? sheetAt(sheets, query.like) : null;
  return ok(c, { columns: describeColumns(sheet, headerAt(sheet, query.header_row), like ? { sheet: like, header: headerAt(like, query.like_row ?? 1) } : undefined) }, "Columns loaded.");
}

const choicesSchema = z.object({
  sheets: z.array(z.object({
    index: sheetIndex, header_row: rowNumber,
    /** In a PDF: the first and the last page to read. */
    pages: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
    columns: z.array(z.object({ index: z.number().int().min(0).max(1_000), field: z.string().refine(isField, "Choose a field from the list.") }).strict()).min(1).max(FIELDS.length),
  }).strict()).min(1).max(100),
}).strict();

function choicesOf(sheets: z.infer<typeof choicesSchema>["sheets"], book: ImportSheet[]): SheetChoice[] {
  const choices = sheets.map(({ index, header_row, pages, columns: chosen }): SheetChoice => {
    const sheet = sheetAt(book, index);
    if (pages && !(sheet.pages && pages[0] <= pages[1] && pages[0] >= sheet.pages[0] && pages[1] <= sheet.pages[1])) throw validationFailed(`${sheet.name}: choose pages from ${sheet.pages?.[0] ?? 1} to ${sheet.pages?.[1] ?? 1}.`);
    const fields = chosen.map(({ field }) => field as Field);
    if (new Set(fields).size !== fields.length || new Set(chosen.map((column) => column.index)).size !== chosen.length) {
      throw validationFailed(`${sheet.name}: two columns are matched to the same information. Choose one of them.`);
    }
    if (fields.includes(FULL_NAME) && fields.some((field) => ["first_name", "middle_name", "last_name"].includes(field))) {
      throw validationFailed(`${sheet.name}: use either the full name, or separate first, middle and last names.`);
    }
    if (!fields.includes(FULL_NAME) && !(fields.includes("first_name") && fields.includes("last_name"))) {
      throw validationFailed(`${sheet.name}: match the columns with the first name and the last name, or the one with the full name.`);
    }
    return { index, header: headerAt(sheet, header_row), columns: Object.fromEntries(chosen.map(({ index: column, field }) => [column, field as Field])), ...(pages ? { pages } : {}) };
  });
  if (new Set(choices.map(({ index }) => index)).size !== choices.length) throw validationFailed("A worksheet was chosen twice.");
  return choices;
}

const wordsOf = (error: unknown) => (error instanceof WorkStopped ? conflict("This file was closed or replaced in the meantime.", { reason: "closed" }) : error);
/** One change after the other. Refused while the list is being saved, and after it was. */
async function working<T>(session: ImportSession, work: (unwanted: () => boolean) => Promise<T>): Promise<T> {
  return sessions.inOrder(session, async () => {
    if (session.saving || session.result) throw conflict("This list is being imported or was imported already.", { reason: "imported" });
    return work(() => !sessions.isOpen(session));
  }).catch((error: unknown) => { throw wordsOf(error); });
}
function reviewOf(session: ImportSession): Review {
  if (!session.review) throw conflict("Match the columns first.", { reason: "no_review" });
  return session.review;
}
const overview = (review: Review) => ({ revision: review.revision, compared_at: new Date(review.comparedAt).toISOString(), counts: countRows(review), sheets: describeSheets(review) });

/** Reads the residents with the chosen columns and compares them. The same columns again keep every correction. */
export async function startReview(c: Context<AppEnv>) {
  const session = open(c);
  const { sheets } = await parseBody(c, choicesSchema);
  return ok(c, await working(session, async (unwanted) => {
    const choices = choicesOf(sheets, session.book.sheets);
    const key = JSON.stringify(choices);
    if (session.review?.key !== key) session.review = await makeReview({ key, book: session.book.sheets, choices, existing: await finish.readMasterlist() }, unwanted);
    return overview(session.review);
  }), "The list was compared with the masterlist. Nothing was saved.");
}

const filterSchema = z.enum(FILTERS).default("all");
/** POST, because a search can hold a name, and addresses end up in logs. */
export async function reviewRows(c: Context<AppEnv>) {
  const review = reviewOf(open(c));
  const body = await parseBody(c, paginationSchema.extend({ search: searchSchema, filter: filterSchema, sheet: sheetIndex.optional() }).strict());
  const found = findRows(review, body);
  const { limit, offset, page, pageSize } = toLimitOffset(body);
  return ok(c, { ...overview(review), rows: found.slice(offset, offset + limit).map((row) => describeRow(review, row)), total: found.length, page, page_size: pageSize }, "Review loaded.");
}
export const reviewRow = (c: Context<AppEnv>) => ok(c, { row: describeInDetail(reviewOf(open(c)), parseIdParam(c, "row")) }, "Row loaded.");

const EDITABLE = FIELDS.filter((field) => field !== FULL_NAME);
const cellText = z.string().max(2_000, "This is too long.");
const changeSchema = z.object({ action: z.enum(ROW_ACTIONS), values: z.partialRecord(z.enum(EDITABLE as [Field, ...Field[]]), cellText).optional() }).strict();
export async function changeRow(c: Context<AppEnv>) {
  const session = open(c);
  const n = parseIdParam(c, "row");
  const { action, values } = await parseBody(c, changeSchema);
  return ok(c, await working(session, async (unwanted) => {
    const review = reviewOf(session);
    applyChange(review, n, action, values);
    review.revision += 1;
    await compare(review, unwanted);
    return { ...overview(review), row: describeInDetail(review, n) };
  }), "Noted. The masterlist did not change.");
}

const rowsTarget = z.object({ rows: z.array(z.number().int().min(1)).min(1).max(limits.maxRows) }).strict();
const target = z.union([rowsTarget, z.object({ sheet: sheetIndex }).strict(), z.object({ search: searchSchema, filter: filterSchema, in_sheet: sheetIndex.optional() }).strict()]);
const bulkSchema = z.object({
  /** Only counts what would happen. */
  dry_run: z.boolean(), revision: z.number().int(),
  change: z.discriminatedUnion("action", [
    z.object({ action: z.literal("purok"), target, value: z.string().trim().min(1, "Enter the purok.").max(100), overwrite: z.boolean() }).strict(),
    z.object({ action: z.literal("date_format"), sheet: sheetIndex, format: z.enum(["mdy", "dmy"]).nullable() }).strict(),
    z.object({ action: z.literal("exclude"), target }).strict(),
    z.object({ action: z.literal("include"), target }).strict(),
    z.object({ action: z.literal("hidden"), kind: z.enum(["hidden", "filtered"]), include: z.boolean() }).strict(),
    z.object({ action: z.literal("skip_duplicates") }).strict(),
    // Only rows that were ticked one by one, never "all of them".
    z.object({ action: z.literal("confirm"), target: z.object({ rows: z.array(z.number().int().min(1)).min(1).max(100) }).strict() }).strict(),
  ]),
}).strict();
export async function changeRows(c: Context<AppEnv>) {
  const session = open(c);
  const { dry_run, revision, change } = await parseBody(c, bulkSchema);
  return ok(c, await working(session, async (unwanted) => {
    const review = reviewOf(session);
    if (review.revision !== revision) throw conflict("The list changed since these numbers were counted. Look at them again.", { reason: "counted_earlier" });
    const effect = await changeMany(review, change as BulkAction, dry_run, unwanted);
    if (!dry_run) { review.revision += 1; await compare(review, unwanted); }
    return { effect, ...overview(review) };
  }), dry_run ? "Counted. Nothing changed." : "Noted. The masterlist did not change.");
}

/** Compares with the masterlist as it is now. Only what this returns can be confirmed. */
export async function finalSummary(c: Context<AppEnv>) {
  const session = open(c);
  return ok(c, await working(session, async (unwanted) => ({ summary: await finish.prepare(session, reviewOf(session), unwanted) })), "Nothing was saved yet.");
}

export async function confirm(c: Context<AppEnv>) {
  const session = open(c);
  const body = await parseBody(c, z.object({ revision: z.number().int(), code: z.string().max(20), keep_name: z.boolean().default(false), confirmed: z.literal(true, "Tick the box to confirm.") }).strict());
  // After any change that is still on its way, so that it cannot slip in between.
  const result = await sessions.inOrder(session, async () => ({ saving: finish.confirmImport(session, c.get("user"), body) })).then(({ saving }) => saving);
  return ok(c, { result }, "The import is complete.");
}

/** For when the answer to a confirmation was lost, also after the server restarted. */
export async function result(c: Context<AppEnv>) {
  const reference = c.req.param("reference") ?? "";
  const found = finish.REFERENCE.test(reference) ? await finish.findResult(reference) : null;
  if (!found) throw notFound("No import with this reference was saved.");
  return ok(c, { result: found }, "The import is complete.");
}

const day = z.string().regex(/^\d{4}-\d\d-\d\d$/, "Choose a date.").refine((text) => { const at = new Date(`${text}T00:00:00Z`); return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text); }, "Choose a real date.").optional();
/** POST, because a search can hold the name of an administrator or a file. */
export async function history(c: Context<AppEnv>) {
  const body = await parseBody(c, paginationSchema.extend({ search: searchSchema, from: day, to: day }).strict());
  if (body.from && body.to && body.from > body.to) throw validationFailed("The first day is after the last day.");
  const { limit, offset, page, pageSize } = toLimitOffset(body);
  const { items, total } = await audit.listImports({ search: body.search, from: body.from, to: body.to, limit, offset });
  return ok(c, { imports: items.map(finish.describeEntry), total, page, page_size: pageSize }, "Import history loaded.");
}

// -- Files to download --------------------------------------------------------------------

const EXCEL = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const attachment = (c: Context<AppEnv>, name: string, content: Uint8Array | string, type = EXCEL) => c.body(content as Uint8Array<ArrayBuffer>, 200, {
  "Content-Type": type, "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff",
});
const written = (sheets: SheetToWrite[]) => writeInWorker(sheets, { memoryMb: limits.memoryMb, seconds: limits.maxSeconds });

export async function template(c: Context<AppEnv>) {
  const name = c.req.param("name") ?? "";
  if (name === "masterlist-template.csv") return attachment(c, name, CSV_TEMPLATE, "text/csv; charset=utf-8");
  if (!Object.hasOwn(TEMPLATES, name)) throw notFound("There is no such file.");
  return attachment(c, name, await written(TEMPLATES[name as keyof typeof TEMPLATES]));
}

/** report: what was found. corrected: the whole list as it is now. Names are only included when that is asked for. */
export async function download(c: Context<AppEnv>) {
  const session = open(c);
  const body = await parseBody(c, z.object({ kind: z.enum(["report", "corrected"]), details: z.boolean().default(false) }).strict());
  const sheets = await working(session, async (unwanted) => {
    const review = reviewOf(session);
    return inTurns<SheetToWrite[]>(body.kind === "corrected" ? correctedList(review) : reviewReport(review, { file: session.file.name, details: body.details }), unwanted);
  });
  return attachment(c, body.kind === "corrected" ? "corrected-list.xlsx" : "review-report.xlsx", await written(sheets));
}

export async function resultFile(c: Context<AppEnv>) {
  const reference = c.req.param("reference") ?? "";
  const found = finish.REFERENCE.test(reference) ? await audit.findImport(reference) : null;
  if (!found) throw notFound("No import with this reference was saved.");
  return attachment(c, `${reference}.xlsx`, await written(resultReport(finish.describeEntry({ id: "", ...found }))));
}

export function close(c: Context<AppEnv>) {
  sessions.closeSession(c.get("user").id, c.req.param("id"));
  return okEmpty(c, "The file was removed from the server.");
}
