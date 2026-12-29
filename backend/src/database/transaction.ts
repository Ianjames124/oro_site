/**
 * Transaction and locking helpers.
 *
 * Every transaction-dependent operation runs its whole unit of work on one
 * checked-out client: taking a second connection mid-transaction would see a
 * different snapshot and defeat the locking below.
 */
import type pg from "pg";
import { pool, type Queryable } from "./pool.ts";

export type TxClient = pg.PoolClient;

/**
 * Runs `work` inside BEGIN/COMMIT, rolling back on any thrown error. The client
 * is always released, including when the rollback itself fails.
 *
 * A connection that breaks reports it as an event as well. While the client is checked out nobody else listens, and
 * an unheard error event ends the whole process, so it is heard here: the query that fails tells the caller, the
 * database undoes the transaction, and the broken connection is thrown away instead of going back to the pool.
 */
export async function withTransaction<T>(
  work: (client: TxClient) => Promise<T>,
  options: { isolation?: "read committed" | "repeatable read" | "serializable" } = {},
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => { broken ??= error; };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    if (options.isolation && options.isolation !== "read committed") {
      await client.query(`SET TRANSACTION ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
    }
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackError: unknown) => {
      console.error("[database] rollback failed", (rollbackError as Error).message);
    });
    throw err;
  } finally {
    client.off("error", onError);
    client.release(broken);
  }
}

/**
 * Transaction-scoped advisory lock, replacing the legacy MySQL GET_LOCK pairs.
 *
 * pg_advisory_xact_lock releases automatically at COMMIT or ROLLBACK, so unlike
 * GET_LOCK/RELEASE_LOCK a lock can never be leaked by an early return or a
 * thrown error. The lock key is derived from the name by the server.
 */
export async function lockByName(client: TxClient, name: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [name]);
}

/**
 * Tries to take the lock without waiting. Returns false when another
 * transaction holds it, which callers surface as 409 "please retry" — the same
 * outcome the legacy five-second GET_LOCK timeout produced.
 */
export async function tryLockByName(client: TxClient, name: string): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
    [name],
  );
  return rows[0].locked;
}

/** Namespaced lock name for a single appointment date. */
export function appointmentDateLock(date: string): string {
  return `oroconnect:appointments:${date}`;
}

/**
 * Namespaced lock name for one resident's booking activity. Always taken before
 * the date lock, so two requests from the same resident for different dates
 * cannot both pass the one-active-appointment-per-day check.
 */
export function appointmentResidentLock(userId: number): string {
  return `oroconnect:appointments:resident:${userId}`;
}

/** True when the error is a unique-violation on the named constraint. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  if (e?.code !== "23505") return false;
  return constraint ? e.constraint === constraint : true;
}

/** True when the error came from one of the schema's immutability triggers. */
export function isImmutabilityViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === "45000";
}

/** Convenience for repositories that accept either the pool or a tx client. */
export function queryable(client?: Queryable): Queryable {
  return client ?? pool;
}
