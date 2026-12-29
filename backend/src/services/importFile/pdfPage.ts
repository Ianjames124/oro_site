/**
 * What is drawn on one page of a PDF: every word with its exact place, and every straight line. Runs inside
 * importWorker.ts.
 *
 * A PDF has no tables, only letters and lines at a position. pdf.js reads the file; the positions are worked out here,
 * letter by letter, because its own text pieces can run from one column into the next.
 */
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

/** Letters that belong together. `x` has the left side of every letter, and the right side of the last one. */
export type Word = {
  text: string[]; x: number[]; /** The right side of every letter. */ ends: number[]; /** The line it stands on, from the top of the page. */ y: number; size: number;
  /** Letters that the program that made the file placed by themselves. A new column always starts with one. */
  placed: Set<number>;
  /** Words written in one go have the same number. */
  run: number;
  space: boolean;
  /** Part of it lies beyond the side of the page, or a narrow gap in it may be a space. */
  unsure?: boolean;
  /** The first word of a column. */
  first?: boolean;
};
export type Line = { x0: number; y0: number; x1: number; y1: number };
export type PageContent = {
  words: Word[]; lines: Line[];
  /** Letters that do not show (a scan with recognised text), that are not upright, or that have no known meaning. */
  hidden: number; sideways: number; unknown: number; letters: number;
  /** Letters beyond the sides of the page. */
  beyond: number;
  /** Letters and digits, to compare with a second way of reading. */
  count: Map<string, number>;
};
type Matrix = readonly [number, number, number, number, number, number];
type Glyph = { unicode?: string; width?: number; isSpace?: boolean } | number;
type Operators = { fnArray: number[]; argsArray: unknown[][] };

const times = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];
const at = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
export const UNKNOWN_LETTER = "\uFFFD";
const NO_MEANING = /[\u0000-\u001F\u007F-\u009F\uFFFD\uFFFE\uFFFF\uE000-\uF8FF]/;
const STROKES = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const FILLS = new Set<number>([OPS.fill, OPS.eoFill]);
/** A filled shape this narrow is a line. */
const THIN = 3;

export function countLetters(count: Map<string, number>, text: string): void {
  for (const letter of text.normalize("NFKC")) if (/[\p{L}\p{N}]/u.test(letter)) count.set(letter, (count.get(letter) ?? 0) + 1);
}

type State = { ctm: Matrix; size: number; unit: number; charSpace: number; wordSpace: number; scale: number; rise: number; leading: number; mode: number };

/** `view` turns the page upright, with 0,0 at its top left. */
export function readPage({ fnArray, argsArray }: Operators, view: Matrix, size: { width: number; height: number }, unitOf: (font: string) => number): PageContent {
  const page: PageContent = { words: [], lines: [], hidden: 0, sideways: 0, unknown: 0, letters: 0, beyond: 0, count: new Map() };
  let state: State = { ctm: view, size: 0, unit: 0.001, charSpace: 0, wordSpace: 0, scale: 1, rise: 0, leading: 0, mode: 0 };
  const saved: State[] = [];
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  let x = 0, y = 0, lineX = 0, lineY = 0;
  let placed = true;
  let run = 0;
  let word: Word | null = null;

  const move = (toX: number, toY: number) => { x = lineX = toX; y = lineY = toY; placed = true; run += 1; };
  const show = (glyphs: Glyph[]) => {
    const across = state.size * state.unit;
    for (const glyph of glyphs) {
      if (typeof glyph === "number") { x -= (glyph / 1000) * state.size * state.scale; continue; }
      const width = (glyph.width ?? 0) * across * state.scale;
      const spacing = ((glyph.isSpace ? state.wordSpace : 0) + state.charSpace) * state.scale;
      const placing = times(state.ctm, matrix);
      const [left, base] = at(placing, x, y + state.rise);
      const [right, end] = at(placing, x + width, y + state.rise);
      const height = Math.hypot(placing[2], placing[3]) * Math.abs(state.size);
      x += width + spacing;
      const text = glyph.unicode ?? "";
      if (glyph.isSpace || /^\s*$/.test(text)) {
        // A letter without any meaning is not a space.
        if (text === "" && !glyph.isSpace && width > 0) { page.unknown += 1; page.letters += 1; add(UNKNOWN_LETTER, left, right, base, height); continue; }
        if (word) word.space = true;
        word = null;
        continue;
      }
      if (/^[\u00AD\u200B-\u200F\u2060\uFEFF]+$/.test(text)) continue;
      // Beside the page: never visible.
      if (right < 0 || left > size.width || base < 0 || base > size.height) { page.beyond += 1; if (word) word.unsure = true; continue; }
      countLetters(page.count, text);
      page.letters += 1;
      if (state.mode === 3 || state.mode === 7) { page.hidden += 1; continue; }
      if (Math.abs(end - base) > 0.05 * Math.abs(right - left) + 0.01 || right < left || placing[3] * state.size > 0) { page.sideways += 1; continue; }
      const unknown = NO_MEANING.test(text);
      if (unknown) page.unknown += 1;
      add(unknown ? UNKNOWN_LETTER : text.normalize("NFKC"), left, right, base, height);
      if (right > size.width + 1 || left < -1) word!.unsure = true;
    }
  };
  const add = (text: string, left: number, right: number, base: number, height: number) => {
    // An accent that is written over the letter before it.
    if (word && /^\p{M}+$/u.test(text)) { word.text[word.text.length - 1] += text; return; }
    const gap = word ? left - word.x[word.x.length - 1] : 0;
    if (!word || Math.abs(base - word.y) > 0.1 * height || Math.abs(height - word.size) > 0.2 * height || gap > 0.15 * height || gap < -0.3 * height) {
      word = { text: [], x: [left], ends: [], y: base, size: height, placed: new Set(), run, space: false };
      page.words.push(word);
    } else {
      word.x[word.x.length - 1] = left;
      if (placed && gap > 0.07 * height) word.unsure = true;
    }
    if (placed) word.placed.add(word.text.length);
    placed = false;
    word.text.push(text);
    word.x.push(right);
    word.ends.push(right);
  };

  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i] ?? [];
    switch (fnArray[i]) {
      case OPS.save: case OPS.beginGroup: saved.push({ ...state }); break;
      case OPS.restore: case OPS.endGroup: case OPS.paintFormXObjectEnd: state = saved.pop() ?? state; break;
      case OPS.transform: state.ctm = times(state.ctm, args as unknown as Matrix); break;
      case OPS.paintFormXObjectBegin:
        saved.push({ ...state });
        if (args[0]) state.ctm = times(state.ctm, args[0] as Matrix);
        break;
      case OPS.beginText: matrix = [1, 0, 0, 1, 0, 0]; move(0, 0); break;
      case OPS.setTextMatrix: matrix = args[0] as Matrix; move(0, 0); break;
      case OPS.moveText: move(lineX + (args[0] as number), lineY + (args[1] as number)); break;
      case OPS.setLeadingMoveText: state.leading = args[1] as number; move(lineX + (args[0] as number), lineY + (args[1] as number)); break;
      case OPS.nextLine: move(lineX, lineY + state.leading); break;
      case OPS.setLeading: state.leading = -(args[0] as number); break;
      case OPS.setFont: state.unit = unitOf(args[0] as string); state.size = args[1] as number; break;
      case OPS.setCharSpacing: state.charSpace = args[0] as number; break;
      case OPS.setWordSpacing: state.wordSpace = args[0] as number; break;
      case OPS.setHScale: state.scale = (args[0] as number) / 100; break;
      case OPS.setTextRise: state.rise = args[0] as number; break;
      case OPS.setTextRenderingMode: state.mode = args[0] as number; break;
      case OPS.showText: show(args[0] as Glyph[]); break;
      case OPS.constructPath: {
        const [paint, [path]] = args as [number, [ArrayLike<number> | null]];
        if (path && (STROKES.has(paint) || FILLS.has(paint))) addLines(page.lines, path, state.ctm, STROKES.has(paint));
        break;
      }
    }
  }
  page.words = withoutDoubles(page.words);
  return page;
}

/** The straight parts of a drawing. Of a filled shape only the ones that are thin enough to be a line. */
function addLines(lines: Line[], path: ArrayLike<number>, ctm: Matrix, stroked: boolean): void {
  let points: [number, number][] = [];
  let curved = false;
  const finish = () => {
    if (points.length > 1 && !curved) {
      if (stroked) for (let i = 1; i < points.length; i++) keep(points[i - 1], points[i]);
      else {
        const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
        const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        if (y1 - y0 <= THIN && x1 - x0 > y1 - y0) keep([x0, (y0 + y1) / 2], [x1, (y0 + y1) / 2]);
        else if (x1 - x0 <= THIN && y1 - y0 > x1 - x0) keep([(x0 + x1) / 2, y0], [(x0 + x1) / 2, y1]);
      }
    }
    points = [];
    curved = false;
  };
  const keep = ([ax, ay]: [number, number], [bx, by]: [number, number]) => {
    if (Math.abs(ay - by) < 0.7 && Math.abs(ax - bx) > 0.2) lines.push({ x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: (ay + by) / 2, y1: (ay + by) / 2 });
    else if (Math.abs(ax - bx) < 0.7 && Math.abs(ay - by) > 0.2) lines.push({ x0: (ax + bx) / 2, x1: (ax + bx) / 2, y0: Math.min(ay, by), y1: Math.max(ay, by) });
  };
  // Move, line, curve, short curve, close: the numbers that pdf.js uses, each followed by its points.
  const LENGTH = [2, 2, 6, 4, 0];
  for (let i = 0; i < path.length;) {
    const what = path[i++];
    if (what === 0) { finish(); points.push(at(ctm, path[i], path[i + 1])); }
    else if (what === 1) points.push(at(ctm, path[i], path[i + 1]));
    else if (what === 4) { if (points.length) points.push(points[0]); }
    else curved = true;
    i += LENGTH[what] ?? path.length;
  }
  finish();
}

/** Some programs make bold letters by writing a word twice, a hair's breadth apart. */
function withoutDoubles(words: Word[]): Word[] {
  const seen = new Map<string, Word[]>();
  return words.filter((word) => {
    const text = word.text.join("");
    const same = seen.get(text);
    if (same?.some((other) => Math.abs(other.x[0] - word.x[0]) < 0.12 * word.size && Math.abs(other.y - word.y) < 0.12 * word.size)) return false;
    if (same) same.push(word); else seen.set(text, [word]);
    return true;
  });
}
