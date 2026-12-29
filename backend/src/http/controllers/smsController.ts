/** Text messages in the administrator website: the queue, the Semaphore account, and sending again. */
import type { Context } from "hono";
import type { AppEnv } from "../../middleware/auth.ts";
import { parseBody, parseQuery, z } from "../../middleware/validate.ts";
import { SMS_STATUSES } from "../../repositories/smsRepository.ts";
import * as sms from "../../services/smsService.ts";
import { legacyPagination, ok } from "../respond.ts";

const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(SMS_STATUSES).optional(),
  type: z.enum(["registration", "appointment", "document", "complaint", "test"]).optional(),
});

export async function listMessages(c: Context<AppEnv>) {
  const { page, limit, status, type } = parseQuery(c, listSchema);
  const { messages, totals, total } = await sms.listSms({ status, type, limit, offset: (page - 1) * limit });
  return ok(c, { messages, totals, pagination: legacyPagination(page, limit, total) }, "Text messages loaded.");
}

export async function status(c: Context<AppEnv>) {
  return ok(c, { sms: await sms.getSmsStatus() }, "SMS status loaded.");
}

const retrySchema = z.object({
  id: z.coerce.number().int().positive(),
  /** The administrator has checked an uncertain message and wants it sent again. */
  confirm_uncertain: z.boolean().optional(),
});

export async function retryMessage(c: Context<AppEnv>) {
  const body = await parseBody(c, retrySchema);
  const message = await sms.retrySms(c.get("user"), body.id, body.confirm_uncertain === true);
  return ok(c, { message }, "The message is back in the queue.");
}
