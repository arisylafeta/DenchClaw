import "server-only";
import { readStateDb, slots, validIds } from "./hermes-state-db";

// API-server _session_response omits display_name/origin_json. Project only names from state.db,
// never load messages or move raw origin/user IDs into Node. The read is read-only and in-process.
const clean = (value: unknown) => typeof value === "string" ? value.split(/\s+/).filter(Boolean).join(" ").slice(0, 200) : "";

/** Only requested IDs in a discovered profile home; missing/old DBs use titles. */
export async function sessionDisplayNames(profile: string, ids: string[]): Promise<Record<string, string>> {
  if (!validIds(ids)) { return {}; }
  return readStateDb(profile, (db) => {
    const rows = db.all(`SELECT id, substr(display_name, 1, 200) AS display,
        CASE WHEN json_valid(origin_json) THEN CASE WHEN json_type(origin_json, '$.chat_name') = 'text'
            THEN substr(json_extract(origin_json, '$.chat_name'), 1, 200) END END AS chat
        FROM sessions WHERE id IN (${slots(ids)})
        AND source IN ('discord','whatsapp','telegram','slack','signal','matrix','mattermost','sms','email') LIMIT 200`, ...ids);
    const names: Record<string, string> = {};
    for (const row of rows) {
      const name = clean(row.display) || clean(row.chat);
      if (name && ids.includes(String(row.id))) { names[String(row.id)] = name; }
    }
    return names;
  }, {});
}
