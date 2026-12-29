/**
 * Splits one cell with a whole name into its parts. The parts are pieces of the original text, never rewritten.
 *
 * "Dela Cruz, Juan S." says where the last name ends. "Maria Teresa Santos Reyes" does not say whether Teresa is a
 * second first name, so such a split is only a proposal: `unclear` tells the administrator why it needs a look.
 */
export type SplitName = { first_name: string; middle_name: string; last_name: string; suffix: string; unclear: string | null };

const SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;
const INITIAL = /^\p{L}\.?$/u;
/** Words that begin a surname and belong to the word after them. */
const PARTICLE = /^(de|del|dela|delos|delas|la|las|los|san|santa|santo|sta\.?|sto\.?|y|von|van|mac|mc)$/i;
const NOT_A_NAME = /[\d/&()[\]"“”;]|\b(and|at)\b/i;

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** Takes a suffix off the end of a list of words. */
function takeSuffix(list: string[]): string {
  return list.length > 1 && SUFFIX.test(list[list.length - 1]) ? list.pop()! : "";
}

/** The last surname in a list, together with its "Dela" or "De la". Removes it from the list, but never empties it. */
function takeSurname(list: string[]): string {
  let start = list.length - 1;
  while (start > 1 && PARTICLE.test(list[start - 1])) start--;
  return list.splice(Math.max(1, start)).join(" ");
}

export function splitFullName(original: string): SplitName {
  const text = original.replace(/[\p{Z}\s]+/gu, " ").trim();
  const result = (first: string, middle: string, last: string, suffix: string, unclear: string | null): SplitName => ({ first_name: first, middle_name: middle, last_name: last, suffix, unclear });
  if (!text) return result("", "", "", "", null);
  if (NOT_A_NAME.test(text)) return result(text, "", "", "", "The name has numbers, brackets or other signs, so it was not split.");

  const parts = text.split(",").map((part) => part.trim());
  if (parts.length > 1) {
    const last = words(parts[0]);
    let suffix = takeSuffix(last);
    let rest = parts.slice(1).filter(Boolean);
    if (rest.length > 1 && SUFFIX.test(rest[rest.length - 1])) suffix ||= rest.pop()!;
    // "Dela Cruz, Jr., Juan"
    if (rest.length > 1 && SUFFIX.test(rest[0])) { suffix ||= rest[0]; rest = rest.slice(1); }
    if (!last.length || !rest.length || rest.length > 2) return result(text, "", "", "", "The commas do not show clearly which part is the last name, so it was not split.");
    if (rest.length === 1 && SUFFIX.test(rest[0])) return result(text, "", "", "", "Only a suffix follows the comma, so it was not split.");
    if (rest.length === 2) {
      const middle = words(rest[1]);
      suffix ||= takeSuffix(middle);
      return result(rest[0], middle.join(" "), last.join(" "), suffix, null);
    }
    const given = words(rest[0]);
    suffix ||= takeSuffix(given);
    if (given.length === 1) return result(given[0], "", last.join(" "), suffix, null);
    if (INITIAL.test(given[given.length - 1])) return result(given.slice(0, -1).join(" "), given[given.length - 1], last.join(" "), suffix, null);
    const middle = takeSurname(given);
    return result(given.join(" "), middle, last.join(" "), suffix, `“${middle}” may be the middle name or part of the first name.`);
  }

  const list = words(text);
  const suffix = takeSuffix(list);
  if (list.length === 1) return result(text, "", "", "", "There is only one name here.");
  // "Juan S. Dela Cruz": the initial shows where the first name ends.
  const initials = list.flatMap((word, index) => (index > 0 && index < list.length - 1 && INITIAL.test(word) && !/^y$/i.test(word) ? [index] : []));
  if (initials.length === 1) return result(list.slice(0, initials[0]).join(" "), list[initials[0]], list.slice(initials[0] + 1).join(" "), suffix, null);
  const last = takeSurname(list);
  const middle = list.length > 1 ? takeSurname(list) : "";
  return result(list.join(" "), middle, last, suffix, middle ? "There is no comma or initial that shows where the first, middle and last names end." : "There is no comma that shows which one is the last name.");
}
