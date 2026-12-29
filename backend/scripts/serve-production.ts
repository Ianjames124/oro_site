// Production HTTP server for an ordinary Node host (Render Web Service).
//
// Development keeps scripts/serve.ts, which still refuses NODE_ENV=production. This file refuses everything else.
// Configuration problems (weak APP_SECRET, non-HTTPS origin, public bucket, ...) stop the process in config/env.ts.
//
// Usage: NODE_ENV=production npm run start:production
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Transform } from "node:stream";
import { productionServerSettings } from "../src/config/productionServer.ts";
import { callerAddress } from "../src/config/clientAddress.ts";
import { toRequest, whenLeft, writeFailure, writeResponse } from "../src/http/nodeAdapter.ts";

const settings = productionServerSettings(process.env);
// Imported after the check so a wrong environment never opens a database pool.
const { default: app } = await import("../src/index.ts");
const { closeDatabase, pool } = await import("../src/database/pool.ts");
const { env } = await import("../src/config/env.ts");
const { attachRealtime } = await import("../src/realtime/server.ts");
const { startSmsWorker } = await import("../src/services/smsWorker.ts");

/** Largest legitimate request: a registration with two photos (the mobile app itself stops at 8 MiB). */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // For the host's health probe. It does not touch the database: a probe every few seconds would keep the
  // Neon compute awake all month. GET /health remains the check that includes the database.
  if (req.url === "/livez" && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : '{"ok":true}');
    return;
  }

  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
    res.setHeader("Connection", "close");
    writeFailure(res, 413, "The upload is too large.");
    req.resume();
    return;
  }

  // Counts what actually arrives, so a request without a Content-Length cannot exhaust memory.
  let received = 0;
  let tooLarge = false;
  const limited = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        tooLarge = true;
        done(new Error("request body too large"));
      } else done(null, chunk);
    },
  });
  limited.on("error", () => { req.unpipe(limited); req.resume(); });
  req.on("aborted", () => limited.destroy(new Error("client disconnected")));
  req.pipe(limited);

  const trustedPeer = callerAddress({
    behindRender: settings.behindRender,
    peer: req.socket.remoteAddress,
    cfConnectingIp: req.headers["cf-connecting-ip"],
  });
  const response = await app.fetch(toRequest(req, `localhost:${settings.port}`, limited, whenLeft(res)), { trustedPeer });
  if (tooLarge) {
    res.setHeader("Connection", "close");
    writeFailure(res, 413, "The upload is too large.");
    return;
  }
  await writeResponse(response, res);
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error("[server] adapter failure", err instanceof Error ? err.message : err);
    writeFailure(res, 500, "The request could not be completed.");
  });
});
// Longer than a load balancer keeps an idle connection, so a reused one is not closed under it.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

const realtime = attachRealtime(server);

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`[server] could not start (${error.code ?? "unknown error"})`);
  void closeDatabase().finally(() => process.exit(1));
});

// -- Notification delivery ----------------------------------------------------------
// Off unless NOTIFICATION_WORKER_SECONDS is set. Safe beside another instance (a deploy briefly runs two):
// each message is claimed with FOR UPDATE SKIP LOCKED.
const MAX_MESSAGES_PER_RUN = 50;
let stopping = false;
let currentRun: Promise<void> | null = null;
let worker: ReturnType<typeof setInterval> | undefined;

if (settings.workerSeconds > 0) {
  const { processScheduledNotifications, setDispatcherActive } = await import("../src/services/notificationService.ts");
  setDispatcherActive(true);

  const deliver = async (): Promise<void> => {
    try {
      const { rows } = await pool.query<{ id: number | null }>("SELECT min(id) AS id FROM users WHERE role = 'admin'");
      const actor = rows[0]?.id;
      if (!actor) return;
      const total = { processed: 0, accepted: 0, failed: 0, unknown: 0 };
      // One at a time, so a shutdown finishes the message in hand and claims no other.
      while (!stopping && total.processed < MAX_MESSAGES_PER_RUN) {
        const one = await processScheduledNotifications(actor, 1);
        if (one.processed === 0) break;
        total.processed += one.processed;
        total.accepted += one.accepted;
        total.failed += one.failed;
        total.unknown += one.unknown;
      }
      if (total.processed > 0) {
        console.log(`[notifications] processed=${total.processed} accepted=${total.accepted} rejected=${total.failed} unknown=${total.unknown}`);
      }
    } catch (err) {
      console.error("[notifications] delivery run failed", err instanceof Error ? err.message : err);
    }
  };
  const tick = () => {
    if (stopping || currentRun) return;
    currentRun = deliver().finally(() => { currentRun = null; });
  };
  worker = setInterval(tick, settings.workerSeconds * 1000);
  // A sleeping free instance has missed runs; catch up as soon as it wakes.
  tick();
}

// -- Text messages --------------------------------------------------------------------
// Off unless SMS_MODE=live. Started once the port is ours.
let smsWorker: ReturnType<typeof startSmsWorker> | undefined;

server.listen(settings.port, settings.host, () => {
  console.log(`OroConnect API (production) listening on port ${settings.port}`);
  console.log(`caller address: ${settings.behindRender ? "Render (CF-Connecting-IP)" : "direct connection"}`);
  console.log(`notification delivery: ${settings.workerSeconds ? `every ${settings.workerSeconds}s` : "off"}`);
  if (env.mail.provider === "none") console.warn("WARNING: no mail provider is configured; sign-in codes cannot be delivered.");
  if (!stopping) smsWorker = startSmsWorker();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    if (worker) clearInterval(worker);
    // Render sends SIGKILL 30 seconds after SIGTERM.
    setTimeout(() => process.exit(1), 25_000).unref();
    realtime.close();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    void Promise.all([closed, currentRun, smsWorker?.stop()]).then(() => closeDatabase()).then(() => process.exit(0), () => process.exit(1));
  });
}
