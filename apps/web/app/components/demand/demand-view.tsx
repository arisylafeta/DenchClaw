"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ov from "../bulk-trades/bulk-overview.module.css";
import css from "./demand.module.css";
import type { MatchCheck, SavedMatch, Want } from "@/lib/crm-postgres/demand-tracker";
import { SourceNote } from "./source-note";
import {
  PERSONA_LABEL, REPEAT_UNCONFIRMED, SIZE_LABEL, confirmedState, defaultOwner, filterLines, formatDay, groupByRequest, headerParts, londonDay, matchesQuery, outcomeLabel, quantityLabel, reasonLabel,
  sortGroups, type DemandLine, type DemandView as View, type RequestGroup,
} from "@/lib/demand-screen";

type Check = { phase: "saved" | "checking" | "done"; data: MatchCheck | null; error: string | null };

const VIEWS: [View, string][] = [["open", "Open"], ["repeat", "Repeat"], ["history", "History"]];
const EMPTY: Record<View, string> = {
  open: "No open requests here.",
  repeat: "No standing demand yet. A line becomes Repeat once the buyer's own words say so.",
  history: "Nothing filled or closed yet.",
};
const COLUMNS: Record<View, number> = { open: 8, repeat: 8, history: 7 };

/** Whole days since an ISO date, by London's calendar day. */
export function daysSince(iso: string | null, today = new Date()): number | null {
  if (!iso) return null;
  const then = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  const now = Date.parse(`${londonDay(today)}T00:00:00Z`);
  return Number.isFinite(then) ? Math.max(0, Math.round((now - then) / 864e5)) : null;
}

/** "3 d", "today", or "on them" for a want we have answered. */
export function waitingLabel(want: Pick<Want, "waiting_on" | "waiting_since" | "asked_on">, today = new Date()): { text: string; late: boolean } {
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

function matchSummary(want: Pick<DemandLine, "matches" | "checked_at">): { dot: string; text: string } {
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

/** A line under a request header that already shows its source need not repeat it. */
const sameSource = (a: DemandLine, b: DemandLine) =>
  a.source === b.source && a.evidence_url === b.evidence_url && a.basis === b.basis && a.evidence_quote === b.evidence_quote;

/** An email address as a buyer name stays on one line with an ellipsis; words wrap as before. */
const nameClass = (name: string | null) => (name?.includes("@") ? css.oneLine : css.clamp2);

type Loaded = Partial<Record<View, DemandLine[]>>;
const ALL = "all";

export function DemandView() {
  const [data, setData] = useState<Loaded>({});
  const [me, setMe] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("open");
  const [owner, setOwner] = useState<string | null>(null);
  const [persona, setPersona] = useState(ALL);
  const [size, setSize] = useState(ALL);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const active = useRef<string | null>(null);

  // The first load takes all three views in one call. After a match check only the checked line's view is read again.
  const load = useCallback(async (only?: View) => {
    try {
      const res = await fetch(`/api/demand?view=${only ?? "all"}`, { cache: "no-store" });
      const body = await res.json() as Partial<Record<View, DemandLine[]>> & { lines?: DemandLine[]; me?: string | null; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not load demand.");
      const fresh = only ? { [only]: body.lines } : { open: body.open, repeat: body.repeat, history: body.history };
      if (Object.values(fresh).some((lines) => !lines)) throw new Error("Could not load demand.");
      setData((prev) => ({ ...prev, ...fresh }));
      setMe(body.me ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load demand.");
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Opening a line shows its saved matches at once. An open line then gets a fresh check that updates them in place;
  // a closed line is not re-matched, so History only reads.
  const openLine = useCallback(async (line: DemandLine) => {
    if (open === line.id) { setOpen(null); active.current = null; return; }
    setOpen(line.id);
    active.current = line.id;
    const set = (patch: Partial<Check>) => setChecks((prev) => {
      const base: Check = prev[line.id] ?? { phase: "saved", data: null, error: null };
      return { ...prev, [line.id]: { ...base, ...patch } };
    });
    const fresh = line.status === "open";
    set({ phase: fresh ? "checking" : "saved", error: null });
    try {
      const saved = await fetch(`/api/demand/${encodeURIComponent(line.id)}/matches`, { cache: "no-store" });
      if (saved.ok) set({ data: await saved.json() as MatchCheck });
      if (!fresh) { set({ phase: "done" }); return; }
      const res = await fetch(`/api/demand/${encodeURIComponent(line.id)}/matches`, { method: "POST" });
      const body = await res.json() as MatchCheck & { error?: string };
      if (!res.ok) throw new Error(body.error ?? "The check failed.");
      set({ phase: "done", data: body });
      if (active.current === line.id) void load(line.standing ? "repeat" : "open");
    } catch (err) {
      set({ phase: "done", error: err instanceof Error ? err.message : "The check failed. Try again." });
    }
  }, [open, load]);

  const copyForClaude = useCallback(async (line: DemandLine) => {
    const text = `${line.ref ?? line.id}: draft a reply to ${line.buyer ?? "this buyer"} with the best matches`;
    try { await navigator.clipboard.writeText(text); setCopied(line.id); setTimeout(() => setCopied(null), 2000); }
    catch { window.prompt?.("Copy this into Claude", text); }
  }, []);

  // Each tab counts what its own table shows: the owner filter starts on me for Open and Repeat and on everyone for
  // History (most closed lines have no owner), and a person's pick applies to every tab. Persona, size and search apply
  // to all three, so a count is what you see when you open that tab, and the cards count the open lines.
  const ownerFor = (v: View) => owner ?? defaultOwner(v, me);
  const ownerNow = ownerFor(view);
  const visible = useMemo(() => {
    const through = (v: View) =>
      filterLines(data[v] ?? [], { owner: owner ?? defaultOwner(v, me), persona, size }).filter((l) => matchesQuery(l, query));
    return { open: through("open"), repeat: through("repeat"), history: through("history") };
  }, [data, owner, me, persona, size, query]);
  const personas = useMemo(
    () => [...new Set([...(data.open ?? []), ...(data.repeat ?? []), ...(data.history ?? [])].map((l) => l.persona ?? "none"))].sort(), [data]);

  const groups = useMemo(() => sortGroups(groupByRequest(visible.open)), [visible.open]);
  const repeat = visible.repeat;
  const history = visible.history;

  const counts = {
    open: visible.open.length, repeat: repeat.length, history: history.length,
    late: visible.open.filter((l) => waitingLabel(l).late).length,
    requests: groups.length,
    lines: visible.open.length,
  };
  const shownCount = counts[view];
  const empty = loaded && shownCount === 0;

  const renderPanel = (line: DemandLine) => {
    const check = checks[line.id];
    return (
      <tr className={css.open} key={`${line.id}-panel`}>
        <td colSpan={COLUMNS[view]}>
          <div className={css.panel}>
            <div className={css.panelHead}>
              <span className={css.sub}>Matches for {line.ref ?? line.id}</span>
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
                      ? `${agoLabel(check.data.checked_at)}${line.status === "open" && check.phase === "done" ? ` · ${check.data.added} new, ${check.data.gone} gone` : ""}`
                      : "")}
                  </span>
                )}
            </div>
            {line.evidence_quote && <p className={css.foot}>&ldquo;{line.evidence_quote}&rdquo;</p>}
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
              check?.phase !== "checking" && !check?.error && <p className={css.foot}>{line.status === "open" ? "No match yet. Sorcerer will keep looking as new stock arrives." : "No saved matches."}</p>
            )}
          </div>
        </td>
      </tr>
    );
  };

  const lineCells = (line: DemandLine, opts: { grouped: boolean; header?: (string | null)[]; sameSource?: boolean }) => {
    const isOpen = open === line.id;
    const wait = waitingLabel(line);
    const summary = matchSummary(line);
    return (
      <>
        <td><span className={css.ref}>{line.ref ?? "–"}</span></td>
        <td>
          <button type="button" className={css.rowBtn} onClick={() => void openLine(line)} aria-expanded={isOpen}>
            <span className={`${css.buyer} ${opts.grouped ? css.calm : ""} ${nameClass(opts.grouped ? null : line.buyer ?? line.email)}`} title={opts.grouped ? undefined : line.buyer ?? line.email ?? undefined}>
              {opts.grouped ? `Line ${line.line_no ?? ""}`.trim() : line.buyer ?? line.email ?? "Unknown buyer"}
            </span>
            <span className={`${css.sub} ${css.clamp2}`}>{[opts.grouped ? null : line.location, line.owner].filter(Boolean).join(" · ")}</span>
          </button>
        </td>
        <td>
          <span className={css.clamp2} title={line.wants}>{line.wants}</span>
          <span className={`${css.sub} ${css.clamp2} ${css.num} ${css.qty}`} title={line.quantity ?? undefined}>
            {[quantityLabel(line, opts.grouped ? opts.header : []), line.ceiling ? `ceiling ${line.ceiling}` : null].filter(Boolean).join(" · ")}
          </span>
          {!opts.sameSource && <SourceNote line={line} />}
        </td>
        <td><span className={css.chip}>{SIZE_LABEL[line.size]}</span></td>
        <td>
          <button type="button" className={css.matchBtn} onClick={() => void openLine(line)} aria-expanded={isOpen}>
            <span className={`${css.dot} ${summary.dot}`} aria-hidden />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{summary.text}</span>
            <span aria-hidden className={css.calm}>{isOpen ? "▾" : "▸"}</span>
          </button>
        </td>
        <td><span className={`${css.chip} ${stageClass(line.stage)}`}>{line.stage}</span></td>
        <td className={`${css.nowrap} ${wait.late ? css.late : css.calm}`}>{wait.text}</td>
        <td className={css.nowrap} style={{ textAlign: "right" }}>
          <button type="button" className={ov.btn} onClick={() => void copyForClaude(line)}
            title="Copies a line to paste into Claude, which drafts the reply in Relay">
            {copied === line.id ? "Copied" : "Draft in Claude"}
          </button>
        </td>
      </>
    );
  };

  const groupHead = (group: RequestGroup) => (
    <tr key={`${group.key}-head`} className={css.groupHead}>
      <td><span className={css.ref}>{group.ref ?? "–"}</span></td>
      <td><span className={`${css.buyer} ${nameClass(group.buyer)}`} title={group.buyer ?? undefined}>{group.buyer ?? "Unknown buyer"}</span><span className={css.sub}>{group.owner}</span></td>
      <td colSpan={6}>
        <span className={css.clamp2} title={[group.total_quantity, group.batch_rule, group.price_rule].filter(Boolean).join(" · ")}>
          {[group.total_quantity, group.batch_rule, group.price_rule].filter(Boolean).join(" · ") || "No total stated"}
        </span>
        <span className={`${css.sub} ${css.qty}`}>{group.lines.length} lines</span>
        <SourceNote line={group.lines[0]} />
      </td>
    </tr>
  );

  return (
    <div className={ov.page}>
      <div className={ov.inner}>
        <div className={ov.header}>
          <div className={ov.titleRow}>
            <h1 className={ov.title}>Demand</h1>
          </div>
        </div>

        {view === "open" && (
          <div className={ov.strip}>
            <div className={ov.stat}><strong style={{ fontSize: 22, color: counts.late ? "var(--ov-red)" : undefined }}>{counts.late}</strong><span className={ov.sub}>waiting on us, a day or more</span></div>
            <div className={ov.stat}><strong style={{ fontSize: 22 }}>{counts.requests}</strong><span className={ov.sub}>open requests</span></div>
            <div className={ov.stat}><strong style={{ fontSize: 22 }}>{counts.lines}</strong><span className={ov.sub}>open lines</span></div>
          </div>
        )}

        <div className={ov.tools}>
          <div className={css.lanes} role="group" aria-label="View">
            {VIEWS.map(([key, label]) => (
              <button key={key} type="button" aria-pressed={view === key} className={`${css.lane} ${view === key ? css.laneOn : ""}`}
                onClick={() => { setView(key); setOpen(null); }}>
                {label} <span className={ov.muted}>{counts[key]}</span>
              </button>
            ))}
          </div>
          <select aria-label="Owner" className={css.select} value={ownerNow} onChange={(e) => setOwner(e.target.value)}>
                <option value={ALL}>All owners</option>
                {["Alex", "Ari", "Sean"].map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
              <select aria-label="Persona" className={css.select} value={persona} onChange={(e) => setPersona(e.target.value)}>
                <option value={ALL}>All personas</option>
                {personas.map((p) => <option key={p} value={p}>{p === "none" ? "No persona" : PERSONA_LABEL[p] ?? p}</option>)}
              </select>
              <select aria-label="Size" className={css.select} value={size} onChange={(e) => setSize(e.target.value)}>
                <option value={ALL}>All sizes</option>
                {Object.entries(SIZE_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </select>
          <label className={ov.search} htmlFor="demand-search">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
            <input id="demand-search" type="search" placeholder={view === "history" ? "Product, buyer or code" : "Code, buyer or battery"} value={query} onChange={(e) => setQuery(e.target.value)}
              style={{ border: 0, outline: "none", font: "inherit", background: "transparent", width: "100%" }} />
          </label>
        </div>

        {error && <p className={ov.error} role="alert">{error}</p>}

        <div className={ov.card}>
          <div className={css.scroll}>
            <table className={css.table}>
              {view === "open" && (
                <colgroup>
                  <col style={{ width: 76 }} /><col style={{ width: "16%" }} /><col /><col style={{ width: 76 }} /><col style={{ width: 196 }} />
                  <col style={{ width: 90 }} /><col style={{ width: 72 }} /><col style={{ width: 140 }} />
                </colgroup>
              )}
              {view === "repeat" && (
                <colgroup>
                  <col style={{ width: 76 }} /><col style={{ width: "16%" }} /><col /><col style={{ width: 130 }} /><col style={{ width: 120 }} />
                  <col style={{ width: 120 }} /><col style={{ width: 100 }} /><col style={{ width: 60 }} />
                </colgroup>
              )}
              {view === "history" && (
                <colgroup>
                  <col style={{ width: 76 }} /><col style={{ width: "18%" }} /><col /><col style={{ width: 110 }} /><col style={{ width: 170 }} />
                  <col style={{ width: 110 }} /><col style={{ width: 110 }} />
                </colgroup>
              )}
              <thead>
                <tr>
                  {view === "open" && <><th>Ref</th><th>Buyer</th><th>Wants</th><th>Size</th><th>Matches</th><th>Stage</th><th>Waiting</th><th><span className="sr-only">Actions</span></th></>}
                  {view === "repeat" && <><th>Ref</th><th>Buyer</th><th>Wants</th><th>Volume</th><th>Price ceiling</th><th>Last confirmed</th><th>Last offered</th><th>Fills</th></>}
                  {view === "history" && <><th>Ref</th><th>Buyer</th><th>Wants</th><th>Outcome</th><th>Reason</th><th>Asked</th><th>Closed</th></>}
                </tr>
              </thead>
              <tbody>
                {!loaded && <tr><td colSpan={COLUMNS[view]} className={ov.empty}>Loading demand…</td></tr>}
                {empty && <tr><td colSpan={COLUMNS[view]} className={ov.empty}>{query.trim() ? "Nothing matches that." : EMPTY[view]}</td></tr>}

                {view === "open" && groups.map((group) => {
                  const grouped = group.lines.length > 1;
                  return (
                    <Fragment key={group.key}>
                      {grouped && groupHead(group)}
                      {group.lines.map((line) => (
                        <Fragment key={line.id}>
                          <tr className={`${open === line.id ? css.open : ""} ${grouped ? css.inGroup : ""}`}>{lineCells(line, { grouped, header: headerParts(group), sameSource: grouped && sameSource(line, group.lines[0]) })}</tr>
                          {open === line.id && renderPanel(line)}
                        </Fragment>
                      ))}
                    </Fragment>
                  );
                })}

                {view === "repeat" && repeat.map((line) => {
                  const confirmed = confirmedState(line);
                  return (
                    <Fragment key={line.id}>
                      <tr className={open === line.id ? css.open : undefined}>
                        <td><span className={css.ref}>{line.ref ?? "–"}</span></td>
                        <td>
                          <button type="button" className={css.rowBtn} onClick={() => void openLine(line)} aria-expanded={open === line.id}>
                            <span className={`${css.buyer} ${nameClass(line.buyer)}`} title={line.buyer ?? undefined}>{line.buyer ?? "Unknown buyer"}</span>
                            <span className={`${css.sub} ${css.clamp2}`}>{[line.owner, line.persona ? PERSONA_LABEL[line.persona] ?? line.persona : null].filter(Boolean).join(" · ")}</span>
                          </button>
                        </td>
                        <td>
                          <span className={css.clamp2} title={line.wants}>{line.wants}</span>
                          {confirmed.review && <span className={`${css.sub} ${css.qty}`} title="Asked for regularly, but no one has confirmed it as Repeat yet">{REPEAT_UNCONFIRMED}</span>}
                          <SourceNote line={line} />
                        </td>
                        <td className={css.num}>{line.volume ?? "–"}</td>
                        <td className={css.num}>{line.ceiling ?? "–"}</td>
                        <td className={`${css.nowrap} ${css.num} ${confirmed.stale ? css.amber : ""}`} title={confirmed.stale ? "Not confirmed for 3 months" : undefined}>{confirmed.text}</td>
                        <td className={`${css.nowrap} ${css.num} ${css.calm}`}>{formatDay(line.last_offered_on) || "Never"}</td>
                        <td className={css.num}>{line.deals_paid}</td>
                      </tr>
                      {open === line.id && renderPanel(line)}
                    </Fragment>
                  );
                })}

                {view === "history" && history.map((line) => (
                  <Fragment key={line.id}>
                    <tr className={open === line.id ? css.open : undefined}>
                      <td><span className={css.ref}>{line.ref ?? "–"}</span></td>
                      <td>
                        <button type="button" className={css.rowBtn} onClick={() => void openLine(line)} aria-expanded={open === line.id}>
                          <span className={`${css.buyer} ${nameClass(line.buyer ?? line.email)}`} title={line.buyer ?? line.email ?? undefined}>{line.buyer ?? line.email ?? "Unknown buyer"}</span>
                          <span className={`${css.sub} ${css.clamp2}`}>{line.owner}</span>
                        </button>
                      </td>
                      <td><span className={css.clamp2} title={line.wants}>{line.wants}</span><SourceNote line={line} /></td>
                      <td><span className={`${css.chip} ${line.status === "filled" ? css.chipWon : ""}`}>{outcomeLabel(line)}</span></td>
                      <td className={css.calm}>{reasonLabel(line.status_reason) || "–"}</td>
                      <td className={`${css.nowrap} ${css.num} ${css.calm}`}>{formatDay(line.asked_on) || "–"}</td>
                      <td className={`${css.nowrap} ${css.num} ${css.calm}`}>{formatDay(line.closed_on) || "–"}</td>
                    </tr>
                    {open === line.id && renderPanel(line)}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <p className={css.foot}>Open a line to see its saved matches; an open line is then checked again and updated. A bulk request that becomes a deal also shows in Bulk Trades, as the same record.</p>
      </div>
    </div>
  );
}
