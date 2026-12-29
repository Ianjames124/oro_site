/**
 * An uploaded resident list while an administrator works on it.
 *
 * Kept only in this program's memory: never in the database, on disk or in file storage. Each administrator has at
 * most one, nobody else can open it, and it is forgotten when it is replaced, closed, left alone, or the server restarts.
 */
import { env } from "../../config/env.ts";
import { notFound, serviceUnavailable } from "../../errors/AppError.ts";
import { randomToken } from "../../utils/crypto.ts";
import type { ImportBook } from "./readFile.ts";
import type { ImportResult } from "./finish.ts";
import type { Review } from "./review.ts";

export type ImportSession = {
  id: string;
  file: { name: string; size: number; sha256: string };
  book: ImportBook;
  /** The corrections and decisions made so far. */
  review: Review | null;
  /** Changes to the review happen one after the other. */
  queue: Promise<unknown>;
  /** An import that is being saved right now. */
  saving: Promise<ImportResult> | null;
  result: ImportResult | null;
  startedAt: number;
  usedAt: number;
};

const sessions = new Map<number, ImportSession>();
let timer: NodeJS.Timeout | null = null;
const GONE = "This file is no longer open here. For privacy it is removed after a while. Choose the file again.";

const expired = (session: ImportSession, now: number) =>
  session.saving === null && (now - session.usedAt > env.masterlistImport.idleMinutes * 60_000 || now - session.startedAt > env.masterlistImport.maxHours * 3_600_000);

export function sweepSessions(now = Date.now()): void {
  for (const [userId, session] of sessions) if (expired(session, now)) sessions.delete(userId);
  if (sessions.size === 0 && timer) { clearInterval(timer); timer = null; }
}

/** Refuses before a file is read when too many administrators have one open. */
export function assertRoomForSession(userId: number): void {
  sweepSessions();
  if (!sessions.has(userId) && sessions.size >= env.masterlistImport.maxSessions) {
    throw serviceUnavailable("Other administrators are importing right now. Try again later.");
  }
}

export function openSession(userId: number, file: ImportSession["file"], book: ImportBook, now = Date.now()): ImportSession {
  assertRoomForSession(userId);
  closeSession(userId);
  const session: ImportSession = { id: randomToken(16), file, book, review: null, queue: Promise.resolve(), saving: null, result: null, startedAt: now, usedAt: now };
  sessions.set(userId, session);
  timer ??= setInterval(sweepSessions, 60_000).unref();
  return session;
}

/** Somebody else's file, an expired one and one that never existed all give the same answer. */
export function getSession(userId: number, id: string, now = Date.now()): ImportSession {
  const session = sessions.get(userId);
  if (!session || session.id !== id) throw notFound(GONE);
  if (expired(session, now)) { sessions.delete(userId); throw notFound(GONE); }
  session.usedAt = now;
  return session;
}

export function closeSession(userId: number, id?: string): void {
  const session = sessions.get(userId);
  if (!session || (id !== undefined && session.id !== id)) return;
  sessions.delete(userId);
}
/** Work on a file that was closed or replaced stops at its next turn. */
export const isOpen = (session: ImportSession): boolean => [...sessions.values()].includes(session);

/** Runs `work` after everything that was asked for earlier. */
export function inOrder<T>(session: ImportSession, work: () => Promise<T>): Promise<T> {
  const result = session.queue.then(work);
  session.queue = result.catch(() => {});
  return result;
}
export const openSessions = (): number => sessions.size;
