import "server-only";
import { readStateDb, slots, validIds } from "./hermes-state-db";

/** sessions.last_read_at per id, in seconds. Missing = never tracked (Hermes treats it as read); a missing column yields an empty map. */
export function sessionReadWatermarks(profile: string, ids: string[]): Map<string, number> {
  if (!validIds(ids)) { return new Map(); }
  return readStateDb(profile, (db) => {
    if (!db.columns("sessions").has("last_read_at")) { return new Map<string, number>(); }
    const rows = db.all(`SELECT id, last_read_at FROM sessions WHERE last_read_at IS NOT NULL AND id IN (${slots(ids)}) LIMIT 200`, ...ids);
    return new Map(rows.map((row): [string, number] => [String(row.id), Number(row.last_read_at)]));
  }, new Map<string, number>());
}

/** Unread = activity after the read watermark; undefined when the chat has no watermark yet. */
export function unreadFrom(watermark: number | undefined, updatedAtMs: number): boolean | undefined {
  return watermark === undefined ? undefined : updatedAtMs / 1000 > watermark;
}

const PREVIEW_CHARS = 140;
/** Last user or assistant message text per session, whitespace collapsed and cut for a one-line sidebar preview. */
export function lastMessagePreviews(profile: string, ids: string[]): Map<string, string> {
  if (!validIds(ids)) { return new Map(); }
  return readStateDb(profile, (db) => {
    const rows = db.all(`SELECT m.session_id AS id, m.content AS content FROM messages m
      JOIN (SELECT session_id, MAX(id) AS id FROM messages WHERE role IN ('user','assistant') AND content IS NOT NULL AND content <> '' AND session_id IN (${slots(ids)}) GROUP BY session_id) last ON last.id = m.id`, ...ids);
    const out = new Map<string, string>();
    for (const row of rows) {
      const text = String(row.content ?? "").replace(/\s+/g, " ").trim();
      if (text) { out.set(String(row.id), text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text); }
    }
    return out;
  }, new Map<string, string>());
}
