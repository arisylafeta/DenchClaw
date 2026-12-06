"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ov from "../bulk-trades/bulk-overview.module.css";
import css from "./demand.module.css";
import type { MatchCheck, SavedMatch, Want, WantLane } from "@/lib/crm-postgres/demand-tracker";

type LaneFilter = WantLane | "all";
type Check = { phase: "saved" | "checking" | "done"; data: MatchCheck | null; error: string | null };

const LANES: [LaneFilter, string][] = [["all", "All"], ["one_off", "One-off"], ["bulk", "Bulk"]];

/** Whole days since an ISO date, by London's calendar day. */
export function daysSince(iso: string | null, today = new Date()): number | null {
  if (!iso) return null;
  const then = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  const now = Date.parse(`${today.toISOString().slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(then) ? Math.max(0, Math.round((now - then) / 864e5)) : null;
}

/** "3 d", "today", or "on them" for a want we have answered. */
export function waitingLabel(want: Want, today = new Date()): { text: string; late: boolean } {
  if (want.waiting_on === "them") return { text: "on them", late: false };
  const days = daysSince(want.waiting_since ?? want.asked_on, today);
  if (days == null) return { text: "–", late: false };
  return { text: days === 0 ? "today" : `${days} d`, late: want.waiting_on === "us" && days >= 1 };
}

/** "how long ago" for a check time. */
export function agoLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return "Not checked yet";
  const minutes = Math.round((now - Date.parse(iso)) / 60000);
  if (!Number.isFinite(minutes)) return "Not checked yet";
  if (minutes < 2) return "Checked just now";
  if (minutes < 90) return `Last checked ${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `Last checked ${hours} hours ago`;
  return `Last checked ${Math.round(hours / 24)} days ago`;
}

function stageClass(stage: string): string {
  if (stage === "New") return css.chipNew;
  if (stage === "Quoted" || stage === "Offered" || stage === "Negotiating") return css.chipQuoted;
  if (stage === "Won" || stage === "Paid" || stage === "Delivered") return css.chipWon;
  if (stage === "Lost") return css.chipLost;
  return "";
}

function matchSummary(want: Want): { dot: string; text: string } {
  const { live, covers, needed } = want.matches;
  if (!want.checked_at && live === 0) return { dot: css.dotUnknown, text: "Not checked yet" };
  if (live === 0) return { dot: css.dotNone, text: "No match yet" };
  const cover = covers != null && needed ? ` · covers ${Math.min(covers, needed)} of ${needed}` : "";
  return { dot: css.dotGood, text: `${live}${cover}` };
}

function statusLabel(m: SavedMatch): string {
  if (m.status === "gone") return "No longer found";
  return m.status === "suggested" ? "Suggested" : m.status[0].toUpperCase() + m.status.slice(1);
}

export function DemandView() {
  const [wants, setWants] = useState<Want[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lane, setLane] = useState<LaneFilter>("all");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const active = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/demand?lane=all", { cache: "no-store" });
      const body = await res.json() as { wants?: Want[]; error?: string };
      if (!res.ok || !body.wants) throw new Error(body.error ?? "Could not load demand.");
      setWants(body.wants);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load demand.");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Opening a want shows its saved matches at once, then runs a fresh check and updates them in place.
  const openWant = useCallback(async (want: Want) => {
    if (open === want.id) { setOpen(null); active.current = null; return; }
    setOpen(want.id);
    active.current = want.id;
    const set = (patch: Partial<Check>) => setChecks((prev) => {
      const base: Check = prev[want.id] ?? { phase: "saved", data: null, error: null };
      return { ...prev, [want.id]: { ...base, ...patch } };
    });
    set({ phase: "checking", error: null });
    try {
      const saved = await fetch(`/api/demand/${encodeURIComponent(want.id)}/matches`, { cache: "no-store" });
      if (saved.ok) set({ data: await saved.json() as MatchCheck });
      const fresh = await fetch(`/api/demand/${encodeURIComponent(want.id)}/matches`, { method: "POST" });
      const body = await fresh.json() as MatchCheck & { error?: string };
      if (!fresh.ok) throw new Error(body.error ?? "The check failed.");
      set({ phase: "done", data: body });
      if (active.current === want.id) void load();
    } catch (err) {
      set({ phase: "done", error: err instanceof Error ? err.message : "The check failed. Try again." });
    }
  }, [open, load]);

  const copyForClaude = useCallback(async (want: Want) => {
    const text = `${want.ref ?? want.id}: draft a reply to ${want.buyer ?? "this buyer"} with the best matches`;
    try { await navigator.clipboard.writeText(text); setCopied(want.id); setTimeout(() => setCopied(null), 2000); }
    catch { window.prompt?.("Copy this into Claude", text); }
  }, []);

  const counts = useMemo(() => ({
    all: wants.length,
    one_off: wants.filter((w) => w.lane === "one_off").length,
    bulk: wants.filter((w) => w.lane === "bulk").length,
    late: wants.filter((w) => waitingLabel(w).late).length,
  }), [wants]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return wants.filter((w) => (lane === "all" || w.lane === lane) &&
      words.every((word) => `${w.ref ?? ""} ${w.buyer ?? ""} ${w.email ?? ""} ${w.wants}`.toLowerCase().includes(word)));
  }, [wants, lane, query]);

  return (
    <div className={ov.page}>
      <div className={ov.inner}>
        <div className={ov.header}>
          <div className={ov.titleRow}>
            <h1 className={ov.title}>Demand</h1>
          </div>
          <p className={`${ov.sub}`} style={{ margin: 0 }}>Every buyer want, one-off and bulk, with what we matched. Replies are drafted in Relay; nothing sends from here.</p>
        </div>

        <div className={ov.strip}>
          <div className={ov.stat}><strong style={{ fontSize: 22, color: counts.late ? "var(--ov-red)" : undefined }}>{counts.late}</strong><span className={ov.sub}>waiting on us, a day or more</span></div>
          <div className={ov.stat}><strong style={{ fontSize: 22 }}>{counts.all}</strong><span className={ov.sub}>open wants</span></div>
          <div className={ov.stat}><strong style={{ fontSize: 22 }}>{counts.one_off}</strong><span className={ov.sub}>one-off</span></div>
          <div className={ov.stat}><strong style={{ fontSize: 22 }}>{counts.bulk}</strong><span className={ov.sub}>bulk</span></div>
        </div>

        <div className={ov.tools}>
          <div className={css.lanes} role="group" aria-label="Lane">
            {LANES.map(([key, label]) => (
              <button key={key} type="button" aria-pressed={lane === key} className={`${css.lane} ${lane === key ? css.laneOn : ""}`}
                onClick={() => setLane(key)}>
                {label} <span className={ov.muted}>{key === "all" ? counts.all : counts[key]}</span>
              </button>
            ))}
          </div>
          <label className={ov.search} htmlFor="demand-search">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
            <input id="demand-search" type="search" placeholder="Code, buyer or battery" value={query} onChange={(e) => setQuery(e.target.value)}
              style={{ border: 0, outline: "none", font: "inherit", background: "transparent", width: "100%" }} />
          </label>
        </div>

        {error && <p className={ov.error} role="alert">{error}</p>}

        <div className={ov.card}>
          <div className={css.scroll}>
            <table className={css.table}>
              <colgroup>
                <col style={{ width: 76 }} /><col style={{ width: "18%" }} /><col /><col style={{ width: 196 }} />
                <col style={{ width: 76 }} /><col style={{ width: 72 }} /><col style={{ width: 140 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>Ref</th><th>Buyer</th><th>Wants</th>
                  <th>Matches</th><th>Stage</th><th>Waiting</th><th><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {!loaded && <tr><td colSpan={7} className={ov.empty}>Loading demand…</td></tr>}
                {loaded && shown.length === 0 && <tr><td colSpan={7} className={ov.empty}>No open wants here.</td></tr>}
                {shown.map((want) => {
                  const isOpen = open === want.id;
                  const wait = waitingLabel(want);
                  const summary = matchSummary(want);
                  const check = checks[want.id];
                  return (
                    <Fragment key={want.id}>
                      <tr className={isOpen ? css.open : undefined}>
                        <td><span className={css.ref}>{want.ref ?? "–"}</span></td>
                        <td>
                          <button type="button" className={css.rowBtn} onClick={() => void openWant(want)} aria-expanded={isOpen}>
                            <span className={`${css.buyer} ${css.clamp2}`}>{want.buyer ?? want.email ?? "Unknown buyer"}</span>
                            <span className={`${css.sub} ${css.clamp2}`}>{[want.location, want.lane === "one_off" ? "one-off" : "bulk", want.source].filter(Boolean).join(" · ")}</span>
                          </button>
                        </td>
                        <td>
                          <span className={css.clamp2} title={want.wants}>{want.wants}</span>
                          <span className={`${css.sub} ${css.clamp2} ${css.num} ${css.qty}`} title={want.quantity ?? undefined}>
                            {[want.quantity ? `Qty ${want.quantity}` : "Qty not stated", want.budget ? `budget ${want.budget}` : null].filter(Boolean).join(" · ")}
                          </span>
                        </td>
                        <td>
                          <button type="button" className={css.matchBtn} onClick={() => void openWant(want)} aria-expanded={isOpen}>
                            <span className={`${css.dot} ${summary.dot}`} aria-hidden />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{summary.text}</span>
                            <span aria-hidden className={css.calm}>{isOpen ? "▾" : "▸"}</span>
                          </button>
                        </td>
                        <td><span className={`${css.chip} ${stageClass(want.stage)}`}>{want.stage}</span></td>
                        <td className={`${css.nowrap} ${wait.late ? css.late : css.calm}`}>{wait.text}</td>
                        <td className={css.nowrap} style={{ textAlign: "right" }}>
                          <button type="button" className={ov.btn} onClick={() => void copyForClaude(want)}
                            title="Copies a line to paste into Claude, which drafts the reply in Relay">
                            {copied === want.id ? "Copied" : "Draft in Claude"}
                          </button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className={css.open}>
                          <td colSpan={7}>
                            <div className={css.panel}>
                              <div className={css.panelHead}>
                                <span className={css.sub}>Matches for {want.ref ?? want.id}</span>
                                {check?.phase === "checking"
                                  ? (
                                    <span role="status" className={css.checking}>
                                      <svg className={css.spin} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden><path d="M21 12a9 9 0 1 1-9-9" /></svg>
                                      Checking for new matches… these may change
                                    </span>
                                  )
                                  : (
                                    <span role="status" className={css.sub}>
                                      {check?.error ?? (check?.data
                                        ? `${agoLabel(check.data.checked_at)}${check.phase === "done" ? ` · ${check.data.added} new, ${check.data.gone} gone` : ""}`
                                        : "")}
                                    </span>
                                  )}
                              </div>
                              {check?.data && check.data.matches.length > 0 ? (
                                <table className={`${css.inner} ${check.phase === "checking" ? css.dim : ""}`}>
                                  <thead><tr><th>Item</th><th>Where</th><th>Why it fits</th><th>Covers</th><th>Price</th><th>Status</th></tr></thead>
                                  <tbody>
                                    {check.data.matches.map((m) => (
                                      <tr key={m.key} className={m.status === "gone" ? css.gone : undefined}>
                                        <td>{m.label}{m.is_new && <span className={css.newTag}>New</span>}</td>
                                        <td>{m.detail ?? "–"}</td>
                                        <td>{m.fit ?? "–"}</td>
                                        <td className={css.nowrap}>{m.covers != null && m.needed ? `${Math.min(m.covers, m.needed)} of ${m.needed}` : m.covers ?? "–"}</td>
                                        <td className={css.nowrap}>{m.price ?? "Not priced"}</td>
                                        <td className={css.nowrap}>{statusLabel(m)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              ) : (
                                check?.phase !== "checking" && !check?.error && <p className={css.foot}>No match yet. Sorcerer will keep looking as new stock arrives.</p>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <p className={css.foot}>Open a want to see its saved matches; a fresh check then runs and updates them. A bulk want that becomes a deal also shows in Bulk Trades, as the same record.</p>
      </div>
    </div>
  );
}
