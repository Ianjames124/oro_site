/**
 * The last step: what will be saved, the confirmation, and the import itself.
 *
 * Saving is the importer's own atomic save. It locks the masterlist, compares everything once more and writes only
 * when the result is still exactly what was confirmed. A reference in the audit trail makes repeating it harmless.
 */
import { randomInt } from "node:crypto";
import { withTransaction } from "../../database/transaction.ts";
import { AppError, conflict, serviceUnavailable, validationFailed } from "../../errors/AppError.ts";
import { signalAfter } from "../../realtime/events.ts";
import * as audit from "../../repositories/auditRepository.ts";
import * as residents from "../../repositories/residentRepository.ts";
import type { ComparableResident } from "../../repositories/residentRepository.ts";
import type { AuthenticatedUser } from "../../types/models.ts";
import { manilaDate } from "../../utils/datetime.ts";
import { AlreadyImported, ImportRefused, saveImport } from "../masterlistImport.ts";
import { bindingOf, compare, countRows, distinctRows, entriesOf, useRecords, type Review } from "./review.ts";
import type { ImportSession } from "./sessions.ts";

/** The database itself refuses any change while the list is only being looked over. */
export const readMasterlist = (): Promise<ComparableResident[]> => withTransaction(async (client) => {
  await client.query("SET TRANSACTION READ ONLY");
  return residents.listForComparison(client);
});

const LETTERS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const newReference = () => `IMP-${manilaDate().replaceAll("-", "")}-${Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join("")}`;
export const REFERENCE = /^IMP-\d{8}-[2-9A-Z]{8}$/;

/** Compares with the masterlist as it is now, and says what would be saved. Nothing is saved yet. */
export async function prepare(session: ImportSession, review: Review, unwanted: () => boolean) {
  useRecords(review, await readMasterlist());
  await compare(review, unwanted, await bindingOf(review, session.file.sha256, unwanted));
  const counts = countRows(review);
  const adding = review.plan!.toAdd.length;
  const ready = counts.open === 0 && adding > 0;
  review.final = ready ? { revision: review.revision, code: review.plan!.code, reference: newReference() } : null;
  return {
    file: session.file.name, history_name: historyName(session.file.name), sheets: review.sheets.map(({ name }) => name), revision: review.revision, code: review.final?.code ?? null, reference: review.final?.reference ?? null,
    counts: { reviewed: counts.total, adding, existing: counts.existing, skipped: counts.skipped, excluded: counts.excluded, held: counts.held, left_out: counts.left_out, open: counts.open, distinct: counts.distinct, edited: counts.edited, no_birthdate: counts.no_birthdate },
  };
}

/**
 * The file name as the history keeps it, for somebody who looks for a list later. Such names can hold a person's
 * address or number, so those are taken out, and the administrator can leave the name out altogether.
 */
export const historyName = (name: string): string => name.normalize("NFC").replace(/[\p{C}\p{Zl}\p{Zp}<>"]/gu, "").replace(/[^\s@]+@[^\s@]+\.[^\s@.]+/g, "…")
  // Long numbers, but not a date such as 2026-12-01.
  .split(/((?<!\d-?)(?:19|20)\d\d-[01]\d-[0-3]\d(?!-?\d))/).map((part, index) => (index % 2 ? part : part.replace(/\+?\d(?:[\s().-]?\d){6,}/g, "…"))).join("")
  .replace(/\s+/g, " ").trim().slice(-80);

export type ImportResult = {
  reference: string; saved_at: string; administrator: string; status: "completed";
  imported: number; existing: number; skipped: number; excluded: number; held: number; left_out: number;
};
const STALE = "The masterlist changed after you reviewed this list. Nothing was imported. Look at the review again, then confirm once more.";

/** The result of an import that was saved, from the audit trail. */
export async function findResult(reference: string): Promise<ImportResult | null> {
  const found = await audit.findImport(reference);
  if (!found) return null;
  const count = (key: string) => Number(found.metadata[key] ?? 0);
  return {
    reference, saved_at: new Date(found.created_at).toISOString(), administrator: found.actor_name ?? "Unknown", status: "completed",
    imported: count("created"), existing: count("existing"), skipped: count("repeated"), excluded: count("excluded"), held: count("held"), left_out: count("not_residents"),
  };
}

/** An import as the audit trail kept it. Null is something that was not recorded, and is shown as such. */
export type HistoryEntry = {
  id: string; reference: string | null; saved_at: string; administrator: string | null; source: "website" | "command line"; status: "completed";
  file_name: string | null; file_format: string | null; imported: number | null; existing: number | null; skipped: number | null; excluded: number | null; held: number | null;
  corrected: number | null; confirmed: number | null; records: [number, number][];
};
export function describeEntry({ id, metadata, actor_name, created_at }: audit.ImportEntry): HistoryEntry {
  const count = (value: unknown) => (typeof value === "number" ? value : null);
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const records = Array.isArray(metadata.record_ids) ? metadata.record_ids.filter((pair): pair is [number, number] => Array.isArray(pair) && pair.length === 2 && pair.every((n) => typeof n === "number")) : [];
  return {
    id, reference: text(metadata.reference), saved_at: new Date(created_at).toISOString(), administrator: actor_name, source: metadata.source === "admin_website" ? "website" : "command line",
    // The entry is saved together with the residents, so there is none for an import that did not finish.
    status: "completed", file_name: text(metadata.file_name), file_format: text(metadata.file_format), imported: count(metadata.created), existing: count(metadata.existing), skipped: count(metadata.repeated),
    excluded: count(metadata.excluded), held: count(metadata.held ?? metadata.left_for_review), corrected: count(metadata.corrected_rows), confirmed: Array.isArray(metadata.confirmed_as_other_people) ? metadata.confirmed_as_other_people.length : null, records,
  };
}

/** Pressing the button twice, or again after a lost answer, joins or repeats the first import instead of starting another. */
export function confirmImport(session: ImportSession, actor: AuthenticatedUser, confirmed: { revision: number; code: string; keep_name: boolean }): Promise<ImportResult> {
  if (session.result) return Promise.resolve(session.result);
  if (session.saving) return session.saving;
  const { review } = session;
  if (!review?.final || review.final.revision !== confirmed.revision || review.revision !== confirmed.revision || review.final.code !== confirmed.code) {
    throw conflict("The review changed since you opened this summary. Nothing was imported. Look at the final summary again.", { reason: "stale" });
  }
  session.saving = save(session, review, review.final, actor, confirmed.keep_name).finally(() => { session.saving = null; });
  return session.saving;
}

async function save(session: ImportSession, review: Review, final: NonNullable<Review["final"]>, actor: AuthenticatedUser, keepName: boolean): Promise<ImportResult> {
  const counts = countRows(review);
  if (counts.open > 0) throw validationFailed("Some rows still need a decision. Nothing was imported.");
  try {
    await withTransaction(async (client) => saveImport(client, {
      actor, rows: entriesOf(review), approved: distinctRows(review), fileHash: await bindingOf(review, session.file.sha256, () => false), code: final.code, reference: final.reference,
      // Over the file itself: the importer's own number also covers the corrections and decisions.
      details: { source: "admin_website", file_format: session.book.format, ...(keepName ? { file_name: historyName(session.file.name) } : {}), file_sha256_prefix: session.file.sha256.slice(0, 16), excluded: counts.excluded, held: counts.held, not_residents: counts.left_out, corrected_rows: counts.edited, worksheets: review.sheets.length },
    }));
  } catch (error) {
    await explain(error, review, final);
  }
  const result = await findResult(final.reference).catch(() => null) ?? {
    reference: final.reference, saved_at: new Date().toISOString(), administrator: actor.name, status: "completed" as const,
    imported: review.plan!.toAdd.length, existing: counts.existing, skipped: counts.skipped, excluded: counts.excluded, held: counts.held, left_out: counts.left_out,
  };
  // The residents are saved, so their copies here are not needed any more.
  session.result = result;
  session.review = null;
  session.book.sheets = [];
  signalAfter({ to: "admins", topic: "residents" });
  return result;
}

/** Returns only when the import turns out to be saved after all. Never repeats what the database says: it can quote a resident. */
async function explain(error: unknown, review: Review, final: { reference: string }): Promise<void> {
  if (error instanceof AlreadyImported) return;
  if (error instanceof ImportRefused) { review.final = null; throw conflict(STALE, { reason: "stale" }); }
  if (error instanceof AppError) throw error;
  const { code, name } = error as { code?: string; name?: string };
  if (code === "55P03") throw serviceUnavailable("Somebody else is changing the masterlist right now. Nothing was imported. Wait a minute, then try again.");
  console.error("[import] not completed", /^[A-Z0-9_]{1,32}$/.test(code ?? "") ? code : name);
  let saved: ImportResult | null;
  try {
    saved = await findResult(final.reference);
  } catch {
    throw new AppError(503, "SERVICE_UNAVAILABLE", "The connection to the database was lost, so it is not known yet whether the residents were saved. Check the result. This cannot add anyone twice.", { data: { reason: "unknown" } });
  }
  if (!saved) throw serviceUnavailable("The import could not be completed, and everything was undone. No resident was added. Try again.");
}
