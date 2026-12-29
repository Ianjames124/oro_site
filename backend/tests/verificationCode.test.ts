import assert from "node:assert/strict";
import { test } from "node:test";
import { moduleOf } from "../src/services/activityLogService.ts";
import { CODE_ALPHABET, CODE_LENGTH, formatCode, generateCode, hashCode, normalizeCode } from "../src/services/verificationCodeService.ts";

test("generated codes use only the unambiguous alphabet and are the right length", () => {
  assert.equal(CODE_ALPHABET.length, 31);
  for (const ch of "01OIL") assert.ok(!CODE_ALPHABET.includes(ch), ch);
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const code = generateCode();
    assert.equal(code.length, CODE_LENGTH);
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]+$/);
    seen.add(code);
  }
  assert.equal(seen.size, 500, "500 random codes must not collide");
});

test("a displayed code normalises back to itself, whatever case, spacing or dashes the resident types", () => {
  const code = generateCode();
  const shown = formatCode(code);
  assert.match(shown, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{2}$/);
  for (const typed of [shown, shown.toLowerCase(), shown.replace(/-/g, " "), ` ${shown.replace(/-/g, "")} `, shown.replace(/-/g, "_")]) {
    assert.equal(normalizeCode(typed), code, typed);
  }
});

test("anything that cannot be a code normalises to null instead of throwing", () => {
  for (const bad of [undefined, null, 5, {}, "", "   ", "ABC", "K7M4-X9QP-2", "K7M4-X9QP-2TT", "K7M4-X9QP-2O", "0000000000", "x".repeat(500)]) {
    assert.equal(normalizeCode(bad as unknown), null, String(bad));
  }
});

test("the stored hash is keyed, deterministic, and does not contain the code", () => {
  const code = generateCode();
  assert.equal(hashCode(code), hashCode(code));
  assert.notEqual(hashCode(code), hashCode(generateCode()));
  assert.match(hashCode(code), /^[a-f0-9]{64}$/);
  assert.ok(!hashCode(code).toUpperCase().includes(code));
});

test("verification code audit actions show up under the verification module", () => {
  for (const action of ["verification_code_issued", "verification_code_revoked", "verification_code_not_applied", "verification_auto_approved_by_code"]) {
    assert.equal(moduleOf(action), "verification", action);
  }
});
