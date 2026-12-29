/**
 * A stand-in for PostgreSQL that knows only the statements of registration and approval. It imitates advisory
 * locks, row locks and rollback, so that two approvals can run at the same time in a test.
 *
 * It shows what the code asks for and in which order. It does NOT show that PostgreSQL behaves this way: that
 * is checked on a separate test database (Phase 5).
 */
import { pool } from "../../src/database/pool.ts";
import type { NameFields } from "../../src/utils/personName.ts";

type Row = Record<string, any>;
const today = Date.now();
const DAY = 86_400_000;
const real = { connect: pool.connect, query: pool.query };
let inUse = 0;

export function standInDatabase() {
  const tables = { users: [] as Row[], residents: [] as Row[], codes: [] as Row[], logs: [] as Row[], submissions: [] as Row[], tries: [] as Row[] };
  /** Audit entries, notices, queued emails and the like: { table, values }. */
  const written: { table: string; values: unknown[] }[] = [];
  const queues = new Map<string, Promise<void>>();
  let nextId = 1000;
  let now = today;
  let failOn: RegExp | null = null;

  function connection() {
    let undo: (() => void)[] = [];
    let held = new Map<string, () => void>();
    const lock = async (key: string) => {
      if (held.has(key)) return;
      const before = queues.get(key) ?? Promise.resolve();
      let release!: () => void;
      queues.set(key, before.then(() => new Promise<void>((done) => { release = done; })));
      await before;
      held.set(key, () => release());
    };
    const end = () => { for (const release of held.values()) release(); held = new Map(); undo = []; };
    const insert = (rows: Row[], row: Row) => { rows.push(row); undo.push(() => rows.splice(rows.indexOf(row), 1)); return row; };
    const change = (row: Row, values: Row) => { const old = { ...row }; Object.assign(row, values); undo.push(() => Object.assign(row, old)); };
    const answer = (rows: Row[]) => ({ rows, rowCount: rows.length });

    async function query(sql: string, v: any[] = []): Promise<{ rows: Row[]; rowCount: number }> {
      // A real database answers later, and others get their turn in between.
      await new Promise((done) => setImmediate(done));
      const s = sql.replace(/\s+/g, " ").trim();
      if (failOn?.test(s)) throw new Error("made-up failure");
      if (s === "BEGIN" || s.startsWith("SET ") || s === "LOCK TABLE residents IN ROW EXCLUSIVE MODE" || s.includes("pg_notify")) return answer([]);
      if (s === "COMMIT") { end(); return answer([]); }
      if (s === "ROLLBACK") { for (const step of undo.reverse()) step(); end(); return answer([]); }
      if (s.includes("pg_advisory_xact_lock")) { await lock(`name:${v[0]}`); return answer([]); }

      if (s.includes("FROM rate_limit_events")) return answer([{ n: String(tables.tries.filter((t) => t.scope === v[0] && t.key === v[1] && t.at >= now - v[2] * 1000).length) }]);
      if (s.startsWith("INSERT INTO rate_limit_events")) { insert(tables.tries, { scope: v[0], key: v[1], at: now }); return answer([]); }

      if (s.startsWith("SELECT 1 FROM users")) { const code = tables.codes.find((c) => c.code_hash === v[0]); if (code) await lock(`user:${code.issued_by}`); return answer([]); }
      if (s.startsWith("UPDATE users")) { const user = tables.users.find((u) => u.id === v[0]); if (user) change(user, { verification_status: v[1] }); return answer(user ? [user] : []); }
      if (s.includes("FROM users")) {
        if (s.includes("FOR UPDATE")) await lock(`user:${v[0]}`);
        return answer(tables.users.filter((u) => u.id === v[0]).map((u) => ({ ...u, ok: u.role === "admin" && u.verification_status !== "suspended" })));
      }

      if (s.includes("FROM resident_verification_codes")) {
        if (s.includes("FOR UPDATE")) await lock(`code:${v[0]}`);
        return answer(tables.codes.filter((c) => c.code_hash === v[0]).map((c) => ({ ...c, expired: c.expires_at.getTime() <= now })));
      }
      if (s.startsWith("UPDATE resident_verification_codes SET used_at")) {
        const code = tables.codes.find((c) => c.id === v[0] && !c.used_at && !c.revoked_at);
        if (code) change(code, { used_at: new Date(now), used_by_user_id: v[1] });
        return answer(code ? [code] : []);
      }

      if (s.startsWith("UPDATE residents SET user_id")) {
        await lock(`resident:${v[0]}`);
        const record = tables.residents.find((r) => r.id === v[0] && r.user_id === null);
        if (record && tables.residents.some((r) => r.user_id === v[1])) throw Object.assign(new Error("duplicate key"), { code: "23505" });
        if (record) change(record, { user_id: v[1] });
        return answer(record ? [{ ...record }] : []);
      }
      if (s.startsWith("UPDATE residents SET verification_status")) return answer([]);
      if (s.startsWith("INSERT INTO residents")) {
        const columns = s.slice(s.indexOf("(") + 1, s.indexOf(")")).split(", ");
        return answer([{ ...insert(tables.residents, { ...blank, ...Object.fromEntries(columns.map((c, i) => [c, v[i]])), masterlist_status: "active", id: nextId++, user_id: null }) }]);
      }
      if (s.includes("FROM residents")) {
        const by = s.includes("WHERE id = $1") ? (r: Row) => r.id === v[0] : s.includes("WHERE user_id = $1") ? (r: Row) => r.user_id === v[0]
          : s.includes("masterlist_status = 'active'") ? (r: Row) => r.masterlist_status === "active" && r.record_source !== "registration" : () => true;
        const find = () => tables.residents.filter(by).sort((a, b) => a.id - b.id);
        if (s.includes("FOR UPDATE")) for (const record of find()) await lock(`resident:${record.id}`);
        return answer(find().map((r) => ({ ...r })));
      }

      if (s.startsWith("INSERT INTO face_verification_logs")) {
        return answer([{ ...insert(tables.logs, { id: nextId++, user_id: v[0], verification_status: v[8], masterlist_match_status: v[9], matched_resident_id: v[10], verification_notes: v[12], created_at: new Date(now) }) }]);
      }
      if (s.startsWith("UPDATE face_verification_logs SET verification_status")) {
        const log = tables.logs.find((l) => l.id === v[0] && l.verification_status === v[1]);
        if (log) change(log, { verification_status: v[2], reviewed_by: v[3], matched_resident_id: v[5] ?? log.matched_resident_id, masterlist_match_status: v[6] ?? log.masterlist_match_status });
        return answer(log ? [{ ...log }] : []);
      }
      if (s.startsWith("UPDATE face_verification_logs SET verification_notes")) { const log = tables.logs.find((l) => l.id === v[0])!; change(log, { verification_notes: `${log.verification_notes} ${v[1]}` }); return answer([log]); }
      if (s.includes("count(*)") && s.includes("FROM face_verification_logs")) return answer([{ n: "0" }]);
      if (s.includes("FROM face_verification_logs")) { if (s.includes("FOR UPDATE")) await lock(`log:${v[0]}`); return answer(tables.logs.filter((l) => l.id === v[0]).map((l) => ({ ...l }))); }

      if (s.includes("FROM verification_review_logs")) return answer([]);
      if (s.startsWith("INSERT INTO registration_submissions")) {
        const [user_id, verification_log_id, submitted_name, first_name, middle_name, last_name, suffix, email, phone_number, birthdate, place_of_birth, gender, house_no, address, purok] = v;
        return answer([insert(tables.submissions, { user_id, verification_log_id, submitted_name, first_name, middle_name, last_name, suffix, email, phone_number, birthdate, place_of_birth, gender, house_no, address, purok })]);
      }
      if (s.includes("FROM registration_submissions")) return answer(tables.submissions.filter((r) => r.verification_log_id === v[0]));

      const other = /^INSERT INTO (\w+)/.exec(s);
      if (other) { const entry = { table: other[1], values: v }; written.push(entry); undo.push(() => written.splice(written.indexOf(entry), 1)); return answer([{ id: nextId++ }]); }
      throw new Error(`The stand-in does not know: ${s.slice(0, 120)}`);
    }
    return { query, release() {}, on() {}, off() {} };
  }

  const blank = { user_id: null, first_name: null, middle_name: null, last_name: null, suffix: null, birthdate: null, purok: "Purok 1", address: "Sample Street", house_no: null, resident_code: null, masterlist_status: "active", record_source: "admin_entry", verification_status: "pending" };
  return {
    tables, written,
    connection,
    addResident: (name: NameFields, extra: Row = {}): Row => { const record = { ...blank, id: nextId++, ...name, ...extra }; tables.residents.push(record); return record; },
    addUser: (extra: Row = {}): Row => { const user = { id: nextId++, name: "Someone", email: `user${nextId}@example.invalid`, role: "resident", verification_status: "pending", auth_version: "1", ...extra }; tables.users.push(user); return user; },
    addCode: (hash: string, resident: Row, issuer: Row, extra: Row = {}): Row => {
      const code = { id: String(nextId++), code_hash: hash, resident_id: resident.id, issued_by: issuer.id, issued_at: new Date(now), expires_at: new Date(now + 14 * DAY), used_at: null, used_by_user_id: null, revoked_at: null, revoked_by: null, ...extra };
      tables.codes.push(code);
      return code;
    },
    audits: (action: string) => written.filter((w) => w.table === "admin_action_audit_logs" && w.values[0] === action).map((w) => JSON.parse(w.values[3] as string)),
    wait: (seconds: number) => { now += seconds * 1000; },
    failOn: (pattern: RegExp | null) => { failOn = pattern; },
    /** Lets withTransaction() and reads outside a transaction use this instead of a real database. */
    async use<T>(work: () => Promise<T>): Promise<T> {
      inUse++;
      Object.assign(pool, { connect: async () => connection(), query: connection().query });
      try { return await work(); } finally { if (--inUse === 0) Object.assign(pool, real); }
    },
  };
}
