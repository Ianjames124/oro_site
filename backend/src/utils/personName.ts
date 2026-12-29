/**
 * The one rule for comparing and searching people's names.
 *
 * Registration, verification codes, the masterlist importer and the administrator's search all use this
 * file, so they cannot disagree about whether two names are the same. It only reads names: the official
 * record keeps exactly what the barangay wrote.
 *
 * Comparing gives one of three answers:
 *
 *   equivalent  the same name, written differently: capitals, spaces, invisible characters, the way an
 *               accent is stored, the kind of apostrophe or dash and a space beside it, and periods ("MA." and "Ma", "JR." and "Jr");
 *   possible    may be the same person, so staff must look: accents or Ñ left out, "Dela"/"De la",
 *               "Ma."/"Maria", a missing part, an initial, or a suffix typed in the wrong box;
 *   different   anything else. There is no guessing at misspellings or nicknames.
 *
 * Only "equivalent" may ever count towards an automatic decision.
 */
export type NameFields = {
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  suffix?: string | null;
};
export type NameField = keyof NameFields;
export type NameOutcome = "equivalent" | "possible" | "different";
export type NameDifference = {
  /** "name" is the name as a whole: its parts were typed in different boxes. */
  field: NameField | "name";
  /** similar: written another way. missing: one side leaves out a part. misplaced: in another box. */
  kind: "similar" | "missing" | "misplaced" | "different";
};
export type NameComparison = {
  outcome: NameOutcome;
  differences: NameDifference[];
  /** A "different" name whose first and last names still agree: worth showing to staff as a conflict. */
  same_first_and_last: boolean;
};

const APOSTROPHES = "\\u0060\\u00B4\\u02B9\\u02BB\\u02BC\\u2018\\u2019\\u201B\\u2032\\uFF07";
const DASHES = "\\u2010-\\u2015\\u2043\\u2212\\uFE58\\uFE63\\uFF0D";
/** Characters nobody can see that copied text brings along: zero-width, soft hyphen, direction and BOM marks. */
const INVISIBLE = "\\u00AD\\u034F\\u061C\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFE00-\\uFE0F\\uFEFF";
const ACCENTS = "\\u0300-\\u036F";

const invisible = new RegExp(`[${INVISIBLE}]`, "gu");
const apostrophes = new RegExp(`[${APOSTROPHES}]`, "gu");
const dashes = new RegExp(`\\s*[-${DASHES}]\\s*`, "gu");

/** The same text with every difference that is only formatting taken out. Accents and Ñ stay. */
export function formattedKey(value: string): string {
  const text = value
    // Before NFC: an invisible character between a letter and its accent would keep them apart.
    .replace(invisible, "")
    .normalize("NFC")
    .replace(/[.\uFF0E]/g, " ")
    .replace(/[\p{Z}\s]+/gu, " ")
    .replace(apostrophes, "'")
    .replace(dashes, "-")
    .trim()
    .toLowerCase();
  // A lone dash or period in a box means that nothing was given.
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

/**
 * "O 'Campo" and "O' Campo" are O'Campo: an easy slip on a phone. Only with one apostrophe between two letters,
 * because the two in "Juan 'Jun'" are quotation marks around a nickname, which stays a word of its own.
 */
const nameKey = (value: string): string => formattedKey(value).replace(/^([^']*\p{L}) ?' ?(\p{L}[^']*)$/u, "$1'$2");

const suffixKey = (value: string): string => formattedKey(value).replace(/[\s,]+/g, "");

/** Two ways to write one suffix that are not mere formatting, so they never count as the same. */
const SUFFIX_WORDS: Record<string, string> = { junior: "jr", senior: "sr", "2nd": "ii", "3rd": "iii", "4th": "iv" };
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv"]);
const ABBREVIATIONS: Record<string, string> = { ma: "maria", sta: "santa", sto: "santo" };
/** Words that begin many surnames and say nothing on their own. */
const PARTICLES = new Set(["de", "del", "dela", "delos", "delas", "la", "las", "los", "san", "santa", "santo", "y"]);

/** The bare words of a name: no accents, no punctuation. Only for finding possible matches. */
function bareWords(value: string): string[] {
  return formattedKey(value).normalize("NFD").replace(/\p{M}/gu, "").replaceAll("'", "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

type Part = { key: string; words: string[]; joined: string; expanded: string };
type Profile = { first: Part; middle: Part; last: Part; suffix: string; looseSuffix: string; suffixMoved: boolean };

function part(key: string, words: string[]): Part {
  return { key, words, joined: words.join(""), expanded: words.map((word) => ABBREVIATIONS[word] ?? word).join("") };
}

/**
 * The four names in comparison order (last, first, middle, suffix), or null when a first or last name is
 * missing. Such a record matches nobody, rather than everybody.
 */
export function comparisonNames(row: NameFields): string[] | null {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const names = [nameKey(text(row.last_name)), nameKey(text(row.first_name)), nameKey(text(row.middle_name)), suffixKey(text(row.suffix))];
  return names[0] === "" || names[1] === "" ? null : names;
}

/** A long list is compared many times over, so each name is taken apart once. */
const profiles = new WeakMap<string[], Profile>();

function profileOf(names: string[]): Profile {
  const known = profiles.get(names);
  if (known) return known;
  const made = makeProfile(names);
  profiles.set(names, made);
  return made;
}

function makeProfile(names: string[]): Profile {
  const [last, first, middle, suffix] = names;
  const lastWords = bareWords(last);
  const firstWords = bareWords(first);
  let found = suffix;
  let suffixMoved = false;
  if (found === "") {
    // "REYES JR." in the last-name box, with the suffix box left empty.
    const words = [lastWords, firstWords].find((list) => list.length > 1 && SUFFIXES.has(list[list.length - 1]));
    if (words) { found = words.pop() as string; suffixMoved = true; }
  }
  return {
    first: part(first, firstWords), middle: part(middle, bareWords(middle)), last: part(last, lastWords),
    suffix: found, looseSuffix: SUFFIX_WORDS[found] ?? found, suffixMoved,
  };
}

const isInitial = (a: string[], b: string[]) => a.length === 1 && a[0].length === 1 && b.length > 0 && b[0].startsWith(a[0]);

/** "Maria" against "Maria Teresa": the shorter one begins or ends the longer one. */
function leavesOut(a: string[], b: string[]): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (short.length === long.length || !short.some((word) => word.length > 1 && !PARTICLES.has(word))) return false;
  const text = short.join(" ");
  return long.slice(0, short.length).join(" ") === text || long.slice(-short.length).join(" ") === text;
}

type Level = "same" | "similar" | "missing" | "different";
function comparePart(a: Part, b: Part): Level {
  if (a.key === b.key) return "same";
  if (a.key === "" || b.key === "") return "missing";
  if (a.joined === b.joined || a.expanded === b.expanded) return "similar";
  if (isInitial(a.words, b.words) || isInitial(b.words, a.words) || leavesOut(a.words, b.words)) return "missing";
  return "different";
}

export function compareNames(a: NameFields, b: NameFields): NameComparison {
  const one = comparisonNames(a);
  const two = comparisonNames(b);
  if (!one || !two) return { outcome: "different", differences: [], same_first_and_last: false };
  return compareKeys(one, two);
}

/** The same comparison for names that already went through comparisonNames(). */
export function compareKeys(one: string[], two: string[]): NameComparison {
  if (one.every((value, index) => value === two[index])) return { outcome: "equivalent", differences: [], same_first_and_last: true };

  const a = profileOf(one);
  const b = profileOf(two);
  const moved = a.suffixMoved !== b.suffixMoved;
  const levels: [NameField, Level][] = [
    ["first_name", comparePart(a.first, b.first)],
    ["middle_name", comparePart(a.middle, b.middle)],
    ["last_name", comparePart(a.last, b.last)],
    ["suffix", a.suffix === b.suffix ? "same" : a.suffix === "" || b.suffix === "" ? "missing" : a.looseSuffix === b.looseSuffix ? "similar" : "different"],
  ];
  const differences: NameDifference[] = [];
  for (const [field, level] of levels) {
    if (level === "same") continue;
    // Taking the misplaced suffix out already explains why this box differs.
    if (level === "similar" && moved && (field === "first_name" ? a.first.joined === b.first.joined : field === "last_name" && a.last.joined === b.last.joined)) continue;
    differences.push({ field, kind: level });
  }
  if (moved && a.suffix === b.suffix) differences.push({ field: "suffix", kind: "misplaced" });

  const level = Object.fromEntries(levels) as Record<NameField, Level>;
  const isDifferent = Object.values(level).includes("different") || (level.first_name === "missing" && level.last_name === "missing");
  if (isDifferent) {
    const whole = (p: Profile) => p.first.expanded + p.middle.expanded + p.last.expanded + p.looseSuffix;
    // "MARIA | TERESA | REYES" against "MARIA TERESA | | REYES".
    if (whole(a) === whole(b)) return { outcome: "possible", differences: [{ field: "name", kind: "misplaced" }], same_first_and_last: false };
    const agrees = (value: Level) => value === "same" || value === "similar";
    return { outcome: "different", differences, same_first_and_last: agrees(level.first_name) && agrees(level.last_name) };
  }
  return { outcome: "possible", differences: differences.length ? differences : [{ field: "name", kind: "similar" }], same_first_and_last: false };
}

// -- Long lists ----

/**
 * Keys such that any two names that are equivalent, possible, or agree on first and last name meet: one of the
 * `lookUp` keys of either is a `store` key of the other. A long list is then compared only within a key instead of
 * everyone with everyone. The forms are the ways comparePart() can accept a part; tests/masterlistImport.test.ts
 * checks them against comparing every pair.
 */
function meetingKeys(names: string[]): { store: string[]; lookUp: string[] } {
  const { first, middle, last, looseSuffix } = profileOf(names);
  const formsOf = ({ words, joined, expanded }: Part) => {
    const whole = [joined, expanded, words[0], words[words.length - 1]];
    const initial = (words[0] ?? "").slice(0, 1);
    // "J" meets every first name starting with J, but two full names do not meet over a shared first letter.
    const isLetter = words.length === 1 && words[0].length === 1;
    return {
      store: [...whole, `~${initial}`, ...(isLetter ? [`!${initial}`] : [])],
      lookUp: [...whole, `!${initial}`, ...(isLetter ? [`~${initial}`] : [])],
    };
  };
  const a = formsOf(first);
  const b = formsOf(last);
  const exchanged = `=${first.expanded}${middle.expanded}${last.expanded}${looseSuffix}`;
  const pairs = (firsts: string[], lasts: string[]) => [...new Set([...firsts.flatMap((f) => lasts.map((l) => `${f}|${l}`)), exchanged])];
  return {
    store: [...pairs(a.store, b.store), `${last.joined}|${first.joined}`],
    lookUp: pairs(a.lookUp, b.lookUp),
  };
}

/** Finds the entries worth comparing with a name. compareKeys() still decides. */
export function createNameIndex<T>() {
  const blocks = new Map<string, T[]>();
  return {
    add(names: string[], entry: T): void {
      for (const key of new Set(meetingKeys(names).store)) {
        const block = blocks.get(key);
        if (block) block.push(entry); else blocks.set(key, [entry]);
      }
    },
    find(names: string[]): Set<T> {
      return new Set(meetingKeys(names).lookUp.flatMap((key) => blocks.get(key) ?? []));
    },
  };
}

// -- Searching -------------------------------------------------------------------

/**
 * Search is deliberately looser than comparing: it helps staff find someone and decides nothing. Accents,
 * punctuation, word order and "Dela"/"De la" do not matter. The admin website has the same rule in
 * frontend/src/admin-ui/nameSearch.js; tests/fixtures/nameRules.json checks both.
 */
export function searchWords(query: string): { words: string[]; alternatives: string[] } {
  const words = bareWords(query);
  return { words, alternatives: words.map((word) => ABBREVIATIONS[word] ?? word) };
}

/**
 * SQL text to look for search words in. `source` is a trusted SQL expression, never input.
 * Holds the words, the words run together ("delacruz"), and abbreviations written out ("maria").
 */
export function searchTextSql(source: string): string {
  const words = `(' ' || btrim(lower(regexp_replace(regexp_replace(normalize(${source}, NFD), '[${ACCENTS}${INVISIBLE}''${APOSTROPHES}]', '', 'g'), '[^[:alnum:]]+', ' ', 'g'))) || ' ')`;
  const expanded = Object.entries(ABBREVIATIONS).reduce((sql, [short, long]) => `replace(${sql}, ' ${short} ', ' ${long} ')`, words);
  return `(${words} || replace(${words}, ' ', '') || ${expanded})`;
}

/** SQL condition: every word (or its long form) is in `text`. No words means that nothing is found. */
export function searchConditionSql(text: string, wordsParam: string, alternativesParam: string): string {
  // Words hold letters and digits only, so they cannot carry a LIKE wildcard.
  return `(cardinality(${wordsParam}::text[]) > 0 AND NOT EXISTS (
            SELECT 1 FROM unnest(${wordsParam}::text[], ${alternativesParam}::text[]) AS w(word, long)
             WHERE ${text} NOT LIKE '%' || w.word || '%' AND ${text} NOT LIKE '%' || w.long || '%'))`;
}
