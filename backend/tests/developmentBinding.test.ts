import { test } from "node:test";
import assert from "node:assert/strict";
import { developmentBinding } from "../src/config/development.ts";

test("development binds loopback on port 3000 by default", () => {
  assert.deepEqual(developmentBinding({}), { host: "127.0.0.1", port: 3000 });
});
test("development refuses conflicting ports and production use", () => {
  for (const PORT of ["5000", "8787", "0", "3000junk"]) assert.throws(() => developmentBinding({ PORT }));
  assert.throws(() => developmentBinding({ NODE_ENV: "production" }));
});
test("LAN bind requires an explicit private IP and opt-in; public and wildcard binds fail", () => {
  for (const DEV_API_HOST of ["192.168.1.20", "10.1.2.3", "172.16.1.2"]) {
    assert.throws(() => developmentBinding({ DEV_API_HOST }));
    assert.deepEqual(developmentBinding({ DEV_API_HOST, DEV_API_ALLOW_LAN: "true" }), { host: DEV_API_HOST, port: 3000 });
  }
  for (const DEV_API_HOST of ["0.0.0.0", "::", "8.8.8.8", "172.32.1.2", "192.168.1.999", "public.example"]) {
    assert.throws(() => developmentBinding({ DEV_API_HOST, DEV_API_ALLOW_LAN: "true" }));
  }
});
