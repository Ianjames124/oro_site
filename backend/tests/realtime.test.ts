/** The realtime endpoint: who may connect, who hears what, and that a signal never carries record content. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import WebSocket from "ws";
import { parseEvent, topicFor, type RealtimeEvent } from "../src/realtime/events.ts";
import { attachRealtime, originAllowed, SIGNED_OUT } from "../src/realtime/server.ts";
import { env } from "../src/config/env.ts";
import { closeDatabase } from "../src/database/pool.ts";

const people: Record<string, { id: number; role: "admin" | "resident" }> = {
  staff: { id: 1, role: "admin" }, ana: { id: 2, role: "resident" }, ben: { id: 3, role: "resident" },
};

async function start() {
  const server = createServer((_req, res) => { res.end("ok"); });
  let emit: (event: RealtimeEvent) => void = () => undefined, gap: () => void = () => undefined, listening = 0;
  const realtime = attachRealtime(server, {
    allowedOrigins: ["https://admin.example.invalid"],
    check: async (token) => people[token ?? ""] ?? null,
    listen: (onEvent, onGap) => { listening += 1; emit = onEvent; gap = onGap; return () => { listening -= 1; }; },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const open = async (who: string | null, origin?: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/realtime`, { ...(origin ? { origin } : {}), headers: who ? { Cookie: `other=1; ${env.sessionCookieName}=${who}` } : {} });
    const heard: string[] = [];
    socket.on("message", (data) => heard.push(String(data)));
    const outcome = await new Promise<number | "open">((resolve) => {
      socket.on("close", (code) => resolve(code));
      socket.on("error", () => resolve(0));
      // A refused session is told by a close straight after the handshake.
      socket.on("open", () => setTimeout(() => { if (socket.readyState === WebSocket.OPEN) resolve("open"); }, 60));
    });
    return { socket, heard, outcome };
  };
  return { open, emit: (event: RealtimeEvent) => emit(event), gap: () => gap(), listening: () => listening, realtime, port,
    stop: async () => { realtime.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

test("only a valid session may stay connected, and only from an allowed page", async () => {
  const h = await start();
  try {
    assert.equal((await h.open(null)).outcome, SIGNED_OUT);
    assert.equal((await h.open("nobody")).outcome, SIGNED_OUT);
    assert.equal(h.listening(), 0, "nothing listens to the database for a refused visitor");
    assert.equal((await h.open("staff", "https://elsewhere.invalid")).outcome, 0);
    assert.equal((await h.open("staff", "https://admin.example.invalid")).outcome, "open");
    assert.equal((await h.open("ana", `http://127.0.0.1:${h.port}`)).outcome, "open", "the Android app sends the server's own address");
    assert.equal(h.listening(), 1, "one database listener serves everyone");
  } finally { await h.stop(); }
});

test("a signal reaches the right people and names only a topic", async () => {
  const h = await start();
  try {
    const [staff, ana, ben] = [await h.open("staff"), await h.open("ana"), await h.open("ben")];
    h.emit({ to: "admins", topic: "documents" }); h.emit({ to: "user", user: 2, topic: "notices" }); h.emit({ to: "everyone", topic: "announcements" });
    await settle();
    assert.deepEqual(staff.heard, ['{"topic":"documents"}', '{"topic":"announcements"}']);
    assert.deepEqual(ana.heard, ['{"topic":"notices"}', '{"topic":"announcements"}']);
    assert.deepEqual(ben.heard, ['{"topic":"announcements"}']);
    h.gap(); await settle();
    assert.equal(ben.heard.at(-1), '{"topic":"all"}', "after a lost database connection everyone looks again");
  } finally { await h.stop(); }
});

test("signals are read strictly and origins compared exactly", () => {
  assert.equal(parseEvent("not json"), null); assert.equal(parseEvent('{"to":"admins","topic":"secrets"}'), null);
  assert.equal(parseEvent('{"to":"user","topic":"notices"}'), null);
  assert.deepEqual(parseEvent('{"to":"user","user":2,"topic":"notices"}'), { to: "user", user: 2, topic: "notices" });
  assert.equal(originAllowed("https://a.invalid", "b.invalid", []), false); assert.equal(originAllowed("null", "b.invalid", []), false);
  assert.equal(originAllowed(undefined, "b.invalid", []), true);
});

test("every route that changes something has a topic, or is known not to need one", () => {
  const silent = [/^\/(?:login|logout|admin\/verify-otp|admin\/resend-otp)/, /^\/register\//, /^\/ocr\//, /^\/password\//, /^\/profile\//, /^\/services\/assistant/, /^\/admin\/alerts\//, /otp/,
    // Reading and reviewing a file saves nothing. Only the final import adds residents.
    /^\/admin\/masterlist-import(?:$|\/history$|\/:id$|\/:id\/review(?:\/|$))/];
  const routes = [...readFileSync(new URL("../src/routes.ts", import.meta.url), "utf8").matchAll(/app\.(?:post|put|patch|delete)\(\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(routes.length > 40);
  const missing = routes.filter((route) => topicFor(route.replace(":id", "7")) === null && !silent.some((pattern) => pattern.test(route)));
  assert.deepEqual(missing, []);
  assert.equal(topicFor("/appointment/announcement/create"), "announcements"); assert.equal(topicFor("/admin/document-type/fee"), "documents");
  assert.equal(topicFor("/register/email-otp/verify"), null); assert.equal(topicFor("/face/review/approve"), "residents");
  assert.equal(topicFor("/admin/masterlist-import/abc/import"), "residents"); assert.equal(topicFor("/admin/masterlist-import/abc/review/rows"), null);
});

test.after(() => closeDatabase());
