import "server-only";
import { join } from "node:path";
import { discoverWorkspaces } from "./workspace";

type Row = Record<string, unknown>;
export type StateDb = { all(sql: string, ...params: unknown[]): Row[]; columns(table: string): Set<string> };
type Sqlite = { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => { prepare(sql: string): { all(...p: unknown[]): Row[] }; exec(sql: string): void; close(): void } };
// getBuiltinModule keeps bundlers away from node:sqlite (a prefix-only builtin).
let sqlite: Sqlite | null | undefined;
function driver(): Sqlite | null {
  if (sqlite === undefined) {
    try { sqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as Sqlite ?? null; } catch { sqlite = null; }
  }
  return sqlite;
}
/**
 * Runs `fn` against a profile's Hermes state.db, read-only and in-process. This replaces a python3 subprocess per
 * read (about 50 ms each, far more under load). A missing profile, database or schema yields `fallback`; the
 * database is never created or written.
 */
export function readStateDb<T>(profile: string, fn: (db: StateDb) => T, fallback: T): T {
  const stateDir = discoverWorkspaces().find((item) => item.name === profile)?.stateDir;
  const sqlite = driver();
  if (!stateDir || !sqlite) { return fallback; }
  let db: InstanceType<Sqlite["DatabaseSync"]> | undefined;
  try {
    db = new sqlite.DatabaseSync(join(stateDir, "state.db"), { readOnly: true });
    db.exec("PRAGMA busy_timeout=200; PRAGMA query_only=ON");
    const open = db;
    return fn({
      all: (sql, ...params) => open.prepare(sql).all(...params),
      columns: (table) => new Set(open.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))),
    });
  } catch { return fallback; } finally { try { db?.close(); } catch { /* Already closed. */ } }
}
export const validIds = (ids: string[]) => ids.length > 0 && ids.length <= 200 && ids.every((id) => typeof id === "string" && id.length <= 2000);
export const slots = (ids: unknown[]) => ids.map(() => "?").join(",");
