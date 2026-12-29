-- Approved for a verified isolated test branch only; see 009_AUTH_REVIEW.md for execution evidence.
-- Applying this SQL to any operational target needs separate owner approval.
-- Kept outside the migration runner's top-level directory deliberately.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE registration_email_otps
  ADD COLUMN attempt_hash varchar(64),
  ADD COLUMN owner_hash varchar(64),
  ADD CONSTRAINT ck_reo_binding CHECK (
    (attempt_hash IS NULL AND owner_hash IS NULL) OR
    (attempt_hash ~ '^[a-f0-9]{64}$' AND owner_hash ~ '^[a-f0-9]{64}$'
     AND attempt_hash IS NOT NULL AND owner_hash IS NOT NULL));
CREATE INDEX ix_reo_owner ON registration_email_otps (owner_hash) WHERE consumed_at IS NULL;

ALTER TABLE admin_login_otps
  ADD COLUMN challenge_hash varchar(64),
  ADD COLUMN owner_hash varchar(64),
  ADD COLUMN auth_version bigint,
  ADD CONSTRAINT ck_alo_binding CHECK (
    (challenge_hash IS NULL AND owner_hash IS NULL AND auth_version IS NULL) OR
    (challenge_hash ~ '^[a-f0-9]{64}$' AND owner_hash ~ '^[a-f0-9]{64}$'
     AND auth_version >= 0 AND challenge_hash IS NOT NULL
     AND owner_hash IS NOT NULL AND auth_version IS NOT NULL));
CREATE UNIQUE INDEX uq_alo_challenge ON admin_login_otps (challenge_hash) WHERE challenge_hash IS NOT NULL;

ALTER TABLE password_reset_otps
  ADD COLUMN owner_hash varchar(64),
  ADD COLUMN auth_version bigint,
  ADD CONSTRAINT ck_pro_binding CHECK (
    (owner_hash IS NULL AND auth_version IS NULL) OR
    (owner_hash IS NOT NULL AND owner_hash ~ '^[a-f0-9]{64}$'
     AND (auth_version IS NULL OR auth_version >= 0)));

CREATE TABLE auth_session_revocations (
  token_hash varchar(64) PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_asr_expiry ON auth_session_revocations (expires_at);
COMMIT;
