/**
 * Request validation with Zod. Server-side validation is authoritative: the
 * clients validate for a better experience only, never for correctness.
 */
import type { Context } from "hono";
import { z, type ZodType } from "zod";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "../config/constants.ts";
import { badRequest, validationFailed } from "../errors/AppError.ts";

/** Flattens Zod issues into `{ field: [messages] }`. */
function fieldErrors(error: z.ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length ? issue.path.join(".") : "_";
    (out[key] ??= []).push(issue.message);
  }
  return out;
}

/** Parses and validates a JSON body, or throws 422 with field detail. */
export async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest("A JSON request body is required.");
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw validationFailed("Please correct the highlighted fields.", fieldErrors(result.error));
  }
  return result.data;
}

/** Parses query parameters. */
export function parseQuery<T>(c: Context, schema: ZodType<T>): T {
  const result = schema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
  if (!result.success) {
    throw validationFailed("Invalid query parameters.", fieldErrors(result.error));
  }
  return result.data;
}

/** A positive integer path parameter, e.g. an id. */
export function parseIdParam(c: Context, name = "id"): number {
  const raw = c.req.param(name);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw validationFailed(`A valid ${name} is required.`);
  }
  return value;
}

// -- Reusable field schemas ---------------------------------------------------

export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(150)
  .email("Enter a valid email address.")
  .transform((v) => v.toLowerCase());

/**
 * Password policy for new credentials. Length is the dominant factor, so the
 * floor is 10 characters rather than a short password with composition rules.
 */
export const newPasswordSchema = z
  .string()
  .min(10, "Use at least 10 characters.")
  .refine(value => Array.from(value).length >= 10, "Use at least 10 characters.")
  .max(72, "Use at most 72 bytes.")
  .refine(value => Buffer.byteLength(value, "utf8") <= 72, "Use at most 72 UTF-8 bytes.");

/**
 * A Philippine mobile number in the one form this system stores: 09171234567.
 *
 * Residents type it with spaces, dashes, +63 or 0063. Storing one form means a
 * number can be compared, and texted later, without guessing. Null when it is
 * not a mobile number: a landline cannot receive a text message.
 */
export function philippineMobile(value: string): string | null {
  if (!/^[0-9+()\-.\s]+$/.test(value)) return null;
  const digits = value.replace(/\D+/g, "").replace(/^(?:00)?63(?=9\d{9}$)/, "0");
  return /^09\d{9}$/.test(digits) ? digits : null;
}

const PHONE_HELP = "Enter a mobile number like 09171234567.";
export const phoneSchema = z
  .string()
  .trim()
  .max(30, PHONE_HELP)
  .refine((value) => philippineMobile(value) !== null, PHONE_HELP)
  .transform((value) => philippineMobile(value) as string);

export const otpSchema = z.string().trim().regex(/^[0-9]{6}$/, "Enter the 6-digit code.");

/** ISO calendar date, as the clients send it. */
export const isoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the YYYY-MM-DD date format.")
  .refine((v) => {
    const [y, m, d] = v.split("-").map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    // Rejects 2026-02-31 and friends, which Date would otherwise roll forward.
    return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
  }, "That date does not exist.");

/**
 * Idempotency key for operations that must not run twice. The format matches
 * the legacy appointment workflow's retry identifier.
 */
export const requestKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,128}$/, "Invalid request retry identifier.");

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

/** Turns page/page_size into LIMIT/OFFSET. */
export function toLimitOffset(input: { page: number; page_size: number }): {
  limit: number;
  offset: number;
  page: number;
  pageSize: number;
} {
  return {
    limit: input.page_size,
    offset: (input.page - 1) * input.page_size,
    page: input.page,
    pageSize: input.page_size,
  };
}

/** Free-text search term, trimmed and length-capped. */
export const searchSchema = z.string().trim().max(120).optional();

export { z };
