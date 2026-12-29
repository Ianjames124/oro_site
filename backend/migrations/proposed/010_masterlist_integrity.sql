-- PROPOSED ONLY: owner approval and isolated integration verification required.
-- ORO-025: enforce the existing application's masterlist status vocabulary.
-- NOT VALID preserves existing rows; it still rejects invalid new/updated rows.
-- No names, birthdates, addresses or resident_code are made unique.
-- No record_source whitelist: historical provenance categories need owner review.
ALTER TABLE residents ADD CONSTRAINT ck_residents_masterlist_status
  CHECK (masterlist_status IN ('active','inactive','moved_out','deceased')) NOT VALID;
ALTER TABLE residents ADD CONSTRAINT ck_residents_record_source_present
  CHECK (length(btrim(record_source)) > 0) NOT VALID;
