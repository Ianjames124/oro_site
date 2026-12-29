import assert from "node:assert/strict";
import test from "node:test";
import {
  DISPOSABLE_MARKER, PROJECT_ID, PRODUCTION_APPROVAL_VAR, REGISTRY,
  evaluateMaintenanceTarget, evaluateTestTarget, preflightTestTarget, urlEndpoint, assertDisposableTestTarget,
} from "../scripts/lib/targetGuard.ts";

const ep = (role: string) => REGISTRY.find((r) => r.role === role)!;
const url = (endpoint: string, pooled = true) => `postgresql://u:p@${endpoint}${pooled ? "-pooler" : ""}.region.aws.neon.tech/neondb?sslmode=require`;

// A genuinely disposable branch: unknown endpoint and branch ids, marker set, the server agrees with the URL.
const TEST_EP = "ep-test-disposable-1";
const goodEnv = { DATABASE_URL: url(TEST_EP), NODE_ENV: "test", NEON_BRANCH_ID: "br-test-disposable-1" };
const goodId = { serverEndpoint: TEST_EP, serverProject: PROJECT_ID, marker: DISPOSABLE_MARKER };

test("the registry covers production, clean development, archive, phase 3 and the backup", () => {
  assert.deepEqual(REGISTRY.map((r) => r.role), ["production", "development", "development-archive", "phase3", "backup"]);
  assert.equal(urlEndpoint(url(ep("production").endpoint!)), "ep-patient-bonus-bit1z6o9");
  assert.equal(urlEndpoint("not a url"), null);
});

test("a marked disposable branch is accepted for tests", () => {
  assert.deepEqual(evaluateTestTarget(goodEnv, goodId), { ok: true });
});

test("tests are refused on every known real branch, even with a marker and NODE_ENV=test", () => {
  for (const r of REGISTRY.filter((x) => x.endpoint)) {
    const env = { DATABASE_URL: url(r.endpoint!), NODE_ENV: "test", NEON_BRANCH_ID: "br-test-disposable-1" };
    const v = evaluateTestTarget(env, { serverEndpoint: r.endpoint, serverProject: PROJECT_ID, marker: DISPOSABLE_MARKER });
    assert.equal(v.ok, false, r.role);
  }
  // A real branch id in NEON_BRANCH_ID is also refused (including the backup, which has no endpoint).
  for (const r of REGISTRY) {
    assert.equal(evaluateTestTarget({ ...goodEnv, NEON_BRANCH_ID: r.branch }, goodId).ok, false, r.role);
  }
});

test("pre-flight refuses a known endpoint without any connection being needed", () => {
  const v = preflightTestTarget({ DATABASE_URL: url(ep("production").endpoint!), NODE_ENV: "test", NEON_BRANCH_ID: "br-x" });
  assert.equal(v.ok, false);
  assert.match((v as { reason: string }).reason, /PRODUCTION/);
});

test("an unmarked branch is refused even when it is not in the registry", () => {
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, marker: null }).ok, false);
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, marker: "something else" }).ok, false);
});

test("the server's own identity must agree with the URL and the project", () => {
  // URL names a throw-away endpoint but the server turns out to be production (a lying/misrouted URL).
  const lie = evaluateTestTarget(goodEnv, { serverEndpoint: ep("production").endpoint, serverProject: PROJECT_ID, marker: DISPOSABLE_MARKER });
  assert.equal(lie.ok, false);
  // Server is some other unknown endpoint than the URL names.
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, serverEndpoint: "ep-someone-else" }).ok, false);
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, serverEndpoint: null }).ok, false);
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, serverProject: "another-project" }).ok, false);
  assert.equal(evaluateTestTarget(goodEnv, { ...goodId, serverProject: null }).ok, false);
});

test("invalid test configurations are refused", () => {
  assert.equal(evaluateTestTarget({ ...goodEnv, NODE_ENV: "development" }, goodId).ok, false);
  assert.equal(evaluateTestTarget({ ...goodEnv, NODE_ENV: undefined }, goodId).ok, false);
  assert.equal(evaluateTestTarget({ ...goodEnv, DATABASE_URL: undefined }, goodId).ok, false);
  assert.equal(evaluateTestTarget({ ...goodEnv, DATABASE_URL: "garbage" }, goodId).ok, false);
  assert.equal(evaluateTestTarget({ ...goodEnv, NEON_BRANCH_ID: undefined }, goodId).ok, false);
});

test("assertDisposableTestTarget rejects production and clean development before connecting", async () => {
  for (const role of ["production", "development", "development-archive", "phase3"]) {
    const env = { DATABASE_URL: url(ep(role).endpoint!), NODE_ENV: "test", NEON_BRANCH_ID: "br-test-disposable-1" } as NodeJS.ProcessEnv;
    await assert.rejects(() => assertDisposableTestTarget(env), /REFUSED: automated tests run only on a disposable test branch/);
  }
  await assert.rejects(() => assertDisposableTestTarget({ DATABASE_URL: url(TEST_EP) } as NodeJS.ProcessEnv), /NODE_ENV=test/);
});

const dev = ep("development");
const prod = ep("production");
const devEnv = { DATABASE_URL: url(dev.endpoint!), NEON_BRANCH_ID: dev.branch };
const devId = { serverEndpoint: dev.endpoint, serverProject: PROJECT_ID, marker: null };
const TODAY = "2026-12-21";

test("maintenance on the clean development branch is allowed when the script allows it", () => {
  const v = evaluateMaintenanceTarget(devEnv, devId, { operation: "create-admin", allow: ["development"], today: TODAY });
  assert.deepEqual(v, { ok: true, role: "development" });
});

test("maintenance refuses a branch id that does not match the connected branch", () => {
  assert.equal(evaluateMaintenanceTarget({ ...devEnv, NEON_BRANCH_ID: prod.branch }, devId, { operation: "x", allow: ["development"] }).ok, false);
  assert.equal(evaluateMaintenanceTarget({ ...devEnv, NEON_BRANCH_ID: undefined }, devId, { operation: "x", allow: ["development"] }).ok, false);
});

test("maintenance refuses unknown servers, archive/phase 3, other projects and URL mismatches", () => {
  const req = { operation: "x", allow: ["development", "production"] as const };
  assert.equal(evaluateMaintenanceTarget(devEnv, { ...devId, serverEndpoint: TEST_EP }, req).ok, false);
  assert.equal(evaluateMaintenanceTarget(devEnv, { ...devId, serverProject: "other" }, req).ok, false);
  assert.equal(evaluateMaintenanceTarget(devEnv, { ...devId, serverEndpoint: prod.endpoint }, req).ok, false);
  for (const role of ["development-archive", "phase3"]) {
    const r = ep(role);
    const v = evaluateMaintenanceTarget(
      { DATABASE_URL: url(r.endpoint!), NEON_BRANCH_ID: r.branch },
      { serverEndpoint: r.endpoint, serverProject: PROJECT_ID, marker: null }, req);
    assert.equal(v.ok, false, role);
  }
});

test("a development-only script refuses production, even with an approval", () => {
  const env = { DATABASE_URL: url(prod.endpoint!), NEON_BRANCH_ID: prod.branch, [PRODUCTION_APPROVAL_VAR]: `seed:${TODAY}` };
  const v = evaluateMaintenanceTarget(env, { serverEndpoint: prod.endpoint, serverProject: PROJECT_ID, marker: null },
    { operation: "seed", allow: ["development"], today: TODAY });
  assert.equal(v.ok, false);
});

test("production maintenance needs an explicit approval for this operation and today's date", () => {
  const base = { DATABASE_URL: url(prod.endpoint!), NEON_BRANCH_ID: prod.branch };
  const id = { serverEndpoint: prod.endpoint, serverProject: PROJECT_ID, marker: null };
  const req = { operation: "migrate", allow: ["production"] as const, today: TODAY };
  assert.equal(evaluateMaintenanceTarget(base, id, req).ok, false);
  assert.equal(evaluateMaintenanceTarget({ ...base, [PRODUCTION_APPROVAL_VAR]: "true" }, id, req).ok, false);
  assert.equal(evaluateMaintenanceTarget({ ...base, [PRODUCTION_APPROVAL_VAR]: `other-op:${TODAY}` }, id, req).ok, false);
  assert.equal(evaluateMaintenanceTarget({ ...base, [PRODUCTION_APPROVAL_VAR]: "migrate:2026-12-20" }, id, req).ok, false);
  assert.deepEqual(evaluateMaintenanceTarget({ ...base, [PRODUCTION_APPROVAL_VAR]: `migrate:${TODAY}` }, id, req), { ok: true, role: "production" });
});

test("every connection variable must name the same endpoint", () => {
  const stray = { ...goodEnv, DATABASE_URL_UNPOOLED: url(prod.endpoint!, false) };
  assert.equal(evaluateTestTarget(stray, goodId).ok, false);
  assert.equal(evaluateMaintenanceTarget({ ...devEnv, DATABASE_URL_UNPOOLED: url(prod.endpoint!, false) }, devId, { operation: "x", allow: ["development"] }).ok, false);
  // Same endpoint, pooled and direct: fine.
  assert.equal(evaluateTestTarget({ ...goodEnv, DATABASE_URL_UNPOOLED: url(TEST_EP, false) }, goodId).ok, true);
});
