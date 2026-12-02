import "server-only";
import { readStateDb, slots, validIds } from "./hermes-state-db";

/** Hermes touches last_activity_at on every stream chunk and tool heartbeat. */
export const ACTIVE_WINDOW_SECONDS = 120;

export type SessionActivity = "working" | "background";
/**
 * Fresh heartbeats by session id: `working` = the session's own turn, `background` = only its subagents stamped it.
 * Sessions started by a CLI agent run in their own process, so the dashboard gateway's active_list never lists them;
 * their state.db row (not ended, touched within the window) is the only shared signal. Requested IDs only.
 */
export async function recentSessionActivity(profile: string, ids: string[]): Promise<Map<string, SessionActivity>> {
  if (!validIds(ids)) { return new Map(); }
  return readStateDb(profile, (db) => {
    const columns = db.columns("sessions");
    if (!columns.has("ended_at") || !columns.has("last_activity_at")) { return new Map<string, SessionActivity>(); }
    const described = columns.has("last_activity_description");
    const rows = db.all(`SELECT id, ${described ? "last_activity_description" : "NULL"} AS note FROM sessions WHERE ended_at IS NULL AND last_activity_at >= ? AND id IN (${slots(ids)}) LIMIT 200`, Date.now() / 1000 - ACTIVE_WINDOW_SECONDS, ...ids);
    // A background child restamps its parent's row; that is the child's work, not the parent's turn.
    return new Map(rows.filter((row) => ids.includes(String(row.id))).map((row): [string, SessionActivity] => [String(row.id), String(row.note ?? "").startsWith("delegate_task: subagent") ? "background" : "working"]));
  }, new Map<string, SessionActivity>());
}
