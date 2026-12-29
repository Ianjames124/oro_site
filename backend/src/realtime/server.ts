/**
 * The WebSocket endpoint, GET /realtime, attached to the plain Node server.
 *
 * It only ever sends { topic }. Whoever connects is identified by the same signed session cookie as every other
 * request, and is checked again before a signal is delivered once the last check is a few minutes old.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import pg from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import { env } from "../config/env.ts";
import { hardenTls } from "../database/pool.ts";
import { resolveSession } from "../middleware/auth.ts";
import { CHANNEL, parseEvent, type RealtimeEvent } from "./events.ts";

/** Sent before closing a socket whose session is not valid. Clients stop retrying on it. */
export const SIGNED_OUT = 4401;
const HEARTBEAT_MS = 30_000;
const RECHECK_MS = 5 * 60_000;
const LISTENER_LINGER_MS = 60_000;
const MAX_SOCKETS = 1_000;
const MAX_PER_USER = 10;

type Identity = { id: number; role: "admin" | "resident" };
type Peer = Identity & { socket: WebSocket; token: string; checkedAt: number; alive: boolean };
export type SessionCheck = (token: string | undefined) => Promise<Identity | null>;
/** Starts listening; calls `onEvent` for each signal and `onGap` when some may have been missed. Returns a stop function. */
export type Listen = (onEvent: (event: RealtimeEvent) => void, onGap: () => void) => () => void;

const checkSession: SessionCheck = async (token) => {
  const { session } = await resolveSession(token);
  return session ? { id: session.user.id, role: session.user.role } : null;
};

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim());
  }
  return undefined;
}

/**
 * Cookies are sent by the browser from any page, so another site must not be able to open a socket. Browsers always
 * send Origin. The Android app sends this server's own address, and an app may send none.
 */
export function originAllowed(origin: string | undefined, host: string | undefined, allowed: readonly string[]): boolean {
  if (!origin) return true;
  if (allowed.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** LISTEN needs a direct connection: a transaction pooler hands each query to a different server session. */
function listenOnDatabase(onEvent: (event: RealtimeEvent) => void, onGap: () => void): () => void {
  const address = new URL(env.directDatabaseUrl || env.databaseUrl);
  address.hostname = address.hostname.replace("-pooler.", ".");
  let stopped = false;
  let client: pg.Client | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let connectedBefore = false;

  const connect = async () => {
    const current = new pg.Client({ connectionString: hardenTls(address.toString()), keepAlive: true, connectionTimeoutMillis: 10_000 });
    client = current;
    let ended = false;
    const lost = () => {
      if (ended) return;
      ended = true;
      current.end().catch(() => undefined);
      if (stopped || client !== current) return;
      failures += 1;
      retry = setTimeout(() => void connect(), Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6)));
    };
    current.on("error", lost);
    current.on("end", lost);
    current.on("notification", (message) => {
      const event = parseEvent(message.payload);
      if (event) onEvent(event);
    });
    try {
      await current.connect();
      await current.query(`LISTEN ${CHANNEL}`);
      if (stopped) { ended = true; await current.end(); return; }
      failures = 0;
      if (connectedBefore) onGap();
      connectedBefore = true;
    } catch (err) {
      if (failures === 0) console.error("[realtime] cannot listen for changes yet", err instanceof Error ? err.message : err);
      lost();
    }
  };
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    client?.end().catch(() => undefined);
  };
}

export function attachRealtime(server: Server, options: { check?: SessionCheck; listen?: Listen; allowedOrigins?: readonly string[] } = {}) {
  const check = options.check ?? checkSession;
  const listen = options.listen ?? listenOnDatabase;
  const allowedOrigins = options.allowedOrigins ?? env.allowedOrigins;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1_024 });
  const peers = new Set<Peer>();
  let stopListening: (() => void) | null = null;
  let linger: ReturnType<typeof setTimeout> | undefined;

  const send = (peer: Peer, topic: string) => {
    if (peer.socket.readyState === peer.socket.OPEN) peer.socket.send(JSON.stringify({ topic }));
  };
  const deliver = async (peer: Peer, topic: string) => {
    if (Date.now() - peer.checkedAt > RECHECK_MS) {
      const identity = await check(peer.token).catch(() => undefined);
      // A database that does not answer proves nothing about the session, and the signal holds no data.
      if (identity === null || (identity && (identity.id !== peer.id || identity.role !== peer.role))) {
        peer.socket.close(SIGNED_OUT, "signed out");
        return;
      }
      if (identity) peer.checkedAt = Date.now();
    }
    send(peer, topic);
  };
  const onEvent = (event: RealtimeEvent) => {
    for (const peer of peers) {
      if (event.to === "everyone" || (event.to === "admins" && peer.role === "admin") || (event.to === "user" && peer.id === event.user)) void deliver(peer, event.topic);
    }
  };
  const onGap = () => { for (const peer of peers) send(peer, "all"); };

  const heartbeat = setInterval(() => {
    for (const peer of peers) {
      if (!peer.alive) { peer.socket.terminate(); continue; }
      peer.alive = false;
      peer.socket.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const refuse = (socket: Duplex, status: string) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const accept = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url ?? "").split("?")[0] !== "/realtime") return refuse(socket, "404 Not Found");
    if (!originAllowed(req.headers.origin, req.headers.host, allowedOrigins)) return refuse(socket, "403 Forbidden");
    if (peers.size >= MAX_SOCKETS) return refuse(socket, "503 Service Unavailable");
    const token = cookie(req, env.sessionCookieName);
    let identity: Identity | null;
    try {
      identity = await check(token);
    } catch {
      return refuse(socket, "503 Service Unavailable");
    }
    if (socket.destroyed) return;
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => ws.terminate());
      // A browser cannot read the status of a refused upgrade, so "signed out" is said with a close code.
      if (!identity || !token) { ws.close(SIGNED_OUT, "signed out"); return; }
      const own = [...peers].filter((peer) => peer.id === identity.id);
      if (own.length >= MAX_PER_USER) own[0].socket.close(4408, "too many connections");
      const peer: Peer = { ...identity, socket: ws, token, checkedAt: Date.now(), alive: true };
      peers.add(peer);
      clearTimeout(linger);
      stopListening ??= listen(onEvent, onGap);
      ws.on("pong", () => { peer.alive = true; });
      ws.on("close", () => {
        peers.delete(peer);
        if (peers.size > 0 || !stopListening) return;
        clearTimeout(linger);
        // Nobody is watching: let go of the database connection so it can sleep.
        linger = setTimeout(() => { stopListening?.(); stopListening = null; }, LISTENER_LINGER_MS);
        linger.unref();
      });
    });
  };
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    void accept(req, socket, head).catch(() => socket.destroy());
  });

  return {
    connected: () => peers.size,
    /** For shutdown: an open socket would otherwise keep the server from closing. */
    close: () => {
      clearInterval(heartbeat);
      clearTimeout(linger);
      stopListening?.();
      stopListening = null;
      for (const peer of peers) peer.socket.close(1001, "server restarting");
      setTimeout(() => { for (const peer of peers) peer.socket.terminate(); }, 2_000).unref();
      sockets.close();
    },
  };
}
