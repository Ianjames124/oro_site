import { withTransaction, lockByName } from "../database/transaction.ts";
import { countAndRecordAttempt } from "../repositories/auditRepository.ts";
import { rateLimited } from "../errors/AppError.ts";
import { sign } from "../utils/crypto.ts";

/** A committed budget is independent of the later credential transaction. */
export async function authBudget(scope: string, subjects: { key: string; limit: number }[], seconds: number,
  message = "Too many attempts. Please try again later.") {
  const denied = await withTransaction(async (client) => {
    let exceeded = false;
    const budgets = subjects.map(s => ({ ...s, hash: sign(["rate", scope, s.key]) }))
      .sort((a, b) => a.hash.localeCompare(b.hash));
    for (const budget of budgets) {
      await lockByName(client, `auth-rate:${scope}:${budget.hash}`);
      const previous = await countAndRecordAttempt(client, scope, budget.hash, seconds);
      exceeded ||= previous >= budget.limit;
    }
    return exceeded;
  });
  if (denied) throw rateLimited(message, seconds);
}
