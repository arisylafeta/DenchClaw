import { describe, expect, it } from "vitest";
import { applyLiveStatus, reduceLiveStatus } from "./live-status";
import type { HermesConversation } from "../hermes-conversations";

const row = (id: string, extra: Partial<HermesConversation> = {}) => ({ key: `k-${id}`, kind: "solo", id, profile: "p", title: id, updatedAt: 0, participants: [], working: false, blocked: false, background: false, ...extra }) as HermesConversation;
describe("live status", () => {
  it("applies deltas and replaces state on a full frame", () => {
    let state = reduceLiveStatus(null, { full: true, set: { a: { working: true, blocked: false, background: null } }, clear: [] });
    state = reduceLiveStatus(state, { full: false, set: { b: { working: false, blocked: true, background: null } }, clear: ["a"] });
    expect(Object.keys(state)).toEqual(["b"]);
    expect(Object.keys(reduceLiveStatus(state, { full: true, set: {}, clear: [] }))).toEqual([]);
  });
  it("leaves the listing alone until the stream is live, then treats unmentioned chats as idle", () => {
    const rows = [row("a", { working: true }), row("b")];
    expect(applyLiveStatus(rows, null)).toBe(rows);
    const out = applyLiveStatus(rows, { b: { working: true, blocked: false, background: null } });
    expect(out.map(r => r.working)).toEqual([false, true]);
  });
  it("keeps the listing's background hint for a hosted idle chat and skips ids held by two profiles", () => {
    const rows = [row("a", { background: true }), row("d", { profile: "p", working: true }), row("d", { key: "k-d2", profile: "q", working: true })];
    const out = applyLiveStatus(rows, { a: { working: false, blocked: false, background: null } });
    expect(out[0].background).toBe(true);
    expect([out[1].working, out[2].working]).toEqual([true, true]);
  });
});

import { afterEach, vi } from "vitest";
import { subscribeLiveStatus } from "./live-status";
describe("subscribeLiveStatus", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it("publishes frames, asks for a listing refresh when a chat stops, and falls back to the listing on error", () => {
    vi.useFakeTimers(); vi.stubGlobal("EventSource", class {});
    const listeners: Record<string, (event: { data: string }) => void> = {};
    const source = { addEventListener: (name: string, fn: (event: { data: string }) => void) => { listeners[name] = fn; }, close: vi.fn(), onerror: null as null | (() => void) };
    const states: unknown[] = []; const settled = vi.fn();
    const stop = subscribeLiveStatus({ onState: s => states.push(s), onSettled: settled }, () => source as unknown as EventSource);
    const frame = (value: unknown) => listeners.status({ data: JSON.stringify(value) });
    frame({ full: true, set: { a: { working: true, blocked: false, background: null } }, clear: [] });
    frame({ full: false, set: { a: { working: false, blocked: false, background: null } }, clear: [] });
    vi.advanceTimersByTime(900);
    expect(settled).toHaveBeenCalledTimes(1);
    source.onerror!();
    expect(states.at(-1)).toBeNull();
    stop();
  });
});
