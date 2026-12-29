/**
 * Which object-storage bucket holds resident uploads.
 *
 * Separate from env.ts so it is unit-testable: env.ts throws at import when
 * DATABASE_URL is unset.
 *
 * Uploads are government ID photos, selfies and complaint evidence, so they
 * must live in a PRIVATE bucket. The project also contains a public-read
 * bucket (`oroconnect`); anything stored there can be fetched by anyone who
 * has the URL, with no sign-in. A missing or mistaken setting must therefore
 * never fall back to it: production refuses to start without an explicit
 * bucket, and no environment may name the known public bucket.
 */

/** Buckets known to be public-read. Sensitive files must never be written here. */
export const PUBLIC_BUCKETS: readonly string[] = ["oroconnect"];

/** Private bucket used when none is configured outside production. */
export const DEFAULT_PRIVATE_BUCKET = "uploads";

export function resolveStorageBucket(raw: string | undefined, production: boolean): string {
  const value = (raw ?? "").trim();
  if (!value) {
    if (production) {
      throw new Error(
        "S3_BUCKET is not set. Production needs an explicit private bucket for resident uploads; " +
          "there is deliberately no default.",
      );
    }
    return DEFAULT_PRIVATE_BUCKET;
  }
  if (PUBLIC_BUCKETS.includes(value.toLowerCase())) {
    throw new Error(
      `S3_BUCKET "${value}" is a public-read bucket. Resident uploads (government IDs, selfies, ` +
        `complaint evidence) must be stored in a private bucket such as "${DEFAULT_PRIVATE_BUCKET}".`,
    );
  }
  return value;
}
