import "server-only";
import { readStateDb } from "./hermes-state-db";
import { goalFromState, type GoalSnapshot } from "./hermes-chat/goal";

/** The persisted goal of an idle session (Hermes keeps GoalState in state_meta), when no live runtime can answer session.control.read. */
export async function persistedSessionGoal(profile: string, storedId: string): Promise<GoalSnapshot | null> {
  if (!/^[\w.-]{1,200}$/.test(storedId)) { return null; }
  return readStateDb(profile, (db) => {
    const [row] = db.all("SELECT substr(value,1,65536) AS value FROM state_meta WHERE key=?", `goal:${storedId}`);
    return typeof row?.value === "string" && row.value ? goalFromState(JSON.parse(row.value)) : null;
  }, null);
}
