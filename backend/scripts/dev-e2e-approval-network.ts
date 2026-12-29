// How many residents one connection can register, and which address the server believes: real PostgreSQL, real
// endpoints, made-up people only. The servers are local ones. This is NOT a check of Render's own proxy.
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/dev-e2e-approval-network.ts
import { randomBytes, randomInt } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { callerAddress } from "../src/config/clientAddress.ts";
import { toRequest, writeResponse } from "../src/http/nodeAdapter.ts";
import { addr, check, codes, finish, localApp, outcome, prepare, register, tag, together, type Answer, type Send } from "./lib/e2eApproval.ts";

const last = (name: string) => `${name} ${tag}`, BORN = "1991-06-07";
const wrong = () => codes.formatCode(codes.generateCode());
const seen = (answers: Answer[]) => `${answers.filter((a) => a.status === 201).length} waiting for staff, ${answers.filter((a) => a.status === 429).length} refused`;
const tooMany = (a: Answer) => a.status === 429 && /wrong barangay codes were entered from this internet connection/.test(a.message);

// ===== The general limits, for busy registration days =========================================
const busy = randomBytes(16).toString("hex");
const crowd = await together([...Array(20).keys()].map((n) => async () => (await prepare({ first: `Marami${"abcdefghijklmnopqrstuvwxyz"[n]}`, last: last("Tao"), birthdate: BORN, email: addr(`crowd${n}`), peer: busy }))()));
const extra = await register({ first: "Sobra", last: last("Tao"), birthdate: BORN, email: addr("crowd20"), peer: busy });
check("busy day", "twenty registrations from one connection are accepted, the next one within 15 minutes is refused with advice", crowd.every((a) => a.status === 201) && extra.status === 429 && /internet connection/.test(extra.message) && !(await outcome(addr("crowd20"))).exists, `${seen(crowd)}; then ${extra.status} "${extra.message}"`);
const asked: string[] = [];
for (let n = 0; n < 12; n++) { try { await prepare({ first: "Koreo", last: last("Tao"), email: addr(`mailonly${n}`), peer: busy, unverified: true }); asked.push("200"); } catch (error) { asked.push((error as Error).message); break; } }
check("busy day", "thirty email codes an hour from one connection, the next one is refused", asked.length === 10 && /429/.test(asked[9]), `21 registrations and ${asked.length - 1} more codes, then ${asked.at(-1)}`);

// ===== Which address the server believes (local servers, not Render) =================================
async function listen(behindRender: boolean) {
  const server = createServer((req, res) => {
    const trustedPeer = callerAddress({ behindRender, peer: req.socket.remoteAddress, cfConnectingIp: req.headers["cf-connecting-ip"] });
    void (async () => writeResponse(await localApp.fetch(toRequest(req, "localhost"), { trustedPeer }), res))().catch(() => { res.statusCode = 500; res.end(); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number }, from = `127.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(2, 255)}`;
  /** A real network request, from a loopback address of its own. */
  const send = (localAddress: string): Send => async (path, init) => {
    const made = new Request(`http://127.0.0.1:${port}${path}`, init), body = Buffer.from(await made.arrayBuffer());
    const headers: Record<string, string | number> = Object.fromEntries(made.headers);
    Object.assign(headers, init.headers, { "content-length": body.length });
    return new Promise((done, fail) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method: made.method, headers, localAddress, agent: false }, (res) => {
        const parts: Buffer[] = [], out = new Headers();
        res.on("data", (part) => parts.push(part)); res.on("error", fail);
        for (let i = 0; i < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        res.on("end", () => done(new Response(res.statusCode === 204 ? null : Buffer.concat(parts), { status: res.statusCode, headers: out })));
      });
      req.on("error", fail); req.end(body);
    });
  };
  return { send, from, close: () => server.close() };
}
const ip = () => `203.0.${randomInt(0, 256)}.${randomInt(1, 255)}`;
const FORGED = () => ({ "X-Forwarded-For": ip(), "X-Real-IP": ip(), "True-Client-IP": ip(), "Forwarded": `for=${ip()}` });
async function sixteen(label: string, send: Send, headers: () => Record<string, string>) {
  const all = await together([...Array(16).keys()].map((n) => async () => (await prepare({ first: `Huwad${"abcdefghijklmnopqrstuvwxyz"[n]}`, last: last(label), birthdate: BORN, email: addr(label.toLowerCase() + n), code: wrong(), send, headers }))()), 5);
  return { all, ok: all.filter((a) => a.status === 201).length === 15 && all.filter((a) => tooMany(a)).length === 1 };
}
{
  const local = await listen(false);
  const direct = await sixteen("Direkta", local.send(local.from), () => ({ ...FORGED(), "CF-Connecting-IP": ip() }));
  check("forged headers (local server, no proxy)", "a new made-up address in every header with every request does not help: the sixteenth wrong code is refused", direct.ok, seen(direct.all));
  local.close();
}
{
  const local = await listen(true), visitor = `198.51.${randomInt(0, 256)}.${randomInt(1, 255)}`;
  const forged = await sixteen("Proksi", local.send(local.from), () => ({ ...FORGED(), "CF-Connecting-IP": visitor }));
  check("forged headers (local imitation of Render)", "other made-up headers do not help a visitor whom the proxy identified", forged.ok, seen(forged.all));
  const other = await register({ first: "Ibang", last: last("Proksi"), birthdate: BORN, email: addr("proxyother"), code: wrong(), send: local.send(local.from), headers: () => ({ ...FORGED(), "CF-Connecting-IP": `192.0.2.${randomInt(1, 255)}` }) });
  check("forged headers (local imitation of Render)", "another visitor behind the same proxy is not affected", other.status === 201, String(other.status));
  local.close();
}
await finish();
