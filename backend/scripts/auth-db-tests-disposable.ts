// The database tests for sign-in, sessions and codes, on the DISPOSABLE, marked Neon test branch.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/auth-db-tests-disposable.ts core
//   (then the same with "http")
//
// scripts/auth-db-tests.mjs does this for a branch without any accounts of its own. Here the branch is a copy of
// development, so the server itself must report the one permitted endpoint and carry the disposable marker first.
// The tests only change accounts that they made, and the ages of the counted attempts.
import { assertDisposableTestTarget } from "./lib/targetGuard.ts";

const suites: Record<string, string> = { core: "../tests/authDatabase.test.ts", http: "../tests/authDatabaseHttp.test.ts" };
const suite = suites[process.argv[2] ?? ""];
if (!suite) throw new Error("Say which part: core or http.");
await assertDisposableTestTarget();
process.env.AUTH_TEST_VERIFIED_TARGET = process.env.NEON_BRANCH_ID;
process.env.OTP_MAX_REQUESTS = "5"; // what these tests expect
await import(suite);
