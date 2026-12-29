/**
 * Reads an uploaded file, or writes a report, in a separate thread with a memory and a time limit, so that a harmful or huge file can
 * fail without taking the server, and everybody else using it, down with it. One file at a time.
 */
import { Worker } from "node:worker_threads";
import { badRequest, serviceUnavailable, validationFailed } from "../../errors/AppError.ts";
import type { ImportBook, ImportLimits, Separator } from "./readFile.ts";
import type { SheetToWrite } from "./spreadsheet.ts";

export type ReadLimits = ImportLimits & { memoryMb: number; seconds: number };
const TOO_HEAVY = "The file needs more memory or time than is allowed, so reading it was stopped. Copy only the resident list to a new workbook, or divide it over more files.";
const UNREADABLE = "The file could not be read. It may be damaged. Open it in Excel, save it again and choose the new copy.";

/** By its content. Some programs write something before it. */
export const isPdf = (bytes: Uint8Array): boolean => Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(1_024, bytes.byteLength)).includes("%PDF-");

let busy = false;

/** `signal` ends the reading when nobody waits for it any more. */
export async function readInWorker(bytes: Uint8Array, extension: string, limits: ReadLimits, separator?: Separator, signal?: AbortSignal): Promise<ImportBook> {
  if (busy) throw serviceUnavailable("Another file is being read right now. Wait a moment, then try again.");
  return run<ImportBook>({ bytes, extension, limits, separator }, limits, UNREADABLE, { signal, watch: isPdf(bytes) });
}

/** Makes an Excel file. Waits a little for another file, since nobody has to choose anything again. */
export async function writeInWorker(sheets: SheetToWrite[], limits: { memoryMb: number; seconds: number }): Promise<Uint8Array> {
  for (let tries = 0; busy && tries < 100; tries++) await new Promise((done) => setTimeout(done, 200));
  if (busy) throw serviceUnavailable("The server is busy with another file. Wait a moment, then try again.");
  return run<Uint8Array>({ sheets }, limits, "The file could not be made. Try again.");
}

/**
 * A small PDF can unpack to gigabytes in memory that the limit of the thread does not count. So with `watch` the memory
 * of the whole server is looked at, and the thread is stopped when it grows by more than a file ever needs.
 */
const WATCH_MS = 50;
const BESIDE_THE_LIMIT_MB = 64;

async function run<T>(workerData: object, limits: { memoryMb: number; seconds: number }, failed: string, { signal, watch = false }: { signal?: AbortSignal; watch?: boolean } = {}): Promise<T> {
  busy = true;
  try {
    return await new Promise<T>((resolve, reject) => {
      const file = import.meta.url.endsWith(".ts") ? "./importWorker.ts" : "./importWorker.js";
      const worker = new Worker(new URL(file, import.meta.url), {
        workerData, env: {},
        resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      });
      const stop = () => finish(() => reject(badRequest("Reading the file was cancelled.")));
      const most = process.memoryUsage.rss() + (limits.memoryMb + BESIDE_THE_LIMIT_MB) * 1_000_000;
      const guard = watch ? setInterval(() => { if (process.memoryUsage.rss() > most) finish(() => reject(validationFailed(TOO_HEAVY))); }, WATCH_MS) : undefined;
      const timer = setTimeout(() => finish(() => reject(validationFailed(TOO_HEAVY))), limits.seconds * 1000);
      // Only the first outcome counts: stopping the thread also makes it report that it has ended.
      let finished = false;
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(guard);
        signal?.removeEventListener("abort", stop);
        void worker.terminate().then(settle, settle);
      };
      if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
      worker.once("message", ({ done, refused }: { done?: T; refused?: string }) =>
        finish(() => (done ? resolve(done) : reject(validationFailed(refused || failed)))));
      worker.once("error", (error: { code?: string }) => finish(() => reject(validationFailed(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? TOO_HEAVY : failed))));
      worker.once("exit", () => finish(() => reject(validationFailed(failed))));
    });
  } finally {
    busy = false;
  }
}
