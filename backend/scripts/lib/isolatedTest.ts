// Load BEFORE a test script that writes to a database:
//   node --experimental-strip-types --env-file=.env.masterlist-test --import ./scripts/lib/isolatedTest.ts scripts/<test>.ts
//
// On top of the guard in targetGuard.ts (which every such script still calls itself) it makes sure that a test:
//   - can only reach the ONE endpoint named in OROCONNECT_TEST_ENDPOINT, not merely "some disposable branch";
//   - stores uploads in memory on this computer: no Neon or other storage is contacted and no real key is loaded;
//   - cannot send email: no provider, no provider key, and every web request that leaves this computer is refused.
import { createServer } from "node:http";
import { preflightTestTarget, urlEndpoint } from "./targetGuard.ts";

const values = process.env;
const refuse = (why: string): never => { throw new Error(`REFUSED: isolated test setup (${why}).`); };
const target = preflightTestTarget(values);
if (!target.ok) refuse(target.reason);
if (!values.OROCONNECT_TEST_ENDPOINT || urlEndpoint(values.DATABASE_URL) !== values.OROCONNECT_TEST_ENDPOINT) refuse("DATABASE_URL is not the endpoint in OROCONNECT_TEST_ENDPOINT");
if (values.MAIL_PROVIDER !== "none" || values.BREVO_API_KEY || values.SMTP_HOST) refuse("a mail provider is configured");
if (values.AWS_ACCESS_KEY_ID !== "isolated-test" || values.AWS_SECRET_ACCESS_KEY !== "isolated-test") refuse("real storage keys are loaded");

const files = new Map<string, { type: string; body: Buffer }>();
/** What the tests may look at: the stored files, and a switch that makes storage fail. */
export const testStorage = { files, broken: false };
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
    const key = decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\/[^/]+\//, "");
    const file = files.get(key);
    if (testStorage.broken) res.writeHead(400).end();
    else if (req.method === "PUT") { files.set(key, { type: String(req.headers["content-type"]), body: Buffer.concat(chunks) }); res.writeHead(200, { ETag: '"test"' }).end(); }
    else if (req.method === "DELETE") { files.delete(key); res.writeHead(204).end(); }
    else if (file) res.writeHead(200, { "Content-Type": file.type, "Content-Length": file.body.length }).end(file.body);
    else res.writeHead(404, { "Content-Type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
server.unref();
const address = server.address();
values.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

/** Web requests that tried to leave this computer. A test run must end with none. */
export const refusedRequests: string[] = [];
const local = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!["127.0.0.1", "localhost"].includes(url.hostname)) { refusedRequests.push(url.hostname); throw new Error(`REFUSED: a test tried to reach ${url.hostname}.`); }
  return local(input, init);
};
