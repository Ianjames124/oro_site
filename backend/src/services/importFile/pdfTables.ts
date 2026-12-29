/**
 * Finds the tables on one page of a PDF, from the words and the lines that are drawn there (see pdfPage.ts).
 *
 * A table with drawn lines is read cell by cell. Without lines, the columns are the empty strips that run down the
 * page and every line of text is a row. Nothing is guessed: what does not clearly belong somewhere is marked, so that
 * a person has to look at it, or is reported as text outside the table.
 */
import type { CellMark } from "./readFile.ts";
import type { Line, PageContent, Word } from "./pdfPage.ts";
import { UNKNOWN_LETTER } from "./pdfPage.ts";

export type PageRow = {
  cells: string[]; marks: Record<number, CellMark>;
  /** Blank cells of a merged cell, with the row (of this part) and the column that hold its text. */
  merged: Record<number, [row: number, column: number]>;
  /** Why the row as a whole needs a look, or null. */
  doubt: string | null;
  top: number;
};
/** A table, or the part of it that is on this page. */
export type Part = { page: number; ruled: boolean; /** Columns that seem to hold two columns. */ mixed: number[]; /** Left side of every column, and the right side of the last. */ edges: number[]; rows: PageRow[]; title: string; top: number; bottom: number };
export type PageTables = { parts: Part[]; /** Lines of text that are in no table. */ outside: string[] };

type TextLine = { y: number; size: number; words: Word[] };
type Piece = { text: string; mark: CellMark | null };

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;
const right = (word: Word) => word.x[word.x.length - 1];
/** A piece of a word. A later piece was placed by itself, so it is not written in one go with the first. */
const part = (word: Word, from: number, to: number): Word => ({
  ...word, text: word.text.slice(from, to), x: [...word.x.slice(from, to), word.ends[to - 1]], ends: word.ends.slice(from, to), space: to === word.text.length && word.space,
  placed: new Set([...word.placed].filter((index) => index >= from && index < to).map((index) => index - from)), run: from ? -1 : word.run,
});
const quote = (text: string) => `“${text.length > 60 ? `${text.slice(0, 57)}…` : text}”`;
export const HEADING = /^(purok|zone|sitio|street|block|blk|phase|area)\b/i;
const NOTE = /^((grand |sub ?)?total\b|(prepared|certified|noted|checked|verified|approved|submitted|attested|encoded) |page \d|\W*nothing follows)/i;

export function findTables(page: number, content: PageContent): PageTables {
  const parts: Part[] = [];
  let free = content.words;
  for (const grid of findGrids(content.lines)) {
    const inside = (word: Word) => { const x = (word.x[0] + right(word)) / 2, y = word.y - 0.3 * word.size; return x > grid.xs[0] - 1 && x < grid.xs[grid.xs.length - 1] + 1 && y > grid.ys[0] - 1 && y < grid.ys[grid.ys.length - 1] + 1; };
    const words = free.filter(inside);
    if (!words.length) continue;
    // A text that goes on beyond the side of the table.
    for (const { words: line } of linesOf(free)) line.forEach((word, index) => { const next = line[index + 1]; if (next && inside(word) !== inside(next) && next.x[0] - right(word) < 0.6 * word.size) (inside(word) ? word : next).unsure = true; });
    const rows = readGrid(grid, words);
    if (rows.filter((row) => row.cells.some(Boolean)).length < 2) continue;
    free = free.filter((word) => !inside(word));
    parts.push({ page, ruled: true, mixed: [], edges: grid.xs, rows, title: "", top: grid.ys[0], bottom: grid.ys[grid.ys.length - 1] });
  }
  const { parts: plain, left } = withoutLines(page, linesOf(free), content.lines);
  parts.push(...plain);
  parts.sort((a, b) => a.top - b.top || a.edges[0] - b.edges[0]);
  for (const part of parts) {
    const above = left.filter((line) => line.y < part.top + 2 && part.top - line.y < 6 * line.size && !parts.some((other) => other !== part && other.bottom > line.y && other.bottom <= part.top)).pop();
    part.title = above ? textOf(above.words).text.slice(0, 120) : "";
  }
  return { parts, outside: left.map((line) => textOf(line.words).text) };
}

// -- Words and lines of text ------------------------------------------------------------

/** Words side by side, from the top of the page to the bottom. */
function linesOf(words: Word[]): TextLine[] {
  const lines: TextLine[] = [];
  for (const word of [...words].sort((a, b) => a.y - b.y || a.x[0] - b.x[0])) {
    // A raised letter, as in 1st, belongs to the line it is raised from.
    const line = lines.length ? lines[lines.length - 1] : null;
    if (line && word.y - line.y < 0.45 * Math.max(line.size, word.size)) { line.words.push(word); if (word.size > line.size) { line.size = word.size; line.y = word.y; } }
    else lines.push({ y: word.y, size: word.size, words: [word] });
  }
  for (const line of lines) line.words.sort((a, b) => a.x[0] - b.x[0]);
  return lines;
}

/** `clear` is false when two texts were written over each other, or when a word is unsure. */
function textOf(words: Word[]): { text: string; clear: boolean } {
  let text = "";
  let clear = true;
  let before: Word | null = null;
  for (const word of words) {
    if (before) {
      const gap = word.x[0] - right(before);
      if (gap <= 0.15 * word.size && !before.space && !word.first) clear = false;
      if (before.space || gap > 0.15 * word.size) text += " ";
    }
    if (word.unsure) clear = false;
    text += word.text.join("");
    before = word;
  }
  return { text: text.replace(/\s+/g, " ").trim().normalize("NFC"), clear };
}

/** One cell. A text that was too long for the cell is one text again; other line breaks need a look. */
function textOfCell(words: Word[], room: number): Piece {
  if (!words.length) return { text: "", mark: null };
  const lines = linesOf(words);
  let text = "";
  let mark: CellMark | null = null;
  lines.forEach((line, index) => {
    const part = textOf(line.words);
    if (!part.clear) mark = "crosses";
    if (index === 0) { text = part.text; return; }
    const above = lines[index - 1];
    if (line.y - above.y < 0.75 * line.size) mark = "crosses";
    const used = right(above.words[above.words.length - 1]) - above.words[0].x[0];
    const first = line.words[0];
    const next = right(first) - first.x[0];
    const hyphen = /\p{L}-$/u.test(text);
    // A word that would have fitted on the line above was put on a new line on purpose. A line that is one full
    // word may be broken in the middle of that word.
    if (used + 0.25 * line.size + next <= room - 0.2 * line.size || (above.words.length === 1 && used > 0.85 * room) || hyphen) mark ??= "lines";
    text += (hyphen ? "" : " ") + part.text;
  });
  if (text.includes(UNKNOWN_LETTER)) mark = "letters";
  return { text, mark };
}

// -- Tables with drawn lines ------------------------------------------------------------

type Rule = { at: number; from: number; to: number };
type Grid = { xs: number[]; ys: number[]; across: Rule[]; down: Rule[] };

/** Pieces of the same line become one: many programs draw every side of every cell. */
function joinRules(rules: Rule[]): Rule[] {
  const joined: Rule[] = [];
  let group: Rule[] = [];
  const finish = () => {
    if (!group.length) return;
    const middle = group.reduce((sum, { at }) => sum + at, 0) / group.length;
    group.sort((a, b) => a.from - b.from);
    let current: Rule | null = null;
    for (const { from, to } of group) {
      if (current && from <= current.to + 2.5) current.to = Math.max(current.to, to);
      else { current = { at: middle, from, to }; joined.push(current); }
    }
    group = [];
  };
  for (const rule of rules.sort((a, b) => a.at - b.at)) {
    if (group.length && rule.at - group[0].at > 1.6) finish();
    group.push(rule);
  }
  finish();
  return joined.filter(({ from, to }) => to - from >= 4);
}

const distinct = (values: number[]): number[] => {
  const kept: number[] = [];
  for (const value of values.sort((a, b) => a - b)) if (!kept.length || value - kept[kept.length - 1] > 4) kept.push(value);
  return kept;
};
const TOUCH = 2.5;

function findGrids(lines: Line[]): Grid[] {
  const across = joinRules(lines.filter((line) => line.y0 === line.y1).map(({ x0, x1, y0 }) => ({ at: y0, from: x0, to: x1 })));
  const down = joinRules(lines.filter((line) => line.x0 === line.x1 && line.y0 !== line.y1).map(({ x0, y0, y1 }) => ({ at: x0, from: y0, to: y1 })));
  // A drawing, such as a map. Tables have far fewer lines.
  if (across.length * down.length > 2_000_000) return [];
  const all = [...across, ...down];
  const root = all.map((_, index) => index);
  const find = (index: number): number => { while (root[index] !== index) index = root[index] = root[root[index]]; return index; };
  across.forEach((h, i) => down.forEach((v, j) => {
    if (v.at >= h.from - TOUCH && v.at <= h.to + TOUCH && h.at >= v.from - TOUCH && h.at <= v.to + TOUCH) root[find(i)] = find(across.length + j);
  }));
  const groups = new Map<number, { across: Rule[]; down: Rule[] }>();
  all.forEach((rule, index) => {
    const key = find(index);
    if (!groups.has(key)) groups.set(key, { across: [], down: [] });
    groups.get(key)![index < across.length ? "across" : "down"].push(rule);
  });
  const grids: Grid[] = [];
  for (const group of groups.values()) {
    if (!group.across.length || !group.down.length) continue;
    const xs = distinct(group.down.map(({ at }) => at));
    const ys = distinct(group.across.map(({ at }) => at));
    // Many tables leave out the lines at the sides, or above and below.
    const reach = { x0: Math.min(...group.across.map(({ from }) => from)), x1: Math.max(...group.across.map(({ to }) => to)), y0: Math.min(...group.down.map(({ from }) => from)), y1: Math.max(...group.down.map(({ to }) => to)) };
    if (reach.x0 < xs[0] - 6) xs.unshift(reach.x0);
    if (reach.x1 > xs[xs.length - 1] + 6) xs.push(reach.x1);
    if (reach.y0 < ys[0] - 6) ys.unshift(reach.y0);
    if (reach.y1 > ys[ys.length - 1] + 6) ys.push(reach.y1);
    if (xs.length >= 3 && ys.length >= 2) grids.push({ xs, ys, ...group });
  }
  return grids.sort((a, b) => a.ys[0] - b.ys[0]);
}

function readGrid(grid: Grid, words: Word[]): PageRow[] {
  const { xs, ys } = grid;
  const width = xs.length - 1, height = ys.length - 1;
  const cellAt = (edges: number[], value: number) => { let i = 0; while (i < edges.length - 2 && value >= edges[i + 1]) i++; return i; };
  const covers = (rules: Rule[], at: number, from: number, to: number) => {
    let covered = 0;
    for (const rule of rules) if (Math.abs(rule.at - at) <= 4) covered += Math.max(0, Math.min(rule.to, to) - Math.max(rule.from, from));
    return covered >= 0.5 * (to - from);
  };
  // Cells without a line between them are one merged cell.
  const root = Array.from({ length: width * height }, (_, index) => index);
  const find = (index: number): number => { while (root[index] !== index) index = root[index]; return index; };
  const join = (a: number, b: number) => { const [first, second] = [find(a), find(b)].sort((p, q) => p - q); root[second] = first; };
  for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
    if (c + 1 < width && !covers(grid.down, xs[c + 1], ys[r], ys[r + 1])) join(r * width + c, r * width + c + 1);
    if (r + 1 < height && !covers(grid.across, ys[r + 1], xs[c], xs[c + 1])) join(r * width + c, (r + 1) * width + c);
  }
  const groups = new Map<number, number[]>();
  root.forEach((_, index) => { const key = find(index); groups.set(key, [...(groups.get(key) ?? []), index]); });
  const broken = new Set<number>();
  for (const [key, members] of groups) {
    const rows = members.map((index) => Math.floor(index / width)), columns = members.map((index) => index % width);
    const box = (Math.max(...rows) - Math.min(...rows) + 1) * (Math.max(...columns) - Math.min(...columns) + 1);
    // Not a rectangle: some lines are missing. Every part then stands by itself, and is marked.
    if (box !== members.length) { groups.delete(key); for (const index of members) { root[index] = index; broken.add(index); groups.set(index, [index]); } }
  }

  const held = new Map<number, Word[]>();
  const marks = new Map<number, CellMark>();
  const put = (cell: number, word: Word) => { const list = held.get(cell); if (list) list.push(word); else held.set(cell, [word]); };
  const homeOf = (word: Word, from: number, to: number) => find(cellAt(ys, word.y - 0.3 * word.size) * width + cellAt(xs, (word.x[from] + word.x[to]) / 2));
  for (const line of linesOf(words)) {
    let before: { word: Word; cell: number } | null = null;
    for (const whole of line.words) {
      for (const word of divide(whole, homeOf)) {
        let cell = homeOf(word, 0, word.text.length);
        const first = homeOf(word, 0, 1), last = homeOf(word, word.text.length - 1, word.text.length);
        if (first !== last) { marks.set(first, "crosses"); marks.set(last, "crosses"); }
        if (before && before.cell !== cell) {
          const gap = word.x[0] - right(before.word);
          // One text that goes on past the line of its cell. It stays together, where it started. Otherwise a gap no
          // wider than a space can still be one text.
          if (before.word.run === word.run && !word.placed.has(0) && gap < 0.6 * word.size) { marks.set(before.cell, "crosses"); marks.set(cell, "crosses"); cell = before.cell; }
          else if (gap < 0.32 * word.size) { marks.set(before.cell, "crosses"); marks.set(cell, "crosses"); }
        }
        put(cell, word);
        before = { word, cell };
      }
    }
  }

  const rows: PageRow[] = [];
  for (let r = 0; r < height; r++) {
    const own = Array.from({ length: width }, (_, c) => find(r * width + c));
    const bandWords = [...new Set(own)].filter((cell) => Math.floor(cell / width) === r).flatMap((cell) => held.get(cell) ?? []);
    const alone = own.every((cell) => groups.get(cell)!.every((index) => Math.floor(index / width) === r));
    // How many lines of text go across most columns. One row with several of those holds several residents.
    const filled = new Set(own.filter((cell) => held.has(cell))).size;
    const full = filled < 3 ? 0 : linesOf(bandWords).filter((line) => new Set(line.words.map((word) => homeOf(word, 0, word.text.length))).size >= Math.max(3, 0.6 * filled)).length;
    if (full >= 3 && alone) { rows.push(...rowsOfLines(linesOf(bandWords), xs, [], true).rows); continue; }
    const row: PageRow = { cells: [], marks: {}, merged: {}, doubt: full === 2 ? "Two lines of text go across this row, so it may hold more than one resident." : null, top: ys[r] };
    own.forEach((cell, c) => {
      const from = Math.floor(cell / width);
      if (cell !== r * width + c) { row.merged[c] = [rows.length - (r - from), cell % width]; return; }
      const members = groups.get(cell)!;
      const until = Math.max(...members.map((index) => index % width));
      const { text, mark } = textOfCell(held.get(cell) ?? [], xs[until + 1] - xs[c] - 6);
      if (text) { while (row.cells.length < c) row.cells.push(""); row.cells[c] = text; }
      const found = mark === "letters" ? mark : marks.get(cell) ?? (broken.has(cell) && text ? "crosses" : mark);
      if (found) row.marks[c] = found;
    });
    rows.push(row);
  }
  return rows;
}

/** A word that lies over a line is two words, if the program that made the file placed the second part by itself. */
function divide(word: Word, homeOf: (word: Word, from: number, to: number) => number): Word[] {
  for (const at of word.placed) {
    if (at === 0 || homeOf(word, at - 1, at) === homeOf(word, at, at + 1)) continue;
    return [part(word, 0, at), ...divide(part(word, at, word.text.length), homeOf)];
  }
  return [word];
}

// -- Tables without lines ---------------------------------------------------------------

type Segment = { x0: number; x1: number; words: Word[] };
/**
 * Where a column surely starts, even when the text before it touches it: on many lines a text was placed at exactly
 * this position, with another distance to the text before it every time. After a mere space that distance is the same.
 */
function columnStarts(lines: TextLine[], byLetter: boolean): number[] {
  const starts = lines.flatMap(({ words, size }, line) => words.flatMap((word, index) => [...word.placed].filter((letter) => !letter || !byLetter).map((letter) => {
    const before = letter ? word.x[letter] - word.ends[letter - 1] : index ? word.x[0] - right(words[index - 1]) : null;
    return { x: word.x[letter], line, space: before === null ? null : before / size };
  }))).sort((a, b) => a.x - b.x);
  const found: number[] = [];
  for (let from = 0; from < starts.length;) {
    let to = from;
    while (to < starts.length && starts[to].x - starts[from].x < 0.8) to++;
    const group = starts.slice(from, to);
    const spaces = group.flatMap(({ space }) => (space === null ? [] : [space]));
    const on = new Set(group.map(({ line }) => line));
    const x = starts[from].x;
    const usual = median(spaces);
    if (on.size >= Math.max(3, 0.25 * lines.length) && spaces.filter((space) => Math.abs(space - usual) > 0.25).length >= Math.max(2, 0.2 * spaces.length)) {
      const through = lines.filter(({ words }, line) => !on.has(line) && words.some((word) => word.x[0] < x - 1 && right(word) > x + 1)).length;
      if (through <= 0.25 * on.size) found.push(x);
    }
    from = to;
  }
  return found;
}
/** The words of a line, divided where a column starts. */
const dividedAt = (line: TextLine, starts: number[], byLetter: boolean): TextLine => ({
  ...line, words: line.words.flatMap((word) => {
    const at = [...word.placed].filter((letter) => (!letter || !byLetter) && starts.some((x) => Math.abs(word.x[letter] - x) < 0.8)).sort((a, b) => a - b);
    if (!at.length) return [word];
    return [0, ...at.filter(Boolean)].map((from, index, all) => ({ ...part(word, from, all[index + 1] ?? word.text.length), first: from > 0 || at[0] === 0 }));
  }),
});
/** The texts of a line that are apart from each other. */
function segmentsOf(line: TextLine): Segment[] {
  const segments: Segment[] = [];
  for (const word of line.words) {
    const last = segments[segments.length - 1];
    const gap = last ? word.x[0] - last.x1 : 0;
    if (!last || word.first || gap >= 0.6 * line.size || (gap >= 0.35 * line.size && word.placed.has(0) && last.words[0].run !== word.run)) segments.push({ x0: word.x[0], x1: right(word), words: [word] });
    else { last.words.push(word); last.x1 = Math.max(last.x1, right(word)); }
  }
  return segments;
}

/** The strips of the page that hold text, between strips that are empty from top to bottom. */
function columnsOf(lines: TextLine[], starts: number[]): number[][] {
  const segments = lines.flatMap((line) => segmentsOf(line).map((segment, index, all) => ({ ...segment, x1: Math.min(segment.x1, (all[index + 1]?.x0 ?? Infinity) - 0.01) })));
  const size = median(lines.map((line) => line.size));
  // A few texts that are too long for their column do not hide the strip beside it. They are marked.
  const allowed = Math.floor(lines.length * 0.03);
  const events = segments.flatMap(({ x0, x1 }): [number, number][] => [[x0, 1], [x1, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const columns: number[][] = [];
  let open = 0;
  let start: number | null = null;
  for (const [x, change] of events) {
    open += change;
    if (open > allowed && start === null) {
      const last = columns[columns.length - 1];
      if (last && x - last[1] < 0.35 * size && !starts.some((at) => Math.abs(at - x) < 1)) { start = last[0]; columns.pop(); } else start = x;
    } else if (open <= allowed && start !== null) { columns.push([start, x]); start = null; }
  }
  // A column with hardly any text, such as Suffix.
  for (const { x0, x1 } of allowed ? segments : []) {
    if (columns.every(([from, to]) => x1 < from || x0 > to)) columns.push([x0, x1]);
  }
  columns.sort((a, b) => a[0] - b[0]);
  return columns;
}

function withoutLines(page: number, whole: TextLine[], drawn: Line[]): { parts: Part[]; left: TextLine[] } {
  const words = whole.flatMap((line) => line.words);
  const letters = words.reduce((sum, word) => sum + word.text.length, 0);
  // Some programs place every letter, or every word, by itself. Then that says nothing about columns.
  const byLetter = words.reduce((sum, word) => sum + word.placed.size, 0) > 0.5 * letters;
  const near = whole.flatMap((line) => line.words.filter((word, index) => index > 0 && word.x[0] - right(line.words[index - 1]) < 0.4 * line.size));
  const byWord = byLetter || near.filter((word) => word.placed.has(0)).length > 0.5 * near.length;
  const starts = columnStarts(whole, byLetter);
  const lines = whole.map((line) => dividedAt(line, starts, byLetter));
  const parts: Part[] = [];
  const used = new Set<TextLine>();
  const wide = lines.map((line) => segmentsOf(line).length >= 3);

  const solve = (from: number, to: number): void => {
    while (from < to && !wide[from]) from++;
    while (to > from && !wide[to - 1]) to--;
    const block = lines.slice(from, to);
    const tabular = block.filter((_, index) => wide[from + index]);
    if (tabular.length < 3) return;
    const columns = columnsOf(tabular, starts);
    const usual = median(tabular.map((line) => segmentsOf(line).length));
    // Text between the rows that is no part of them, or a wide gap, can mean that there are two tables.
    let cut = -1, most = 0;
    for (let index = from + 1; index < to; index++) {
      const gap = lines[index].y - lines[index - 1].y;
      const title = !wide[index] && wide[index + 1] && segmentsOf(lines[index]).length === 1 && gap > 1.2 * (lines[index + 1].y - lines[index].y);
      const weight = gap / lines[index].size + (title ? 4 : 0);
      if (weight > most) { most = weight; cut = index; }
    }
    if (columns.length < 3 || columns.length < 0.75 * usual || most > 7) {
      if (cut > from && most > 3) { solve(from, cut); solve(cut, to); }
      return;
    }
    // The rest of a long text can follow the last row.
    while (to < lines.length && !wide[to] && !used.has(lines[to]) && lines[to].y - lines[to - 1].y <= 1.45 * lines[to].size && !NOTE.test(textOf(lines[to].words).text)) to++;
    // The first lines of a long text can stand above the first row.
    const second = columns[1][0];
    while (from > 0 && !wide[from - 1] && !used.has(lines[from - 1]) && /\d/.test(textOf(tabular[0].words).text) && lines[from].y - lines[from - 1].y <= 1.45 * lines[from].size && lines[from - 1].words[0].x[0] >= second - lines[from].size) from--;
    const chosen = lines.slice(from, to);
    const edges = [columns[0][0], ...columns.slice(1).map(([start], index) => (columns[index][1] + start) / 2), columns[columns.length - 1][1]];
    const rules = drawn.filter((line) => line.y0 === line.y1 && line.x1 - line.x0 > 0.5 * (edges[edges.length - 1] - edges[0])).map((line) => line.y0);
    const { rows, mixed } = rowsOfLines(chosen, edges, rules, byWord);
    if (rows.length < 3) return;
    chosen.forEach((line) => used.add(line));
    parts.push({ page, ruled: false, mixed, edges, rows, title: "", top: chosen[0].y - chosen[0].size, bottom: chosen[chosen.length - 1].y });
  };
  solve(0, lines.length);
  return { parts, left: lines.filter((line) => !used.has(line)) };
}

/**
 * Every line of text with most of the columns is a row. A line with only a few of them is the rest of the row above or
 * below when it is clearly nearer to that one, and is marked. Otherwise it stands by itself and its neighbours are marked.
 */
function rowsOfLines(lines: TextLine[], edges: number[], rules: number[], byWord: boolean): { rows: PageRow[]; mixed: number[] } {
  const columnAt = (x: number) => { let i = 0; while (i < edges.length - 2 && x >= edges[i + 1]) i++; return i; };
  const read = lines.map((line) => {
    const cells = new Map<number, Word[]>();
    const crossing = new Set<number>();
    const apart = new Set<number>();
    for (const [index, segment] of segmentsOf(line).entries()) {
      const slack = 0.35 * line.size;
      const first = columnAt(segment.x0 + slack), last = columnAt(segment.x1 - slack);
      for (let c = first; c <= last && last > first; c++) crossing.add(c);
      const home = last > first ? first : columnAt((segment.x0 + segment.x1) / 2);
      // Two texts that are apart in one column: a second column may have been missed.
      // A word at the start of a column, but with only a space before it, can also belong to a long text before it.
      const before = segmentsOf(line)[index - 1];
      if (byWord && before && segment.x0 - before.x1 < 0.4 * line.size) { crossing.add(home); crossing.add(columnAt(before.x1 - slack)); }
      // So can a text that was placed by itself close to another, in a file where whole texts are written in one go.
      if (!byWord && segment.words.some((word, index) => index > 0 && word.placed.has(0) && word.run !== segment.words[index - 1].run)) crossing.add(home);
      if (cells.has(home)) { cells.get(home)!.push(...segment.words); crossing.add(home); apart.add(home); } else cells.set(home, [...segment.words]);
    }
    return { line, cells, crossing, apart };
  });
  // Two texts apart from each other in many cells of a column, or in its name: two columns, too close to be told apart.
  const mixed = edges.slice(1).flatMap((_, c) => (read.some(({ apart, line }, index) => apart.has(c) && (index === 0 || !/\d/.test(textOf(line.words).text))) || read.filter(({ apart }) => apart.has(c)).length >= Math.max(2, 0.15 * read.length) ? [c] : []));
  const usual = median(read.map(({ cells }) => cells.size).filter((size) => size >= 3)) || edges.length - 1;
  const firstFilled = read.filter(({ cells }) => cells.size >= 3 && cells.has(0)).length >= 0.8 * read.filter(({ cells }) => cells.size >= 3).length;
  const main = read.map(({ cells }) => cells.size >= Math.max(2, Math.ceil(0.6 * usual)) && (cells.has(0) || !firstFilled || (usual >= 5 && cells.size >= usual - 1)));
  const gap = (index: number) => read[index].line.y - read[index - 1].line.y;
  const ruleBefore = (index: number) => rules.some((y) => y > read[index - 1].line.y - 0.2 * read[index - 1].line.size && y < read[index].line.y - 0.3 * read[index].line.size);
  const between = median(main.flatMap((is, index) => (is && index && main[index - 1] ? [gap(index)] : [])));

  // Where a new row starts, and which lines could not be placed.
  const starts = new Set<number>([0]);
  const stray = new Set<number>();
  for (let index = 1; index < read.length; index++) if (main[index] && main[index - 1]) starts.add(index);
  for (let index = 0; index < read.length; index++) {
    if (main[index]) continue;
    let end = index;
    while (end < read.length && !main[end]) end++;
    // The gaps from the row above, through these lines, to the row below.
    const borders = Array.from({ length: end - index + 1 }, (_, i) => index + i).filter((at) => at > 0 && at < read.length);
    const ruled = borders.filter(ruleBefore);
    const text = textOf(read[index].line.words).text;
    if (ruled.length) ruled.forEach((at) => starts.add(at));
    else if (end - index === 1 && read[index].cells.size === 1 && (HEADING.test(text) || NOTE.test(text))) borders.forEach((at) => starts.add(at));
    else {
      const gaps = borders.map(gap);
      const largest = Math.max(...gaps);
      const others = gaps.filter((value) => value !== largest);
      const near = between > 0 && gaps.every((value) => value <= 0.8 * between);
      const clear = index === 0 || end === read.length ? (near ? -1 : null)
        : gaps.length - others.length === 1 && others.every((value) => largest >= 1.25 * value) ? borders[gaps.indexOf(largest)] : null;
      if (clear === null) { borders.forEach((at) => starts.add(at)); for (let at = index; at < end; at++) stray.add(at); }
      else if (clear >= 0) starts.add(clear);
    }
    index = end - 1;
  }

  const rows: PageRow[] = [];
  const rowOf: number[] = [];
  /** Rows without a line that has most of the columns. */
  const loose: number[] = [];
  let current: typeof read = [];
  const finish = () => {
    if (!current.length) return;
    const row: PageRow = { cells: [], marks: {}, merged: {}, doubt: null, top: current[0].line.y - current[0].line.size };
    for (let c = 0; c < edges.length - 1; c++) {
      const pieces = current.flatMap(({ cells }) => (cells.has(c) ? [textOf(cells.get(c)!)] : []));
      const text = pieces.reduce((joined, { text: next }) => (joined ? `${joined}${/\p{L}-$/u.test(joined) ? "" : " "}${next}` : next), "");
      if (text) { while (row.cells.length < c) row.cells.push(""); row.cells[c] = text; }
      if (text.includes(UNKNOWN_LETTER)) row.marks[c] = "letters";
      else if (pieces.some(({ clear }) => !clear) || current.some(({ crossing }) => crossing.has(c))) row.marks[c] = "crosses";
      else if (pieces.length > 1) row.marks[c] = "lines";
    }
    const from = read.indexOf(current[0]);
    const until = from + current.length;
    const boxed = from > 0 && ruleBefore(from) && (until === read.length || ruleBefore(until));
    const heading = row.cells.filter(Boolean).length === 1 && (HEADING.test(row.cells.find(Boolean)!) || NOTE.test(row.cells.find(Boolean)!));
    if (!boxed && !heading && !current.some((line) => main[read.indexOf(line)])) loose.push(rows.length);
    rows.push(row);
    current = [];
  };
  read.forEach((line, index) => { if (starts.has(index)) finish(); current.push(line); rowOf.push(rows.length); });
  finish();
  for (const index of stray) {
    const words = quote(textOf(read[index].line.words).text);
    for (const near of [index - 1, index, index + 1]) {
      if (near >= 0 && near < read.length && (near === index || !stray.has(near))) rows[rowOf[near]].doubt ??= `The text ${words} is near this row, but the PDF does not show which row it belongs to.`;
    }
  }
  for (const row of loose) {
    for (const near of [row - 1, row, row + 1]) if (rows[near]) rows[near].doubt ??= near === row ? "This row has only a few details, and may be a part of the row above or below it." : `The row ${near < row ? "below" : "above"} has only a few details, and may be a part of this one.`;
  }
  return { rows, mixed };
}
