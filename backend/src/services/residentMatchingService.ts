/**
 * Masterlist matching for registration and administrative duplicate checks.
 *
 * This module classifies candidate records. It never links an account, never
 * changes residents.user_id, and never returns candidate details to a guest
 * client — the caller decides what, if anything, is safe to disclose.
 *
 * IMPORTANT: a masterlist match is evidence that a name appears on the
 * barangay's official list. It is not government ID authentication, biometric
 * verification, or liveness verification, and must never be presented as any
 * of those. It gates account access only.
 *
 * How two names are compared is decided in utils/personName.ts and nowhere else.
 * This module turns those comparisons into one result for a registration:
 *
 *   - only equivalent names (the same name, formatted differently) can become
 *     POSSIBLE_MATCH, AMBIGUOUS_MATCH or ALREADY_LINKED;
 *   - names that may be the same person are SIMILAR_NAME: staff must choose;
 *   - same first and last name but a different middle name or suffix is a
 *     CONFLICTING_IDENTITY needing review, not a new resident;
 *   - NULL and '' are equivalent for middle_name and suffix only. A blank
 *     first or last name makes a row unmatchable rather than a wildcard;
 *   - purok never establishes identity;
 *   - only active records sourced from the official list are eligible.
 */
import type { Queryable } from "../database/pool.ts";
import * as residents from "../repositories/residentRepository.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { compareKeys, compareNames, comparisonNames, type NameDifference, type NameFields } from "../utils/personName.ts";

export { comparisonNames, type NameFields };

export const NO_MATCH = "no_match";
export const POSSIBLE_MATCH = "possible_match";
export const AMBIGUOUS_MATCH = "ambiguous_match";
export const ALREADY_LINKED = "already_linked";
export const CONFLICTING_IDENTITY = "conflicting_identity";
/** No record has this name, but at least one may be the same person. Never linked without a person choosing. */
export const SIMILAR_NAME = "similar_name";

export type Classification =
  | typeof NO_MATCH
  | typeof POSSIBLE_MATCH
  | typeof AMBIGUOUS_MATCH
  | typeof ALREADY_LINKED
  | typeof CONFLICTING_IDENTITY
  | typeof SIMILAR_NAME;

/** Record sources that count as the barangay's official list. */
export const OFFICIAL_RECORD_SOURCES = ["admin_entry", "existing_system"] as const;

export type CandidateRecord = NameFields & {
  id: number;
  user_id: number | null;
  purok?: string | null;
  record_source: string;
  masterlist_status: string;
};

export type Candidate = {
  id: number;
  user_id: number | null;
  record_source: string;
  masterlist_status: string;
  /** True only when the stored text matches byte for byte after NULL/'' folding. */
  exact_four_field_name_match: boolean;
  /** True when the names are equivalent: they differ in formatting only. */
  normalized_four_field_name_match: boolean;
  /** same: equivalent. possible: staff must look. conflict: first and last name agree, another part does not. */
  match: "same" | "possible" | "conflict";
  /** Which parts differ. Empty for "same". */
  differences: NameDifference[];
};

export type MatchResult = {
  classification: Classification;
  candidate_count: number;
  unlinked_candidate_count: number;
  strong_candidate_count: number;
  candidates: Candidate[];
  /** Possible matches found beside equivalent ones. For staff to see; they never change the classification. */
  similar: Candidate[];
};

const OPTIONAL_NAMES = new Set(["middle_name", "suffix"]);
const NAME_ORDER: (keyof NameFields)[] = ["last_name", "first_name", "middle_name", "suffix"];

/**
 * The four names in comparison order, with NULL/'' equivalence applied to the
 * two optional fields only.
 *
 * Returns null when the row cannot take part in matching at all — a missing or
 * blank first or last name. Such rows stay distinct instead of matching
 * everything, which is what keeps a half-filled legacy record from being
 * claimed by the next registrant.
 */
export function exactNames(row: NameFields): string[] | null {
  const names: string[] = [];
  for (const field of NAME_ORDER) {
    let value = row[field] ?? null;
    const optional = OPTIONAL_NAMES.has(field);
    if (optional && value === null) value = "";
    if (typeof value !== "string") return null;
    if (!optional && value.trim() === "") return null;
    names.push(value);
  }
  return names;
}

function isEligibleOfficialRecord(record: CandidateRecord): boolean {
  const status = (record.masterlist_status ?? "").trim().toLowerCase();
  const source = (record.record_source ?? "").trim().toLowerCase();
  return (
    status === "active" && (OFFICIAL_RECORD_SOURCES as readonly string[]).includes(source)
  );
}

function result(
  classification: Classification,
  candidates: Candidate[],
  strongCount = 0,
  unlinkedCount?: number,
  similar: Candidate[] = [],
): MatchResult {
  return {
    classification,
    candidate_count: candidates.length,
    unlinked_candidate_count:
      unlinkedCount ?? candidates.filter((c) => c.user_id === null).length,
    strong_candidate_count: strongCount,
    candidates,
    similar,
  };
}

/**
 * Pure classification, shared by the database wrappers and by the tests.
 *
 * Candidate details stay with the caller; this function discloses nothing.
 */
export function classifyCandidates(input: NameFields, residents: CandidateRecord[]): MatchResult {
  const names = comparisonNames(input);
  if (names === null) return result(NO_MATCH, []);

  const inputExact = exactNames(input);
  const exactMatches: Candidate[] = [];
  const possible: Candidate[] = [];
  const conflictingNames: Candidate[] = [];

  for (const resident of residents) {
    if (!isEligibleOfficialRecord(resident)) continue;

    const candidateNames = comparisonNames(resident);
    if (candidateNames === null) continue;

    const compared = compareKeys(names, candidateNames);
    if (compared.outcome === "different" && !compared.same_first_and_last) continue;

    const residentExact = exactNames(resident);
    const candidate: Candidate = {
      id: resident.id,
      user_id: resident.user_id,
      record_source: resident.record_source,
      masterlist_status: resident.masterlist_status,
      // The isolated auto-approval gate stays strict: a proposal that differs
      // only in formatting still goes to manual review.
      exact_four_field_name_match:
        residentExact !== null &&
        inputExact !== null &&
        residentExact.length === inputExact.length &&
        residentExact.every((v, i) => v === inputExact[i]),
      normalized_four_field_name_match: compared.outcome === "equivalent",
      match: compared.outcome === "equivalent" ? "same" : compared.outcome === "possible" ? "possible" : "conflict",
      differences: compared.differences,
    };

    if (compared.outcome === "equivalent") exactMatches.push(candidate);
    else if (compared.outcome === "possible") possible.push(candidate);
    // Same last and first name, different middle name or suffix.
    else conflictingNames.push(candidate);
  }
  // The closest first, so that a short list shows the most useful ones.
  possible.sort((a, b) => a.differences.length - b.differences.length || a.id - b.id);

  if (exactMatches.length === 0) {
    if (possible.length > 0) return result(SIMILAR_NAME, [...possible, ...conflictingNames]);
    return conflictingNames.length > 0
      ? result(CONFLICTING_IDENTITY, conflictingNames)
      : result(NO_MATCH, []);
  }

  if (exactMatches.length > 1) {
    // Two official records share this exact name. Picking one would be a
    // guess about which person is registering, so neither is offered.
    return result(AMBIGUOUS_MATCH, exactMatches, exactMatches.length, undefined, possible);
  }

  const only = exactMatches[0];
  if (only.user_id !== null) return result(ALREADY_LINKED, exactMatches, 1, 0, possible);

  return result(POSSIBLE_MATCH, exactMatches, 1, 1, possible);
}

const FIELD_WORDS: Record<NameDifference["field"], string> = {
  first_name: "first name", middle_name: "middle name", last_name: "last name", suffix: "suffix", name: "order of the name parts",
};

/** Why a registration was classified as it was, for staff. Fits the 100 characters its column holds; holds no names. */
export function matchReason(match: MatchResult): string {
  const parts = [...new Set((match.candidates[0]?.differences ?? []).map((d) => FIELD_WORDS[d.field]))].join(", ");
  switch (match.classification) {
    case POSSIBLE_MATCH: return "One masterlist record has this name.";
    case AMBIGUOUS_MATCH: return "More than one masterlist record has this name.";
    case ALREADY_LINKED: return "The record with this name already belongs to another account.";
    case SIMILAR_NAME:
      return match.candidate_count > 1 ? "Several masterlist records have a similar name." : `Similar name. Compare the ${parts}.`;
    case CONFLICTING_IDENTITY:
      return match.candidate_count > 1 ? "Records share the first and last name, but not the rest." : `Same first and last name. Not the same: ${parts}.`;
    default: return "No masterlist record has this name.";
  }
}

const CANDIDATE_COLUMNS = `id, user_id, first_name, middle_name, last_name, suffix,
                           purok, record_source, masterlist_status`;

/**
 * Read-only classification, for administrative screens and duplicate warnings.
 *
 * Narrowed in SQL to eligible rows, because nothing downstream will commit on
 * the result.
 */
export async function classify(client: Queryable, input: NameFields): Promise<MatchResult> {
  const { rows } = await client.query<CandidateRecord>(
    `SELECT ${CANDIDATE_COLUMNS}
       FROM residents
      WHERE first_name IS NOT NULL AND last_name IS NOT NULL
        AND masterlist_status = 'active'
        AND record_source = ANY($1::text[])
      ORDER BY id`,
    [OFFICIAL_RECORD_SOURCES],
  );
  return classifyCandidates(input, rows);
}

/**
 * Classification for a registration that is about to link an account.
 *
 * Locks a current view that includes inactive official records, so a different
 * namesake cannot be reactivated between classification and commit. Eligibility
 * is then applied in memory over the locked rows: filtering it in SQL would
 * leave the inactive namesake unlocked and free to change underneath us.
 *
 * Must run inside a transaction; FOR UPDATE outside one locks nothing.
 */
export async function classifyForRegistration(
  client: Queryable,
  input: NameFields,
): Promise<MatchResult> {
  const { rows } = await client.query<CandidateRecord>(
    `SELECT ${CANDIDATE_COLUMNS}
       FROM residents
      WHERE first_name IS NOT NULL AND last_name IS NOT NULL
        AND record_source = ANY($1::text[])
      ORDER BY id
        FOR UPDATE`,
    [OFFICIAL_RECORD_SOURCES],
  );
  return classifyCandidates(input, rows);
}

// -- Every record that could be the applicant -----------------------------------------

/** What an applicant typed, as far as it says who they are. */
export type Applicant = NameFields & { birthdate?: string | null };

export type RecordDifference = { field: NameDifference["field"] | "birthdate"; kind: NameDifference["kind"] };

export type RelatedRecord = {
  id: number;
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  suffix: string | null;
  birthdate: string | null;
  purok: string | null;
  address: string | null;
  masterlist_status: string;
  /** On the barangay's official list, and not made from a registration. */
  official: boolean;
  linked: boolean;
  /** Why this record cannot be given to an applicant, or null when it can. */
  cannot_link_reason: string | null;
  /** same: equivalent. possible: similar. conflict: first and last name agree, the rest does not. unknown: nothing was typed to compare with. */
  match: "same" | "possible" | "conflict" | "different" | "unknown";
  /** Which parts differ, the birthdate included when both sides state one. */
  differences: RecordDifference[];
};

type ComparableRecord = NameFields & {
  id: number; user_id: number | null; birthdate: string | null; purok: string | null; address: string | null;
  masterlist_status: string; record_source: string;
};

/** How one record compares with an applicant, and whether an account may be linked to it. */
export function compareRecord(applicant: Applicant | null, record: ComparableRecord): RelatedRecord {
  const compared = applicant && compareNames(applicant, record);
  const birthdateDiffers = Boolean(record.birthdate && applicant?.birthdate && record.birthdate !== applicant.birthdate);
  const official = (OFFICIAL_RECORD_SOURCES as readonly string[]).includes(record.record_source);
  return {
    id: record.id,
    first_name: record.first_name ?? null,
    middle_name: record.middle_name ?? null,
    last_name: record.last_name ?? null,
    suffix: record.suffix ?? null,
    birthdate: record.birthdate,
    purok: record.purok,
    address: record.address,
    masterlist_status: record.masterlist_status,
    official,
    linked: record.user_id !== null,
    cannot_link_reason: record.user_id !== null ? "It already belongs to another account."
      : !official ? "It is not an official masterlist record."
        : record.masterlist_status !== "active" ? "It is not active on the masterlist." : null,
    match: !compared ? "unknown" : compared.outcome === "equivalent" ? "same" : compared.outcome === "possible" ? "possible"
      : compared.same_first_and_last ? "conflict" : "different",
    differences: [...(compared?.differences ?? []), ...(birthdateDiffers ? [{ field: "birthdate" as const, kind: "different" as const }] : [])],
  };
}

/** Enough to compare by hand. The same names come first, so those are never the ones left out. */
export const MAX_RELATED = 50;

/**
 * Every record that could be this applicant, the closest first: whatever its status, official or not, linked or
 * not. For staff and for safety checks; never for the applicant.
 */
export async function recordsLike(client: Queryable, applicant: Applicant): Promise<RelatedRecord[]> {
  const rank = { same: 0, possible: 1, conflict: 2 } as Record<RelatedRecord["match"], number>;
  return (await residents.listForComparison(client))
    .map((record) => compareRecord(applicant, record))
    .filter((record) => record.match in rank)
    .sort((a, b) => rank[a.match] - rank[b.match] || a.differences.length - b.differences.length || a.id - b.id)
    .slice(0, MAX_RELATED);
}

/**
 * Whether the birthdate settles that `record` is the applicant although others have the same name.
 *
 * True without a namesake. With one, the record must state the birthdate the applicant gave, and every namesake
 * must state another one: a namesake without a birthdate may be anybody, so it leaves the question open.
 */
export function isTheOnlyOne(applicant: Applicant, record: { id: number; birthdate: string | null }, related: RelatedRecord[]): boolean {
  const namesakes = related.filter((other) => other.match === "same" && other.id !== record.id);
  if (namesakes.length === 0) return true;
  return Boolean(record.birthdate) && record.birthdate === applicant.birthdate
    && namesakes.every((other) => other.birthdate !== null && other.birthdate !== record.birthdate);
}

/**
 * The advisory lock name that serializes work on one exact four-field name.
 *
 * Registration and administrative creation take the same name, so a namesake
 * cannot be inserted while a registration is deciding whether its name is
 * unique. A row whose names are unusable for matching gets a lock keyed on its
 * raw values, which is still a stable string and still mutually exclusive.
 */
export function nameLockName(row: NameFields): string {
  const key =
    comparisonNames(row) ??
    [row.last_name ?? "", row.first_name ?? "", row.middle_name ?? "", row.suffix ?? ""];
  return `resident_name:${sha256Hex(JSON.stringify(key)).slice(0, 44)}`;
}

/** Display name built from the four fields, with blanks dropped. */
export function displayName(row: NameFields): string {
  return [row.first_name, row.middle_name, row.last_name, row.suffix]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v) => v !== "")
    .join(" ");
}
