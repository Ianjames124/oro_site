import { isIP } from "node:net";

/** Used when a proxy did not identify the visitor. Shared on purpose: an unknown caller never gets a private budget. */
export const UNIDENTIFIED_CALLER = "unidentified-proxy-client";

/**
 * One rate-limit identity per visitor. An IPv6 customer controls at least a whole /64, so addresses are
 * reduced to that network; otherwise a caller could take a fresh budget for every request.
 */
export function addressKey(address: string): string | null {
  const value = address.trim().toLowerCase();
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6 || value.includes("%")) return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return mapped[1];
  const [head, tail] = value.split("::");
  const left = head ? head.split(":") : [];
  // An embedded IPv4 tail fills two groups; it only matters for counting the groups "::" stands for.
  const right = tail ? tail.split(":").flatMap((part) => (part.includes(".") ? ["0", "0"] : [part])) : [];
  const groups = value.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/**
 * The caller's address for rate limiting.
 *
 * Without a proxy the TCP peer is the caller and every header is ignored.
 *
 * On Render every visitor arrives through Cloudflare and Render's load balancer, so the TCP peer is the same
 * for everyone. Render documents CF-Connecting-IP as the trusted header: Cloudflare sets it, and refuses (403)
 * a public request that supplies its own. X-Forwarded-For, X-Real-IP and True-Client-IP are never read here:
 * Cloudflare only appends to X-Forwarded-For, so its first entry is whatever the caller typed.
 * https://render.com/articles/host-pocketbase-on-render
 *
 * Exception: another service in the same Render workspace can call over the private network and set any value.
 */
export function callerAddress(input: {
  behindRender: boolean;
  peer: string | undefined;
  cfConnectingIp: string | string[] | undefined;
}): string {
  if (!input.behindRender) return (input.peer && addressKey(input.peer)) || input.peer || UNIDENTIFIED_CALLER;
  if (typeof input.cfConnectingIp !== "string") return UNIDENTIFIED_CALLER;
  // A duplicated header is joined with a comma by Node, fails the address check, and is not trusted.
  return addressKey(input.cfConnectingIp) ?? UNIDENTIFIED_CALLER;
}
