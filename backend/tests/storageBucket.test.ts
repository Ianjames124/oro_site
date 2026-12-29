import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PRIVATE_BUCKET, resolveStorageBucket } from "../src/config/storageBucket.ts";

test("an explicit private bucket is used as given", () => {
  assert.equal(resolveStorageBucket("uploads", true), "uploads");
  assert.equal(resolveStorageBucket("  resident-files ", false), "resident-files");
});

test("outside production a missing bucket defaults to the private bucket", () => {
  assert.equal(resolveStorageBucket(undefined, false), DEFAULT_PRIVATE_BUCKET);
  assert.equal(resolveStorageBucket("   ", false), "uploads");
});

test("production refuses to start without an explicit bucket", () => {
  assert.throws(() => resolveStorageBucket(undefined, true), /S3_BUCKET is not set/);
  assert.throws(() => resolveStorageBucket("", true), /no default/);
});

test("the public-read bucket is refused in every environment", () => {
  for (const production of [true, false]) {
    assert.throws(() => resolveStorageBucket("oroconnect", production), /public-read/);
    assert.throws(() => resolveStorageBucket("OroConnect", production), /public-read/);
  }
});
