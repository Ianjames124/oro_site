// Runs the API on a local port for development.
//
// In production the app is served by scripts/serve-production.ts (or the Neon Functions
// runtime, which hands the exported Hono app a Fetch-API Request directly). This script
// serves it on a plain Node HTTP server, so the web dashboard and the Expo app can
// both target port 3000. Database access still requires Neon connectivity. It adds no
// dependency and is not used in production.
//
// Usage: npm run dev (from backend/).
import { createServer } from "node:http";
import app from "../src/index.ts";
import { closeDatabase } from "../src/database/pool.ts";
import { env } from "../src/config/env.ts";
import { developmentBinding } from "../src/config/development.ts";
import { toRequest, whenLeft, writeResponse } from "../src/http/nodeAdapter.ts";
import { attachRealtime } from "../src/realtime/server.ts";
import { startSmsWorker, type SmsWorker } from "../src/services/smsWorker.ts";

const binding = developmentBinding(process.env);

if (env.isProduction) {
  throw new Error(
    "scripts/serve.ts is a development server. In production use scripts/serve-production.ts.",
  );
}

const server = createServer((req, res) => {
  void (async () => {
    try {
      await writeResponse(await app.fetch(toRequest(req, `localhost:${env.port}`, req, whenLeft(res)), { trustedPeer: req.socket.remoteAddress }), res);
    } catch (err) {
      // The app's own error handler covers anything thrown inside a route; this
      // only catches a failure in the adapter itself.
      console.error("[serve] adapter failure", err);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "The request could not be completed.", data: {} }));
    }
  })();
});

const realtime = attachRealtime(server);

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE"
    ? "Port 3000 is already occupied. Use the existing OroConnect backend, or stop only the process you own before retrying. No alternate port was selected."
    : `Development listener could not start (${error.code ?? "unknown error"}).`);
  void closeDatabase().finally(() => process.exit(1));
});

// Text messages, only with SMS_MODE=live. Started once the port is ours, so a second copy that cannot start sends nothing.
let smsWorker: SmsWorker | undefined;

server.listen(binding.port, binding.host, () => {
  const host = binding.host.includes(":") ? `[${binding.host}]` : binding.host;
  console.log(`OroConnect API (development) on http://${host}:${binding.port}`);
  console.log(`allowed browser origins: ${env.allowedOrigins.join(", ")}`);
  smsWorker = startSmsWorker();
});

// Optional delivery loop for queued and scheduled emails. Off unless NOTIFICATION_WORKER_SECONDS is set,
// so starting the dev server never sends mail by surprise. The same work is done by `npm run notifications:process`.
const workerSeconds = Number(process.env.NOTIFICATION_WORKER_SECONDS ?? 0);
let worker: ReturnType<typeof setInterval> | undefined;
if (Number.isFinite(workerSeconds) && workerSeconds >= 10) {
  const { processScheduledNotifications, setDispatcherActive } = await import("../src/services/notificationService.ts");
  const { pool } = await import("../src/database/pool.ts");
  setDispatcherActive(true);
  let running = false;
  worker = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        const { rows } = await pool.query<{ id: number | null }>("SELECT min(id) AS id FROM users WHERE role = 'admin'");
        if (rows[0]?.id) {
          const summary = await processScheduledNotifications(rows[0].id, 50);
          if (summary.processed > 0) console.log(`[notifications] processed=${summary.processed} accepted=${summary.accepted} rejected=${summary.failed} unknown=${summary.unknown}`);
        }
      } catch (err) {
        console.error("[notifications] delivery loop failed", err instanceof Error ? err.message : err);
      } finally {
        running = false;
      }
    })();
  }, workerSeconds * 1000);
  console.log(`notification delivery loop running every ${workerSeconds}s`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (worker) clearInterval(worker);
    realtime.close();
    const smsStopped = smsWorker?.stop();
    server.close(() => {
      void Promise.resolve(smsStopped).then(() => closeDatabase()).then(() => process.exit(0));
    });
  });
}
