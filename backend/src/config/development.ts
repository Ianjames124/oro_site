import { isIP } from "node:net";

/** Applies only to the existing local HTTP adapter; deployed Functions own their listener. */
export function developmentBinding(values: NodeJS.ProcessEnv): { host: string; port: number } {
  if (values.NODE_ENV && values.NODE_ENV !== "development" && values.NODE_ENV !== "test") {
    throw new Error("The local server requires NODE_ENV=development (or test).");
  }
  if (values.PORT && values.PORT !== "3000") {
    throw new Error("OroConnect development uses PORT=3000; remove the conflicting PORT override.");
  }
  const host = values.DEV_API_HOST?.trim() || "127.0.0.1";
  if (["localhost", "127.0.0.1", "::1"].includes(host)) return { host, port: 3000 };
  const parts = host.split(".").map(Number);
  const privateIpv4 = isIP(host) === 4 && (parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168));
  if (!privateIpv4 || values.DEV_API_ALLOW_LAN !== "true") {
    throw new Error("DEV_API_HOST must be loopback, or an explicit private LAN IP with DEV_API_ALLOW_LAN=true on an approved restricted network. Wildcard/public binds are refused.");
  }
  return { host, port: 3000 };
}
