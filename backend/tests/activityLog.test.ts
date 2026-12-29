import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIVITY_MODULES, moduleOf, safeMetadata } from "../src/services/activityLogService.ts";

test("every recorded action family maps to the module the admin screen filters by", () => {
  const expected: Record<string, string> = {
    admin_login: "authentication",
    password_changed: "authentication",
    profile_photo_updated: "authentication",
    resident_created: "residents",
    masterlist_exported: "residents",
    enrichment_approved: "residents",
    verification_approved: "verification",
    registration_evidence_submitted: "verification",
    document_status_changed: "documents",
    appointment_created: "appointments",
    appointment_announcement_created: "appointments",
    complaint_responded: "complaints",
    announcement_created: "announcements",
    notification_retry_requested: "notifications",
    something_unrecognised: "other",
  };
  for (const [action, module] of Object.entries(expected)) assert.equal(moduleOf(action), module, action);
  for (const module of ACTIVITY_MODULES) assert.ok(module.length > 0);
});

test("safe metadata keeps plain values and drops secrets, storage references and nested data", () => {
  const out = safeMetadata({
    request_id: 8,
    new_status: "ready_for_pickup",
    flag: true,
    request_key_hash: "abc",
    payload_hash: "def",
    sha256: "123",
    storage_key: "private/1.jpg",
    otp_code: "123456",
    nested: { a: 1 },
    list: [1, 2],
    long: "x".repeat(201),
  });
  assert.deepEqual(out, { request_id: 8, new_status: "ready_for_pickup", flag: true });
  assert.deepEqual(safeMetadata(null), {});
  assert.deepEqual(safeMetadata(["a"]), {});
});
