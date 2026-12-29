/** The other thread: reads or writes one file and stops. It has its own memory limit and no access to the server's settings. */
import { parentPort, workerData } from "node:worker_threads";
import { ImportRefused } from "../../utils/delimitedText.ts";

// The spreadsheet library prints what it does not recognise, which could be a piece of the file.
for (const name of ["log", "info", "warn", "error", "debug"] as const) console[name] = () => {};

const { bytes, extension, limits, separator, sheets } = workerData;
try {
  if (sheets) {
    const { writeSpreadsheet } = await import("./spreadsheet.ts");
    parentPort!.postMessage({ done: writeSpreadsheet(sheets) });
  } else {
    const file = Buffer.from(bytes);
    // By its content, like every other kind of file. The PDF library is only loaded for a PDF.
    if (file.subarray(0, 1_024).includes("%PDF-")) {
      const { readPdf } = await import("./pdf.ts");
      parentPort!.postMessage({ done: await readPdf(file, limits) });
    } else {
      const { readFile } = await import("./readFile.ts");
      parentPort!.postMessage({ done: readFile(file, extension, limits, separator) });
    }
  }
} catch (error) {
  parentPort!.postMessage({ refused: error instanceof ImportRefused ? error.message : "" });
}
