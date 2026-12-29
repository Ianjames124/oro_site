/**
 * SMS settings.
 *
 * Kept out of env.ts so it can be unit-tested, like mailProvider.ts. With nothing set, SMS is off: nothing is queued
 * and nothing is sent. SMS_MODE=live needs a complete configuration, or the server refuses to start. There is no
 * simulated mode.
 */
export type SmsConfig = {
  enabled: boolean;
  apiKey: string;
  senderName: string;
  /** Without a slash at the end. */
  apiUrl: string;
  sameDayReminder: boolean;
  workerIntervalMs: number;
  timeoutMs: number;
  /** When set, only these numbers can receive a message. For testing; refused in production. */
  onlyTo: ReadonlySet<string> | null;
};

type Values = Record<string, string | undefined>;

export const DEFAULT_SMS_API_URL = "https://api.semaphore.co/api/v4";

function wholeNumber(values: Values, name: string, fallback: number, min: number, max: number): number {
  const raw = values[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return parsed;
}

function yesNo(values: Values, name: string, fallback: boolean): boolean {
  const raw = values[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw !== "true" && raw !== "false") throw new Error(`${name} must be true or false`);
  return raw === "true";
}

/** The key travels with every request, so it may only go to Semaphore (or, in an automated test, to this computer). */
function apiUrl(raw: string, isTest: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("SMS_API_URL is not a valid address");
  }
  const semaphore = url.protocol === "https:" && (url.hostname === "semaphore.co" || url.hostname.endsWith(".semaphore.co"));
  if (!semaphore && !(isTest && url.hostname === "127.0.0.1")) throw new Error("SMS_API_URL must be an https address of semaphore.co");
  return raw.replace(/\/+$/, "");
}

export function resolveSmsConfig(values: Values): SmsConfig {
  const mode = values.SMS_MODE?.trim().toLowerCase() || "off";
  if (mode !== "live" && mode !== "off") throw new Error('SMS_MODE must be "live" or "off"');

  const config: SmsConfig = {
    enabled: mode === "live",
    apiKey: values.SMS_API_KEY?.trim() ?? "",
    senderName: values.SMS_SENDER_NAME?.trim() ?? "",
    apiUrl: DEFAULT_SMS_API_URL,
    sameDayReminder: yesNo(values, "SMS_SAME_DAY_REMINDER", true),
    workerIntervalMs: wholeNumber(values, "SMS_WORKER_INTERVAL_MS", 15_000, 5_000, 3_600_000),
    timeoutMs: wholeNumber(values, "SMS_TIMEOUT_MS", 15_000, 1_000, 60_000),
    onlyTo: null,
  };
  if (!config.enabled) return config;

  const provider = values.SMS_PROVIDER?.trim().toLowerCase();
  if (provider !== "semaphore") throw new Error("SMS_MODE=live requires SMS_PROVIDER=semaphore");
  // Catches a placeholder that was never replaced. The value itself is not repeated in the message.
  if (!/^[A-Za-z0-9]{16,128}$/.test(config.apiKey)) throw new Error("SMS_MODE=live requires a real Semaphore key in SMS_API_KEY");
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,10}$/.test(config.senderName)) {
    throw new Error("SMS_MODE=live requires SMS_SENDER_NAME, a sender name of at most 11 characters approved by Semaphore");
  }
  config.apiUrl = apiUrl(values.SMS_API_URL?.trim() || DEFAULT_SMS_API_URL, values.NODE_ENV === "test");

  const only = values.SMS_ONLY_TO?.split(",").map((one) => one.trim()).filter(Boolean) ?? [];
  if (only.length > 0) {
    if (values.NODE_ENV === "production") throw new Error("SMS_ONLY_TO is for testing and must be empty in production");
    if (!only.every((one) => /^09\d{9}$/.test(one))) throw new Error("SMS_ONLY_TO must list mobile numbers like 09171234567, separated by commas");
    config.onlyTo = new Set(only);
  }
  return config;
}
