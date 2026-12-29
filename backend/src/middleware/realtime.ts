/** After a change is saved, tells the open screens that show it to look again. */
import type { MiddlewareHandler } from "hono";
import { signalAfter, topicFor, type RealtimeEvent } from "../realtime/events.ts";
import type { AppEnv } from "./auth.ts";

export const announceChanges: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS" || c.res.status >= 300) return;
  const topic = topicFor(c.req.path);
  if (!topic) return;
  const user = c.get("sessionUser");
  // A resident's own change also reaches their other devices. Changes staff make to a resident's record reach that
  // resident through notifyUser, inside the same transaction.
  const own: RealtimeEvent[] = user?.role === "resident" ? [{ to: "user", user: user.id, topic }] : [];
  if (topic === "notices") signalAfter(...own);
  else if (topic === "announcements") signalAfter({ to: "everyone", topic });
  else signalAfter({ to: "admins", topic }, ...own);
};
