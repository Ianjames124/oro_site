// Checks the administrator's name search in PostgreSQL itself, with the made-up names of tests/fixtures/nameRules.json.
// Read-only: the names travel in the query and nothing is stored.
//   node --experimental-strip-types --env-file=.env scripts/dev-check-name-search.ts
import { readFileSync } from "node:fs";
import { assertMaintenanceTarget } from "./lib/targetGuard.ts";
import type { NameFields } from "../src/utils/personName.ts";

await assertMaintenanceTarget({ operation: "check-name-search", allow: ["development"] });
const { pool } = await import("../src/database/pool.ts");
const { searchConditionSql, searchTextSql, searchWords } = await import("../src/utils/personName.ts");
const { listResidents } = await import("../src/repositories/residentRepository.ts");
const { listReviewQueue } = await import("../src/repositories/verificationRepository.ts");

const { people, search } = JSON.parse(readFileSync(new URL("../tests/fixtures/nameRules.json", import.meta.url), "utf8")) as
  { people: NameFields[]; search: { query: string; found: number[] }[] };
const column = (field: keyof NameFields) => people.map((person) => person[field] ?? null);

let failed = 0;
const client = await pool.connect();
try {
  await client.query("BEGIN TRANSACTION READ ONLY");
  for (const { query, found } of search) {
    const { words, alternatives } = searchWords(query);
    const { rows } = await client.query<{ n: string }>(
      `SELECT (p.n - 1)::text AS n
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS p(first_name, middle_name, last_name, suffix, n)
         CROSS JOIN LATERAL (SELECT ${searchTextSql("concat_ws(' ', p.first_name, p.middle_name, p.last_name, p.suffix)")} AS words) f
        WHERE ${searchConditionSql("f.words", "$5", "$6")} ORDER BY p.n`,
      [column("first_name"), column("middle_name"), column("last_name"), column("suffix"), words, alternatives]);
    const got = rows.map((row) => Number(row.n));
    const pass = JSON.stringify(got) === JSON.stringify(found);
    if (!pass) failed++;
    console.log(`${pass ? "PASS" : "FAIL"} ${JSON.stringify(query)} finds [${got}]${pass ? "" : `, expected [${found}]`}`);
  }
} finally {
  await client.query("ROLLBACK");
  client.release();
}
// The real list queries run too, counts only.
const everyone = await listResidents({ limit: 1, offset: 0 });
const nobody = await listResidents({ search: "zzz no such person", limit: 1, offset: 0 });
const blank = await listResidents({ search: "%", limit: 1, offset: 0 });
const queue = await listReviewQueue({ status: "all", limit: 1, offset: 0 });
const none = await listReviewQueue({ status: "all", q: "zzz no such person", limit: 1, offset: 0 });
const lists = nobody.total === 0 && blank.total === 0 && none.total === 0;
if (!lists) failed++;
console.log(`${lists ? "PASS" : "FAIL"} masterlist ${everyone.total}, unknown name ${nobody.total}, "%" ${blank.total}; ID checks ${queue.total}, unknown name ${none.total}`);
await pool.end();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
