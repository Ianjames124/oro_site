/**
 * Typed, validated environment configuration. Every secret the backend uses is
 * read here and nowhere else, so nothing reaches a client bundle.
 *
 * Fails fast at import time on a missing required variable rather than at the
 * first request that happens to need it.
 */

import { resolveMailProvider, resolveMailTimeoutMs } from "./mailProvider.ts";
import { resolveOtpMaxRequests, resolveOtpWindowSeconds } from "./otpLimits.ts";
import { validateAuthSecurity } from "./authSecurity.ts";
import { resolveStorageBucket } from "./storageBucket.ts";
import { resolveSmsConfig } from "./smsProvider.ts";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be an integer`);
  return parsed;
}

function list(name: string, fallback: string[]): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

const nodeEnv = optional("NODE_ENV", "development");
const isProduction = nodeEnv === "production";
const configuredOtpMax = resolveOtpMaxRequests(optional("OTP_MAX_REQUESTS"), 5);
validateAuthSecurity({ production: isProduction, secret: optional("APP_SECRET"), databaseUrl: optional("DATABASE_URL"),
  secure: optional("COOKIE_SECURE", isProduction ? "true" : "false") === "true",
  sameSite: optional("COOKIE_SAME_SITE", isProduction ? "None" : "Lax"),
  origins: list("ALLOWED_ORIGINS", isProduction ? [] : ["http://localhost:5173"]),
  ttl: integer("SESSION_TTL_SECONDS", 28800),
  residentTtl: integer("RESIDENT_SESSION_TTL_SECONDS", 60 * 60 * 24 * 30), otpMax: configuredOtpMax });

/**
 * Secret used to sign session and CSRF tokens. In production it must be set
 * explicitly: a process-random fallback would silently invalidate every session
 * on each cold start of a serverless isolate.
 */
function appSecret(): string {
  const configured = optional("APP_SECRET");
  if (configured) {
    if (configured.length < 32) throw new Error("APP_SECRET must be at least 32 characters");
    return configured;
  }
  if (isProduction) throw new Error("APP_SECRET is required in production");
  // Development only: derived from the database URL so it is stable across
  // restarts on one machine without needing extra setup.
  return `dev-only-secret:${optional("DATABASE_URL", "local")}`;
}

const atLeastOne = (name: string, fallback: number) => Math.max(1, integer(name, fallback));

export const env = {
  nodeEnv,
  isProduction,
  isDevelopment: !isProduction,
  port: integer("PORT", 3000),

  /** Pooled connection, for request traffic. */
  databaseUrl: required("DATABASE_URL"),
  /** Direct connection, for migrations and long operations. */
  directDatabaseUrl: optional("DATABASE_URL_UNPOOLED") || optional("DIRECT_DATABASE_URL"),
  poolMax: integer("DATABASE_POOL_MAX", 5),
  statementTimeoutMs: integer("DATABASE_STATEMENT_TIMEOUT_MS", 15_000),

  appSecret: appSecret(),
  sessionCookieName: optional("SESSION_COOKIE_NAME", "oroconnect_session"),
  csrfCookieName: optional("CSRF_COOKIE_NAME", "oroconnect_csrf"),
  /** Administrators and staff, and residents who are not verified yet. */
  sessionTtlSeconds: integer("SESSION_TTL_SECONDS", 60 * 60 * 8),
  /** Verified residents only. Counted from sign-in; it is never extended by use. */
  residentSessionTtlSeconds: integer("RESIDENT_SESSION_TTL_SECONDS", 60 * 60 * 24 * 30),
  /** Cross-site cookies are required when the mobile app and API differ in origin. */
  cookieSameSite: optional("COOKIE_SAME_SITE", isProduction ? "None" : "Lax") as "None" | "Lax" | "Strict",
  cookieSecure: optional("COOKIE_SECURE", isProduction ? "true" : "false") === "true",

  allowedOrigins: list("ALLOWED_ORIGINS", ["http://localhost:5173"]),

  /**
   * Private bucket for resident uploads (government IDs, selfies, evidence). Production must
   * name it explicitly; the public-read `oroconnect` bucket is refused everywhere.
   */
  storageBucket: resolveStorageBucket(process.env.S3_BUCKET, isProduction),
  maxUploadBytes: integer("MAX_UPLOAD_BYTES", 4_000_000),

  smtp: {
    host: optional("SMTP_HOST"),
    port: integer("SMTP_PORT", 587),
    user: optional("SMTP_USER"),
    password: optional("SMTP_PASSWORD"),
    from: optional("MAIL_FROM", "OroConnect <no-reply@oroconnect.local>"),
    /** With no SMTP host configured, mail is logged instead of sent. */
    get enabled(): boolean {
      return Boolean(optional("SMTP_HOST"));
    },
  },

  mail: {
    /**
     * Chosen transport. Resolved at import so a misconfiguration (brevo with
     * no key, an unknown provider name) stops the process here rather than at
     * the first resident who cannot receive a code.
     */
    provider: resolveMailProvider(
      optional("MAIL_PROVIDER"),
      Boolean(optional("BREVO_API_KEY")),
      Boolean(optional("SMTP_HOST")),
    ),
    /** Brevo transactional API key. Server-side only; never sent to a client. */
    brevoApiKey: optional("BREVO_API_KEY"),
    /** Brevo rejects any sender address or domain it has not verified. */
    from: optional("MAIL_FROM", "OroConnect <no-reply@oroconnect.local>"),
    replyTo: optional("MAIL_REPLY_TO"),
    timeoutMs: resolveMailTimeoutMs(optional("MAIL_TIMEOUT_MS"), 10_000),
  },

  /** Text messages through Semaphore. Off unless SMS_MODE=live; then an incomplete setup stops the server here. */
  sms: resolveSmsConfig(process.env),

  otp: {
    /**
     * Codes per account per window. Production rejects 0. An existing local
     * development value of 0 resolves to the safe default of 5 without editing
     * the developer's environment file.
     */
    maxRequests: Math.max(1, configuredOtpMax || 5),
    requestWindowSeconds: resolveOtpWindowSeconds(optional("OTP_REQUEST_WINDOW_SECONDS"), 60 * 60),
  },

  /** Barangay-issued one-time verification codes (docs/OPTION_B_PLAN.md). */
  verificationCode: {
    /** Owner decision: a code is valid for 14 days. */
    validityDays: 14,
    /** Wrong codes per mailbox, per window. Also the wrong details accepted with one code over its whole life. */
    maxAttempts: Math.max(1, integer("VERIFICATION_CODE_MAX_ATTEMPTS", 5)),
    /** Wrong codes per internet connection, per window. Higher, because residents share the barangay Wi-Fi. */
    maxPerConnection: Math.max(1, integer("VERIFICATION_CODE_MAX_PER_CONNECTION", 15)),
    windowSeconds: 15 * 60,
  },

  /**
   * Reading a resident list in the administrator website. The defaults fit a server with 512 MB of memory. A file is
   * read in a separate thread, which is stopped at `memoryMb` or `maxSeconds`; a small server is also a slow one.
   */
  masterlistImport: {
    maxFileBytes: atLeastOne("IMPORT_MAX_FILE_MB", 5) * 1_000_000,
    maxRows: atLeastOne("IMPORT_MAX_ROWS", 20_000),
    maxColumns: atLeastOne("IMPORT_MAX_COLUMNS", 100),
    maxCells: atLeastOne("IMPORT_MAX_CELLS", 500_000),
    maxSheets: atLeastOne("IMPORT_MAX_SHEETS", 30),
    maxTables: atLeastOne("IMPORT_MAX_TABLES", 100),
    maxPages: atLeastOne("IMPORT_MAX_PDF_PAGES", 200),
    maxUnpackedBytes: atLeastOne("IMPORT_MAX_UNPACKED_MB", 80) * 1_000_000,
    memoryMb: atLeastOne("IMPORT_MEMORY_MB", 192),
    maxSeconds: atLeastOne("IMPORT_MAX_SECONDS", 60),
    idleMinutes: atLeastOne("IMPORT_IDLE_MINUTES", 30),
    maxHours: atLeastOne("IMPORT_MAX_HOURS", 4),
    maxSessions: atLeastOne("IMPORT_MAX_SESSIONS", 3),
  },

  /** Resident-facing scheduling timezone. Never change without owner approval. */
  timezone: "Asia/Manila",
} as const;

export type Env = typeof env;
