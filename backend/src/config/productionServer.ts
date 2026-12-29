/** Pure settings for scripts/serve-production.ts, so they can be tested without starting a server. */
export type ProductionServerSettings = { host: "0.0.0.0"; port: number; behindRender: boolean; workerSeconds: number };

export function productionServerSettings(values: NodeJS.ProcessEnv): ProductionServerSettings {
  if (values.NODE_ENV !== "production") {
    throw new Error("scripts/serve-production.ts requires NODE_ENV=production. Use `npm run dev` for development.");
  }
  // Render's default port is 10000 and it expects the server on 0.0.0.0.
  const port = Number(values.PORT?.trim() || 10_000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be a valid port number");

  // Off unless set. Below a minute adds database load without delivering anything noticeably sooner.
  const rawWorker = values.NOTIFICATION_WORKER_SECONDS?.trim() || "0";
  const workerSeconds = Number(rawWorker);
  if (!Number.isInteger(workerSeconds) || (workerSeconds !== 0 && (workerSeconds < 60 || workerSeconds > 86_400))) {
    throw new Error("NOTIFICATION_WORKER_SECONDS must be 0 (off) or a whole number from 60 to 86400");
  }
  // Render sets RENDER=true on every service; nothing a visitor sends can change it.
  return { host: "0.0.0.0", port, behindRender: values.RENDER === "true", workerSeconds };
}
