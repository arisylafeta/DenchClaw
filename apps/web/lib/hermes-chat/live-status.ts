import type { HermesConversation } from "../hermes-conversations";

export type LiveStatus = { working: boolean; blocked: boolean; background: boolean | null };
/** `null` until the first full frame: before that the listing's own flags stand. */
export type LiveStatusState = Record<string, LiveStatus>;
export type StatusFrame = { full: boolean; set: LiveStatusState; clear: string[] };

export function reduceLiveStatus(state: LiveStatusState | null, frame: StatusFrame): LiveStatusState {
  const next = frame.full || !state ? {} : { ...state };
  Object.assign(next, frame.set);
  for (const id of frame.clear) { delete next[id]; }
  return next;
}
/** Layer the live flags over the listing. Once the stream is live, a chat it does not mention is idle. */
export function applyLiveStatus(rows: HermesConversation[], live: LiveStatusState | null): HermesConversation[] {
  if (!live) { return rows; }
  const owners = new Map<string, number>();
  for (const row of rows) { if (row.kind === "solo") { owners.set(row.id, (owners.get(row.id) ?? 0) + 1); } }
  return rows.map(row => {
    // The stream is keyed by stored id: an id present in two profiles cannot be attributed, so the listing decides.
    if (row.kind !== "solo" || owners.get(row.id) !== 1) { return row; }
    const status = live[row.id];
    const working = status?.working ?? false, blocked = status?.blocked ?? false;
    const background = working ? false : status?.background ?? (status ? row.background ?? false : false);
    return row.working === working && row.blocked === blocked && row.background === background ? row : { ...row, working, blocked, background };
  });
}
/** Opens the status stream and reconnects with backoff. `onSettled` asks for a listing refresh when a chat stops working, so title, order and background catch up at once. */
export function subscribeLiveStatus(handlers: { onState: (state: LiveStatusState | null) => void; onSettled: () => void }, create: (url: string) => EventSource = url => new EventSource(url)): () => void {
  // Without EventSource (old browsers, test DOMs) the periodic listing remains the only source.
  if (typeof EventSource === "undefined") { return () => {}; }
  let source: EventSource | undefined; let state: LiveStatusState | null = null; let stopped = false; let delay = 1000; let retry: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    if (stopped) { return; }
    source = create("/api/hermes/status");
    source.addEventListener("status", (event) => {
      let frame: StatusFrame; try { frame = JSON.parse((event as MessageEvent).data); } catch { return; }
      delay = 1000;
      const previous = state;
      state = reduceLiveStatus(state, frame);
      if (previous) {
        const stopping = Object.entries(previous).some(([id, old]) => old.working && !state![id]?.working);
        if (stopping) { clearTimeout(settle); settle = setTimeout(handlers.onSettled, 800); }
      }
      handlers.onState(state);
    });
    source.onerror = () => {
      source?.close(); source = undefined;
      // A dropped stream means unknown, not idle: fall back to the listing's flags until it is back.
      state = null; handlers.onState(null);
      retry = setTimeout(connect, delay); delay = Math.min(delay * 2, 30_000);
    };
  };
  connect();
  return () => { stopped = true; clearTimeout(retry); clearTimeout(settle); source?.close(); };
}
