import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
function start(extra: Record<string, string>) {
  // No --env-file and no inherited secrets. The database address is deliberately unusable.
  const child = spawn(process.execPath, ["--experimental-strip-types", "scripts/serve-production.ts"], {
    cwd: new URL("../", import.meta.url), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
      NODE_ENV: "production", DATABASE_URL: "postgres://test:test@127.0.0.1:1/not_a_database", APP_SECRET: randomBytes(48).toString("hex"),
      ALLOWED_ORIGINS: "https://admin.oroconnect.invalid", S3_BUCKET: "uploads", MAIL_PROVIDER: "none", OTP_MAX_REQUESTS: "5", ...extra },
  });
  const state = { output: "" };
  child.stdout.on("data", (v) => { state.output += v; });
  child.stderr.on("data", (v) => { state.output += v; });
  const closed = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  return { child, state, closed };
}

test("the production server starts, serves the API with production protections and limits request size", { timeout: 45_000 }, async () => {
  const port = await freePort();
  const { child, state, closed } = start({ PORT: String(port), RENDER: "true" });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 150 && !state.output.includes("notification delivery:"); i++) {
      if (child.exitCode !== null) throw new Error("Production server failed to start; output withheld.");
      await delay(200);
    }
    assert.match(state.output, /CF-Connecting-IP/); assert.match(state.output, /delivery: off/);
    assert.equal((await fetch(base + "/livez")).status, 200); // Works with the database unreachable.
    const csrf = await fetch(base + "/csrf-token", { headers: { Origin: "https://admin.oroconnect.invalid" } });
    assert.equal(csrf.status, 200);
    assert.equal(csrf.headers.get("access-control-allow-origin"), "https://admin.oroconnect.invalid");
    // A browser keeps the last cookie of a name.
    const cookie = csrf.headers.getSetCookie().at(-1) ?? "";
    assert.match(cookie, /HttpOnly/i); assert.match(cookie, /Secure/i); assert.match(cookie, /SameSite=None/i);
    assert.equal((await fetch(base + "/csrf-token", { headers: { Origin: "https://unapproved.invalid" } })).headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(base + "/me")).status, 401);
    assert.equal((await fetch(base + "/admin/demo-batches")).status, 404);
    assert.equal((await fetch(base + "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);

    // A POST body reaches the application, and a failing database gives a clean error rather than a crash.
    const token = (await csrf.json() as { data: { csrf_token: string } }).data.csrf_token;
    const login = await fetch(base + "/login", { method: "POST", body: JSON.stringify({ email: "a@b.invalid", password: "not-a-real-one" }),
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token, Cookie: cookie.split(";")[0] } });
    assert.ok(login.status >= 500, `login ${login.status}`);
    assert.doesNotMatch(await login.text(), /ECONNREFUSED|postgres|stack/i);

    const declared = await new Promise<number>((resolve, reject) => {
      const req = request(base + "/register", { method: "POST", headers: { "Content-Length": String(11 * 1024 * 1024) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); req.destroy(); });
      req.on("error", reject); req.write("x");
    });
    assert.equal(declared, 413);
    // No Content-Length: the limit counts what arrives.
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = request(base + "/login", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": token, Cookie: cookie.split(";")[0] } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      for (let i = 0; i < 11; i++) req.write(Buffer.alloc(1024 * 1024, 0x20));
      req.end();
    });
    assert.equal(chunked, 413);
    assert.equal((await fetch(base + "/livez")).status, 200);
  } finally { child.kill("SIGTERM"); await closed; }
});

test("the production server refuses to start outside production or with unsafe settings", { timeout: 45_000 }, async () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ NODE_ENV: "development" }, /requires NODE_ENV=production/],
    [{ APP_SECRET: "short" }, /APP_SECRET/],
    [{ ALLOWED_ORIGINS: "http://admin.oroconnect.invalid" }, /ALLOWED_ORIGINS/],
    [{ S3_BUCKET: "oroconnect" }, /public-read/],
  ];
  await Promise.all(cases.map(async ([extra, message]) => {
    const { state, closed } = start(extra);
    assert.notEqual(await closed, 0); assert.match(state.output, message);
  }));
});
