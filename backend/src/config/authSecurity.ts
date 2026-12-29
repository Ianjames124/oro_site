/** Pure validation keeps production configuration tests independent of secrets. */
export function validateAuthSecurity(input: { production: boolean; secret?: string; databaseUrl?: string; secure: boolean; sameSite: string; origins: string[]; ttl: number; residentTtl: number; otpMax: number }) {
  if (!["None", "Lax", "Strict"].includes(input.sameSite)) throw new Error("Invalid COOKIE_SAME_SITE");
  if (input.sameSite === "None" && !input.secure) throw new Error("SameSite=None requires COOKIE_SECURE=true");
  if (!Number.isSafeInteger(input.ttl) || input.ttl < 60 || input.ttl > 86400) throw new Error("SESSION_TTL_SECONDS must be 60..86400");
  if (!Number.isSafeInteger(input.residentTtl) || input.residentTtl < 60 || input.residentTtl > 30 * 86400) throw new Error("RESIDENT_SESSION_TTL_SECONDS must be 60..2592000");
  if (input.production) {
    const secret = input.secret ?? "";
    if (secret.length < 32 || new Set(secret).size < 12 || /dev-only|change.?me|placeholder|example|your.secret/i.test(secret) || (input.databaseUrl && secret.includes(input.databaseUrl))) throw new Error("A strong explicit APP_SECRET is required in production");
    if (!input.secure) throw new Error("Production cookies must be secure");
    if (!input.origins.length) throw new Error("Explicit production ALLOWED_ORIGINS required");
    if (input.otpMax <= 0) throw new Error("Production OTP throttling cannot be disabled");
  }
  for (const origin of input.origins) {
    let parsed: URL;
    try { parsed = new URL(origin); } catch { throw new Error("Invalid ALLOWED_ORIGINS"); }
    if (parsed.origin !== origin || parsed.username || parsed.password || !["http:","https:"].includes(parsed.protocol) || (input.production && (parsed.protocol !== "https:" || /^(localhost|127\.|\[::1\])/.test(parsed.hostname)))) throw new Error("ALLOWED_ORIGINS must contain exact permitted origins");
  }
}
