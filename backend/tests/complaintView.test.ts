import assert from "node:assert/strict";
import { test } from "node:test";
import { adminComplaint, residentComplaint, revisionOf } from "../src/services/complaintService.ts";

const row = {
  id: 7, user_id: 3, resident_id: 11, request_source: "online" as const, created_by: 3, category: "Noise", subject: null,
  complaint_text: "Synthetic", image: "complaint-evidence/3/secret-key.jpg", status: "received" as const, response: null,
  resolution: null, closure_reason: null, created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z"),
};

test("residents get a revisioned, sanitized complaint with a protected image path", () => {
  const view = residentComplaint(row);
  assert.match(view.revision, /^[a-f0-9]{64}$/);
  assert.equal(view.image, "complaint/image/7");
  assert.equal(JSON.stringify(view).includes("secret-key"), false);
  assert.equal("created_by" in view, false);
  assert.equal("resident_id" in view, false);
});

test("the revision changes whenever staff change the complaint", () => {
  const a = revisionOf(row);
  assert.notEqual(a, revisionOf({ ...row, status: "under_review" }));
  assert.notEqual(a, revisionOf({ ...row, response: "We are looking into it" }));
  assert.equal(a, revisionOf({ ...row }));
});

test("the admin view adds who filed the complaint", () => {
  const view = adminComplaint({ ...row, user_name: "Synthetic", user_email: "x@y.invalid" });
  assert.equal(view.user_email, "x@y.invalid");
  assert.equal(view.image, "complaint/image/7");
});
