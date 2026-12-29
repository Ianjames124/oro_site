import assert from "node:assert/strict";
import { test } from "node:test";
import { canTransition, residentView } from "../src/services/documentService.ts";

test("residents never receive internal admin notes", () => {
  const view = residentView({ id: 1, status: "approved", admin_notes: "internal remark" });
  assert.equal("admin_notes" in view, false);
  assert.equal(view.rejection_reason, null);
});

test("a request only moves forward; no stage can be rejected", () => {
  assert.equal(canTransition("in_progress", "ready_for_pickup"), true);
  assert.equal(canTransition("in_progress", "released"), false);
  for (const from of ["pending", "approved", "in_progress", "ready_for_pickup", "released"] as const) assert.equal(canTransition(from, "rejected"), false);
  // Older rows still move on.
  assert.equal(canTransition("approved", "in_progress"), true);
});

test("a rejected request exposes the staff note only as the rejection reason", () => {
  const view = residentView({ id: 2, status: "rejected", admin_notes: "Incomplete address" });
  assert.equal("admin_notes" in view, false);
  assert.equal(view.rejection_reason, "Incomplete address");
});
