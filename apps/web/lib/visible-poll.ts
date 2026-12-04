/**
 * Poll helper for the browser. A poll runs only while the tab is visible, never overlaps itself,
 * runs once when the tab becomes visible again, and backs off while `idle()` says nothing changed.
 * Background tabs and slow servers used to pile up requests and state updates; this keeps them at zero.
 */
export interface VisiblePollOptions {
  /** Delay between runs while the tab is visible. */
  everyMs: number;
  /** Optional slower delay used while this returns true (nothing to watch). */
  idle?: () => boolean;
  idleEveryMs?: number;
  /** A run that has not settled after this long is abandoned so a hung request cannot stop the poll (default 30s). */
  timeoutMs?: number;
  /** Run once immediately (default true). */
  immediate?: boolean;
}

export function startVisiblePoll(run: () => Promise<unknown> | unknown, options: VisiblePollOptions): () => void {
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
  const delay = () => (options.idle?.() ? (options.idleEveryMs ?? options.everyMs) : options.everyMs);
  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(tick, delay());
  };
  const tick = async () => {
    if (stopped) return;
    if (!visible() || inFlight) { schedule(); return; }
    inFlight = true;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve(run()),
        new Promise<void>((resolve) => { giveUp = setTimeout(resolve, options.timeoutMs ?? 30_000); }),
      ]);
    } catch { /* the next tick retries */ } finally { clearTimeout(giveUp); inFlight = false; schedule(); }
  };
  const onVisible = () => { if (visible() && !stopped) { clearTimeout(timer); void tick(); } };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  if (typeof window !== "undefined") window.addEventListener("focus", onVisible);
  if (options.immediate === false) schedule(); else void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    if (typeof window !== "undefined") window.removeEventListener("focus", onVisible);
  };
}
