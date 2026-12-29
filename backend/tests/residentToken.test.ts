import assert from "node:assert/strict";
import test from "node:test";
import { updateToken } from "../src/services/residentService.ts";

// Regression: changing a masterlist status from the Residents list failed with
// "This resident changed since it was loaded" because the list query joins account_email
// onto each row and that field was hashed into the edit token.
test("a list row's edit token equals the token of the stored record", () => {
  const stored = { id: 1, first_name: "Test", last_name: "Resident", masterlist_status: "active", created_at: new Date("2026-12-21T00:00:00Z"), height: null };
  const listRow = { ...stored, account_email: "someone@example.invalid" };
  assert.equal(updateToken(listRow as never), updateToken(stored as never));
  assert.equal(updateToken({ ...listRow, account_email: null } as never), updateToken(stored as never));
});

test("the token still changes when a real record field changes", () => {
  const stored = { id: 1, first_name: "Test", masterlist_status: "active" };
  assert.notEqual(updateToken({ ...stored, masterlist_status: "inactive" } as never), updateToken(stored as never));
});
