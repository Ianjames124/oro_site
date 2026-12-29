# Phase 3 migration and session policy review

Status: applied successfully on 18 December 2026 to the separately approved
schema-only branch `br-lingering-forest-bine2jnz` in project
`green-boat-24535524` (oroconnect). The user also approved the session policy
below. No operational database migration, secret rotation or deployment is
authorized or performed. Phase 3 remains PARTIAL for the acceptance gaps in
OROCONNECT_MASTER_AUDIT.md; Phase 4 is unstarted.

The three existing OTP tables store codes and expiry but cannot bind proof to
an initiating anonymous session, registration attempt, or credential version.
The existing signed session cookie has no per-token revocation record.
`009_auth_challenge_binding.sql` adds only those missing fields, indexes and a
token-hash revocation table. Existing user, resident, evidence and audit records
are unchanged. No secrets, plaintext OTPs or session tokens are stored.

Nullable columns preserve existing rows. New handlers reject legacy unbound OTPs;
people midway through registration, recovery or admin sign-in must restart that
flow. Existing valid login cookies remain valid until expiry, password change,
administrative revocation or explicit logout. Apply the migration before running
the changed auth handlers. Never run the full migration/seed suite against the
operational database for this repair.

Approved session policy: retain the configured expiry (default eight hours).
New cookies receive a random nonce, so independent sign-ins differ. Explicit
logout revokes only the submitted token until its expiry. Password reset keeps
the existing all-session invalidation; authenticated password change keeps the
existing fresh cookie on the changing device while invalidating older cookies.
Suspension is checked every request. Restricted resident sessions can only use
status and permitted verification/account operations; approval requires a fresh
login before resident services. No secret rotation or mass invalidation is run.
Legacy cookies created for the same account in the same second can be identical;
logging out either such cookie also revokes its identical copy.

Rollback: stop the changed handlers first. Keep additive columns/table to preserve
revocations and evidence. Rolling application code back restores the documented
old vulnerabilities and must not be used as a security bypass. Any eventual
schema removal needs separate approval after retention review; no destructive
rollback script is provided. Migration transaction failure rolls back its DDL.

Verified isolation: the configured source branch is `br-snowy-heart-biqm6x34`
(production), endpoint `ep-patient-bonus-bit1z6o9`. Independent Neon metadata
identified the test branch as non-default/non-primary, `init_source=parent-schema`,
with separate endpoint `ep-wild-tooth-bigscpcg`. Before migration, a read-only
transaction counted every user table: 69 tables, zero rows, PostgreSQL 18.7.
The cached official CLI 9.15.5 is authenticated; the earlier missing-login
blocker is resolved. The branch expires at 2026-12-25T12:00:00Z. The account
rejected a custom suspend interval, so creation used its default interval (0)
and a fixed 0.25-CU compute. No production settings were changed.

Migration 009 committed, and catalog checks verified all added columns, five
validated constraints and three valid indexes. The executed SQL file SHA-256 was
`35ffa238a5562a4669ddcf87c9125bfc15aa54ae93a22a873235a0d0fcd28430`.
Only its status comment was subsequently updated to point to this record.
Core security tests passed 14 scenarios (15 Node tests including the parent);
HTTP/adversarial tests passed eight scenarios (nine Node tests including the
parent). No failures or skips. All email was captured locally in memory.
The final isolated database contains 30 synthetic accounts and zero accounts
outside `@phase3.example.invalid`; no operational records were copied.

Ignored `.env.auth-test` holds the isolated connection only. Ignored source,
creation, target and result JSON receipts hold verification evidence. Never
publish the connection file. `node scripts/auth-db-tests.mjs` runs both suites;
`--suite=core` or `--suite=http` selects one. The runner checks target identity
and synthetic-only users before writes and never falls back to backend/.env.
If the branch expires, create and independently verify a new approved isolated
target before reinitializing test configuration; do not substitute production.

Production rollout still requires separate migration/rollout approval, manual
client acceptance, and production topology/secret/delivery review. Passing
isolated tests does not authorize operational migration. No Phase 4 work is included.
