/**
 * "Something changed" signals for open screens.
 *
 * A signal names a topic and who should look again. It never carries a name, a status or any other record
 * content: the client re-reads through the ordinary routes, which check who is asking every time.
 *
 * Signals travel through PostgreSQL NOTIFY, so several server processes on one database (a deploy overlap, or
 * the phone and admin copies used in local testing) all hear them. No table or migration is involved.
 */
import { pool, type Queryable } from "../database/pool.ts";

export const CHANNEL = "oroconnect_events";
export const TOPICS = ["documents", "appointments", "complaints", "residents", "announcements", "messages", "notices"] as const;
export type Topic = (typeof TOPICS)[number];
export type RealtimeEvent = { to: "admins" | "everyone"; topic: Topic } | { to: "user"; user: number; topic: Topic };

/** First match wins, so the narrower rules come first. */
const RULES: readonly [RegExp, Topic][] = [
  [/^\/notifications\/my(?:\/|$)/, "notices"],
  [/^\/(?:admin\/announcement|appointment\/announcement)/, "announcements"],
  [/^\/(?:documents?|admin\/documents?|admin\/document-(?:request|type))(?:\/|$)/, "documents"],
  [/^\/(?:appointment|admin\/officials)(?:\/|$)/, "appointments"],
  [/^\/(?:complaint|admin\/complaint)(?:\/|$)/, "complaints"],
  [/^\/(?:register$|face\/|admin\/(?:residents?|enrichment|auto-approval)(?:\/|$)|admin\/masterlist-import\/[^/]+\/import$)/, "residents"],
  [/^\/notifications\//, "messages"],
];

/** The topic a successful change on this path belongs to, or null when no open screen depends on it. */
export function topicFor(path: string): Topic | null {
  return RULES.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}

export function parseEvent(payload: string | undefined): RealtimeEvent | null {
  try {
    const event = JSON.parse(payload ?? "") as { to?: unknown; user?: unknown; topic?: unknown };
    if (!TOPICS.includes(event.topic as Topic)) return null;
    if (event.to === "user") return Number.isSafeInteger(event.user) ? (event as RealtimeEvent) : null;
    return event.to === "admins" || event.to === "everyone" ? (event as RealtimeEvent) : null;
  } catch {
    return null;
  }
}

/** Inside a transaction the signal is sent only if, and when, the transaction commits. */
export async function signal(client: Queryable, event: RealtimeEvent): Promise<void> {
  await client.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify(event)]);
}

/** After a change is already saved: a lost signal only means the screen refreshes at its usual time. */
export function signalAfter(...events: RealtimeEvent[]): void {
  for (const event of events) {
    signal(pool, event).catch((err: unknown) => console.error("[realtime] signal not sent", err instanceof Error ? err.message : err));
  }
}
