/** Reading comma- or tab-separated text. Every cell stays exactly as written: nothing is turned into a number or a date. */

/** The file, or the request to import it, cannot be used. The message is safe to show and to log. */
export class ImportRefused extends Error {}

/** RFC 4180: quoted cells, doubled quotes, and separators or line breaks inside quotes. Any kind of line ending. */
export function parseDelimited(input: string, separator = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  const broken = (what: string) => new ImportRefused(`Row ${rows.length + 1} of the file ${what}. Open it in Excel or WPS and save it as CSV UTF-8 again.`);
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (state === "quoted") {
      if (ch !== '"') cell += ch;
      else if (input[i + 1] === '"') { cell += '"'; i++; }
      else state = "closed";
    } else if (ch === separator || ch === "\n" || ch === "\r") {
      row.push(cell);
      cell = "";
      state = "plain";
      if (ch === separator) continue;
      if (ch === "\r" && input[i + 1] === "\n") i++;
      rows.push(row);
      row = [];
    } else if (state === "closed") throw broken("has text after a closing quotation mark");
    else if (ch === '"' && cell === "") state = "quoted";
    else cell += ch;
  }
  if (state === "quoted") throw new ImportRefused("The file ends inside a quoted cell: a quotation mark is not closed.");
  if (cell !== "" || row.length > 0 || state === "closed") { row.push(cell); rows.push(row); }
  return rows;
}
