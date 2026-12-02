import "server-only";
import { basename } from "node:path/posix";
import { readStateDb, slots, validIds } from "./hermes-state-db";

// API-server omits cwd. Paths stay inside this read; only leaf labels leave it. Never inspect messages.
const GENERIC = new Set(["root", "home", "workspace", "workspaces", "projects", "tmp", "app", "apps"]);
const LABEL = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,79}$/u;

/** Explicit metadata only, isolated to requested IDs in a discovered profile. */
export async function sessionProjectLabels(profile: string, ids: string[]): Promise<Record<string, string>> {
  if (!validIds(ids)) { return {}; }
  return readStateDb(profile, (db) => {
    const columns = db.columns("sessions");
    const fields = ["git_repo_root", "cwd"].filter((name) => columns.has(name));
    const labels: Record<string, string> = {};
    if (!fields.length) { return labels; }
    const rows = db.all(`SELECT id, ${fields.map((name) => `substr(${name},1,4096) AS ${name}`).join(",")} FROM sessions WHERE id IN (${slots(ids)}) LIMIT 200`, ...ids);
    for (const row of rows) {
      const id = String(row.id);
      if (!ids.includes(id)) { continue; }
      for (const name of fields) {
        const value = row[name];
        if (typeof value !== "string" || !value.startsWith("/") || value.length >= 4096) { continue; }
        const label = basename(value);
        if (GENERIC.has(label.toLowerCase()) || label.startsWith(".")) { continue; }
        if (LABEL.test(label)) { labels[id] = label; break; }
      }
    }
    return labels;
  }, {});
}
