import { getHermesGatewayManager } from "./hermes-gateway/manager";
import { hermesProfiles } from "./hermes-native";
import { ACTIVE_WINDOW_SECONDS } from "./hermes-session-activity";
import { readStateDb } from "./hermes-state-db";

/** Live state of one stored session id. `background` is null when only the dashboard gateway knows (children are not visible from active_list). */
export type LiveStatus = { working: boolean; blocked: boolean; background: boolean | null };
export type StatusMap = Record<string, LiveStatus>;
const RUNNING = new Set(["working", "starting"]);
export const STATUS_TICK_MS = 1000;

/**
 * Status of every live session, shared by all connected clients: the gateway's `active_list` (free, one RPC) for sessions it hosts,
 * plus the state.db heartbeat for sessions run by a CLI agent in their own process. Hosted sessions take the gateway's word only,
 * the same rule the chat listing applies.
 */
export async function readLiveStatus(): Promise<StatusMap> {
  const result: StatusMap = {};
  const active = await getHermesGatewayManager().call("session.active_list", {});
  const hosted = new Set<string>();
  for (const live of active.sessions) {
    const id = live.session_key; if (!id) { continue; }
    hosted.add(id);
    result[id] = { working: RUNNING.has(live.status) || result[id]?.working === true, blocked: live.status === "waiting" || result[id]?.blocked === true, background: null };
  }
  const since = Date.now() / 1000 - ACTIVE_WINDOW_SECONDS;
  for (const profile of hermesProfiles()) {
    const rows = readStateDb(profile, (db) => {
      const columns = db.columns("sessions");
      if (!columns.has("ended_at") || !columns.has("last_activity_at")) { return []; }
      return db.all(`SELECT id, ${columns.has("last_activity_description") ? "last_activity_description" : "NULL"} AS note FROM sessions WHERE ended_at IS NULL AND last_activity_at >= ? LIMIT 500`, since);
    }, []);
    for (const row of rows) {
      const id = String(row.id); if (hosted.has(id)) { continue; }
      const background = String(row.note ?? "").startsWith("delegate_task: subagent");
      result[id] = { working: !background, blocked: false, background };
    }
  }
  return result;
}

export type StatusDelta = { full: boolean; set: StatusMap; clear: string[] };
type Listener = { deliver: (delta: StatusDelta) => void; seen: StatusMap | null };
const same = (a?: LiveStatus, b?: LiveStatus) => a?.working === b?.working && a?.blocked === b?.blocked && a?.background === b?.background;

class StatusHub {
  private readonly listeners = new Set<Listener>();
  private timer?: ReturnType<typeof setInterval>;
  private last: StatusMap | null = null;
  private busy = false;
  subscribe(deliver: (delta: StatusDelta) => void): () => void {
    const listener: Listener = { deliver, seen: null };
    this.listeners.add(listener);
    if (this.last) { this.send(listener, this.last); }
    if (!this.timer) { this.timer = setInterval(() => void this.tick(), STATUS_TICK_MS); this.timer.unref?.(); void this.tick(); }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && this.timer) { clearInterval(this.timer); this.timer = undefined; this.last = null; }
    };
  }
  private send(listener: Listener, current: StatusMap) {
    const seen = listener.seen;
    const set: StatusMap = {}; const clear: string[] = [];
    for (const [id, status] of Object.entries(current)) { if (!seen || !same(seen[id], status)) { set[id] = status; } }
    if (seen) { for (const id of Object.keys(seen)) { if (!current[id]) { clear.push(id); } } }
    listener.seen = current;
    if (!seen || Object.keys(set).length || clear.length) { listener.deliver({ full: !seen, set, clear }); }
  }
  private async tick() {
    if (this.busy) { return; }
    this.busy = true;
    try {
      const current = await readLiveStatus();
      this.last = current;
      for (const listener of this.listeners) { try { this.send(listener, current); } catch { /* One broken client must not stop the feed. */ } }
    } catch { /* Unknown status is not idle: send nothing and keep the last known state. */ }
    finally { this.busy = false; }
  }
}
const holder = globalThis as typeof globalThis & { __hermesStatusHub?: StatusHub };
export const statusHub = () => holder.__hermesStatusHub ??= new StatusHub();
