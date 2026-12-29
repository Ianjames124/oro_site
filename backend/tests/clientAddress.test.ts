import { test } from "node:test";
import assert from "node:assert/strict";
import { addressKey, callerAddress, UNIDENTIFIED_CALLER } from "../src/config/clientAddress.ts";
import { productionServerSettings } from "../src/config/productionServer.ts";

test("without a proxy the socket peer decides and a Cloudflare header is ignored", () => {
  assert.equal(callerAddress({ behindRender: false, peer: "203.0.113.9", cfConnectingIp: "198.51.100.1" }), "203.0.113.9");
});
test("on Render two visitors behind the same proxy get separate budgets", () => {
  const from = (ip?: string | string[]) => callerAddress({ behindRender: true, peer: "10.0.0.5", cfConnectingIp: ip });
  assert.equal(from("203.0.113.9"), "203.0.113.9");
  assert.notEqual(from("203.0.113.9"), from("203.0.113.10"));
});
test("a missing, malformed, multiple or non-address header shares one budget and never creates a new one", () => {
  for (const value of [undefined, "", "abc", "1.2.3", "203.0.113.9, 198.51.100.1", "203.0.113.9:443", ["203.0.113.9", "198.51.100.1"], "fe80::1%eth0"]) {
    assert.equal(callerAddress({ behindRender: true, peer: "10.0.0.5", cfConnectingIp: value }), UNIDENTIFIED_CALLER, String(value));
  }
});
test("IPv6 callers are counted per /64 network, whatever the spelling; mapped IPv4 is IPv4", () => {
  assert.equal(addressKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:0DB8:0001:0002::ffff"), "2001:db8:1:2::/64");
  assert.notEqual(addressKey("2001:db8:1:3::1"), addressKey("2001:db8:1:2::1"));
  assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("64:ff9b::192.0.2.1"), "64:ff9b:0:0::/64");
  assert.equal(addressKey("::ffff:203.0.113.9"), "203.0.113.9");
});
test("the production server accepts only production, a real port and a safe worker interval", () => {
  assert.throws(() => productionServerSettings({}), /NODE_ENV=production/);
  assert.throws(() => productionServerSettings({ NODE_ENV: "development" }), /npm run dev/);
  assert.deepEqual(productionServerSettings({ NODE_ENV: "production" }), { host: "0.0.0.0", port: 10000, behindRender: false, workerSeconds: 0 });
  assert.deepEqual(productionServerSettings({ NODE_ENV: "production", PORT: "8123", RENDER: "true", NOTIFICATION_WORKER_SECONDS: "900" }),
    { host: "0.0.0.0", port: 8123, behindRender: true, workerSeconds: 900 });
  for (const PORT of ["0", "abc", "70000"]) assert.throws(() => productionServerSettings({ NODE_ENV: "production", PORT }), /PORT/);
  for (const NOTIFICATION_WORKER_SECONDS of ["10", "-1", "abc", "61.5"]) assert.throws(() => productionServerSettings({ NODE_ENV: "production", NOTIFICATION_WORKER_SECONDS }), /WORKER/);
});
