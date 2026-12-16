import type { StockFit } from "./relay-price-types";

/**
 * Relay's chat, the pure part: the prompt for one turn, the strict reading of the model's answer, the word marks the
 * page highlights after a change, an email's edit history and the "what Relay read" summary.
 *
 * The model can only propose. Every edit and every new email is checked here (a known draft, a real address, no price
 * it can't back up) and again by relay-talk.ts (the leak guard) before anything is saved. Nothing here sends.
 */

export const SEND_MODES = ["with_reply", "at", "unless_reply", "after_order"] as const;
/** with_reply: goes with Alex's reply. at: at send_at. unless_reply: at send_at unless they write first. after_order: waits for the order. */
export type SendMode = (typeof SEND_MODES)[number];
export type ToKind = "buyer" | "supplier" | "other";

export type TalkRole = "alex" | "relay" | "trace";

/** An earlier copy of a draft. by: who made the change the copy was replaced by. */
export type HistoryEntry = { body: string; at: string; reason: string; by: "relay" | "alex" | "undo" };
export const HISTORY_CAP = 20;

/** The marker a buyer email carries where Relay's price for one stock line goes. relay-price.ts fills it. */
export const priceMarker = (fit: Pick<StockFit, "label" | "key">) => `[BLANK: price for ${fit.label} (ref ${fit.key})]`;
/** True when the body still waits for Relay's price on a stock line. */
export const hasPriceMarker = (body: string) => /\[\s*BLANK\s*:\s*price for [^\]]*\(ref [^)\]]+\)\s*\]/i.test(body);

const money = (m: StockFit["cost"]) => (m ? `${m.currency === "GBP" ? "£" : m.currency === "EUR" ? "€" : "$"}${m.amount.toLocaleString("en-GB", { maximumFractionDigits: 2 })}` : "");

/** The stock lines, with what only Alex may see marked as such. */
export function stockBlock(stock: StockFit[]): string {
  if (!stock.length) return "Stock that fits: none found.";
  const lines = stock.slice(0, 12).map((s) => {
    const facts = [s.kwh != null && `${s.kwh} kWh`, s.year != null && String(s.year), s.soh != null && `state of health ${s.soh}%`].filter(Boolean).join(", ");
    const supplier = [s.supplier.name, s.supplier.country && `(${s.supplier.country})`, s.supplier.email && `<${s.supplier.email}>`].filter(Boolean).join(" ");
    const prices = [s.cost && `cost ${money(s.cost)}`, s.listed && `listed ${money(s.listed)}`].filter(Boolean).join(", ");
    return `- ref ${s.key}: ${s.label}${facts ? `; ${facts}` : ""}. ${s.kind === "marketplace" ? "Marketplace listing" : "Supplier stock"} from ${supplier || "an unnamed supplier"}${prices ? `; ${prices}` : ""}.`;
  });
  return `Stock that fits (internal: a supplier's name, town, address and cost never go in an email to the buyer; the label may):\n${lines.join("\n")}`;
}
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

// ---------- marks ----------

/** A changed span of the new text, [start, end) in characters; removed: the old words it replaced ("" for an insertion).
 * A pure deletion is an empty span (start = end) where the words were. */
export type Mark = { start: number; end: number; removed: string };

const tokenize = (text: string) => text.match(/\s+|[\p{L}\p{N}][\p{L}\p{N}'’.,:%£€$-]*[\p{L}\p{N}%]|[\p{L}\p{N}]|[^\s\p{L}\p{N}]/gu) ?? [];
const LCS_LIMIT = 4_000_000;

/** A word diff: the spans of `after` that changed from `before`, for the page to highlight. */
export function marks(before: string, after: string): Mark[] {
  const a = tokenize(before);
  const b = tokenize(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ma = a.slice(head, a.length - tail);
  const mb = b.slice(head, b.length - tail);
  const offset = b.slice(0, head).join("").length;
  if (!ma.length && !mb.length) return [];
  // Each new token: kept (in both) or changed. Long rewrites skip the table and mark the whole middle.
  const kept: boolean[] = Array.from({ length: mb.length }, () => false);
  const keptOld: boolean[] = Array.from({ length: ma.length }, () => false);
  if (ma.length && mb.length && ma.length * mb.length <= LCS_LIMIT) {
    const n = ma.length, m = mb.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i][j] = ma[i] === mb[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (ma[i] === mb[j]) { kept[j] = true; keptOld[i] = true; i++; j++; }
      else if (table[i + 1][j] >= table[i][j + 1]) i++;
      else j++;
    }
  }
  // Walk both sides in step, collecting each run of changed tokens with the old tokens it replaced.
  const out: Mark[] = [];
  let i = 0, j = 0, at = offset;
  while (i < ma.length || j < mb.length) {
    if (i < ma.length && j < mb.length && keptOld[i] && kept[j]) { at += mb[j].length; i++; j++; continue; }
    let removed = "";
    while (i < ma.length && !keptOld[i]) removed += ma[i++];
    const start = at;
    while (j < mb.length && !kept[j]) at += mb[j++].length;
    if (start === at && !removed) continue;
    // The highlight sits on the words, not on the spaces around them.
    const text = after.slice(start, at);
    const lead = text.length - text.trimStart().length;
    const trail = text.trim() ? text.length - text.trimEnd().length : 0;
    out.push({ start: start + lead, end: at - trail, removed: removed.trim() });
  }
  // A run that is only spaces is no change worth a mark; neighbours split by one space read as one change.
  const merged: Mark[] = [];
  for (const mark of out) {
    const text = after.slice(mark.start, mark.end);
    if (!text.trim() && !mark.removed.trim()) continue;
    const last = merged[merged.length - 1];
    if (last && !after.slice(last.end, mark.start).trim() && mark.start - last.end <= 1) {
      last.removed = [last.removed, mark.removed].filter(Boolean).join(" ");
      last.end = mark.end;
    } else merged.push({ ...mark });
  }
  return merged;
}

export function readHistory(history: unknown): HistoryEntry[] {
  if (!Array.isArray(history)) return [];
  return history.flatMap((h) => {
    const e = obj(h);
    return e && typeof e.body === "string" && typeof e.at === "string"
      ? [{ body: e.body, at: e.at, reason: typeof e.reason === "string" ? e.reason : "", by: e.by === "alex" || e.by === "undo" ? e.by : "relay" } as HistoryEntry] : [];
  });
}

// ---------- what Relay read ----------

export type ReadItem = { key: "emails" | "calls" | "whatsapp" | "deals" | "stock" | "rules" | "files" | "crm"; label: string; count: number | null; text: string };
export type ReadSummary = { line: string; items: ReadItem[] };
