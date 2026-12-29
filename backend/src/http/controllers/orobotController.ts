/**
 * OroBot: the signed-in resident's read-only question endpoint.
 *
 * The question is answered and forgotten: nothing here writes chat history, and the only record of a request is
 * the hashed rate-limit counter shared with the rest of the authentication code.
 */
import type { Context } from "hono";
import { validationFailed } from "../../errors/AppError.ts";
import type { AppEnv } from "../../middleware/auth.ts";
import { parseBody, z } from "../../middleware/validate.ts";
import { authBudget } from "../../services/authRateLimit.ts";
import * as orobot from "../../services/orobotService.ts";
import { ok } from "../respond.ts";

/** Questions per signed-in account per minute, and per network caller per minute. */
export const ASSISTANT_PER_ACCOUNT = 12;
export const ASSISTANT_PER_CALLER = 60;

const questionSchema = z
  .object({
    question: z.string().trim().min(1, "Ask a question.").max(500, "Keep your question to 500 characters or fewer."),
    context_service: z.string().trim().max(60).nullable().optional(),
  })
  .strict();

export async function ask(c: Context<AppEnv>) {
  const user = c.get("user");
  const body = await parseBody(c, questionSchema);
  await authBudget(
    "orobot",
    [
      { key: "account:" + user.id, limit: ASSISTANT_PER_ACCOUNT },
      { key: "request:" + (c.env?.trustedPeer ?? "unattributed"), limit: ASSISTANT_PER_CALLER },
    ],
    60,
  );
  try {
    const answer = await orobot.answerQuestion(body.question, body.context_service ?? null);
    c.header("Cache-Control", "no-store");
    return ok(c, answer, "OroBot answered.");
  } catch (error) {
    if (error instanceof orobot.OroBotInputError) throw validationFailed(error.message);
    throw error;
  }
}
