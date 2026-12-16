import type { PriceFill, StockFit } from "./relay-price-types";
import { SEND_MODES, type SendMode, type ToKind } from "./relay-talk-core";
import type { KnownCost } from "./relay-linked-core";
import type { LinkedThread } from "./relay-linked";

/**
 * The pure part of Relay behind Alex's Claude chat (relay-desk.ts): the read-only SQL guard for crm_query, the email as
 * relay_email returns it, and the strict reading of each tool's arguments. Nothing here writes or sends.
 */

// ---------- crm_query ----------

export const SQL_ROW_CAP = 200;
export const SQL_TIMEOUT_MS = 10_000;
/** Tables the desk never reads: sign-in secrets and the private links buyers and sellers get. */
const SECRET_TABLES = ["crm_users", "crm_sessions", "crm_bulk_trade_links"];
/** Functions that reach outside the query (files, other servers, settings, locks) or stall it. */
const BLOCKED_FUNCTIONS = /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|lo_get|dblink\w*|set_config|pg_sleep\w*|pg_advisory\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_notify|txid_current|pg_current_xact_id|query_to_xml\w*|copy)\s*\(/i;

/** The text with comments and quoted strings blanked out, so keyword checks only see SQL. Lengths are kept. */
function bareSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, (m) => " ".repeat(m.length))
    .replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length))
    .replace(/'(?:[^']|'')*'/g, (m) => `'${" ".repeat(Math.max(0, m.length - 2))}'`)
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, (m) => " ".repeat(m.length));
}

export type SqlCheck = { ok: true; sql: string } | { ok: false; why: string };

/**
 * crm_query's guard: one statement that starts with SELECT or WITH, no data-changing words, no secret tables and no
 * functions that reach outside the database. The query also runs in a READ ONLY transaction with a statement timeout,
 * so this is the first of two locks, not the only one. Returns the statement without a trailing semicolon.
 */
export function checkReadOnlySql(raw: unknown): SqlCheck {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, why: "Give one SELECT statement." };
  if (raw.length > 8000) return { ok: false, why: "That query is too long (8,000 characters at most)." };
  const sql = raw.trim().replace(/;\s*$/, "");
  const bare = bareSql(sql);
  if (/\/\*|\$[a-z_]*\$/i.test(bare.replace(/'[^']*'/g, ""))) return { ok: false, why: "Unclosed comment or quote." };
  if (bare.includes(";")) return { ok: false, why: "One statement only." };
  if (!/^\s*(select|with)\b/i.test(bare)) return { ok: false, why: "Only SELECT or WITH queries are allowed." };
  const write = bare.match(/\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|vacuum|analyze|reindex|cluster|comment|lock|listen|notify|call|do|execute|prepare|refresh|security|set|reset|discard|into)\b/i);
  if (write) return { ok: false, why: `Read-only: "${write[1]}" isn't allowed.` };
  const fn = bare.match(BLOCKED_FUNCTIONS);
  if (fn) return { ok: false, why: `The function ${fn[1]} isn't allowed.` };
  const secret = SECRET_TABLES.find((t) => new RegExp(`\\b${t}\\b`, "i").test(bare));
  if (secret) return { ok: false, why: `The table ${secret} is private.` };
  return { ok: true, sql };
}

/** The checked statement with the row cap applied, one row over so the answer can say it was cut. */
export const cappedSql = (sql: string, cap = SQL_ROW_CAP) => `select * from (\n${sql}\n) desk_query limit ${cap + 1}`;

/** JSON text of the rows, cut to fit the model's turn, saying when rows or text were cut. */
export function rowsAnswer(rows: Record<string, unknown>[], cap = SQL_ROW_CAP, maxChars = 60_000): string {
  const cut = rows.length > cap;
  const shown = rows.slice(0, cap);
  let text = JSON.stringify(shown, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  let note = `${shown.length} row${shown.length === 1 ? "" : "s"}${cut ? ` (cut at ${cap}; narrow the query)` : ""}`;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    note += `; text cut at ${maxChars.toLocaleString("en-GB")} characters`;
  }
  return `${note}\n${text}`;
}

// ---------- the email at hand ----------

/** One draft as the desk sees it: what relay_state returns and the brief shows. version: pass it back to change the draft. */
export type DeskDraft = {
  id: string; role: "primary" | "follow"; title: string; to: string[]; cc: string[]; bcc: string[]; subject: string | null;
  body: string; version: string | null; to_kind: ToKind; send_mode: SendMode; send_at: string | null; included: boolean;
  /** A send is held or scheduled: no change until Alex cancels it. */
  waiting_to_send: boolean; sent: boolean;
  /** The reply on someone else's thread that goes with this email: whose, and their newest email there. */
  thread_of?: string | null;
  /** A price in it is under the cost on record: for Alex, never for the email. */
  warnings?: string[];
  fills: Pick<PriceFill, "key" | "label" | "value" | "by" | "basis" | "working" | "warnings">[];
};
export type DeskMessage = { message_id: string; direction: string; from: string | null; to: string[]; cc: string[]; at: string; subject: string | null; text: string; has_files: boolean };
export type DeskStock = Pick<StockFit, "key" | "label" | "kind" | "kwh" | "year" | "soh" | "cost" | "listed"> & {
  /** Internal: never in an email to the buyer. */
  supplier: { name: string; country: string | null };
  relay_price: { value: number | null; basis: string; working: string[]; warnings: string[] } | null;
};
export type DeskState = {
  item: {
    id: string; who: { name: string | null; email: string | null; company: string | null }; contact_type: string | null; situation: string | null;
    headline: string; tab: string; waiting_since: string | null; sending_as: string; reply_to: string | null;
    /** The reply goes from a team inbox (supply@, buy@): it is written and signed as the team. */
    team_inbox?: string | null;
    deal: { label: string | null; summary: string | null; quantity: string | null; status: string | null; price: string | null; stage: string | null } | null;
  };
  thread: DeskMessage[];
  /** The same person's other emails still waiting (other threads): one reply answers them all. */
  others?: { item_id: string; subject: string; at: string | null; text: string }[];
  /** The latest emails between us and this person on other threads, either way and from any of our inboxes. */
  history?: { at: string; direction: string; from: string | null; subject: string | null; text: string }[];
  /** The latest WhatsApp messages with this person (chats linked to them in the CRM). */
  whatsapp?: { at: string; direction: string; text: string }[];
  drafts: DeskDraft[];
  stock: DeskStock[];
  /** Alex's threads with the people this email depends on (the pack's supplier, whoever we asked): where a question to them goes. */
  related?: LinkedThread[];
  /** What the pack in play cost us, as recorded. */
  costs?: KnownCost[];
  rules: string[];
};

// ---------- the tools' arguments ----------

export const DESK_TOOLS = [
  "relay_write_reply", "relay_update_draft", "relay_add_email", "relay_threads", "crm_query", "marketplace_account", "marketplace_listings", "marketplace_deal",
  "penny_price", "relay_call_slots",
] as const;
export type DeskTool = (typeof DESK_TOOLS)[number];

const EMAIL = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[a-z]{2,}$/i;
const MAX_BODY = 8000;

export type DeskArgs = {
  relay_write_reply: { body: string; subject?: string; reason: string };
  relay_update_draft: { draft_id: string; version: string; body?: string; subject?: string; to?: string[]; cc?: string[]; bcc?: string[]; reason: string };
  relay_add_email: { to: string; to_kind: ToKind; subject: string; body: string; send_mode: SendMode; send_at: string | null; why: string; on_thread: boolean; reply_on?: string; draft_version?: string };
  relay_threads: { person: string; about: string };
  crm_query: { sql: string };
  marketplace_account: { email: string };
  marketplace_listings: { query: string; limit: number };
  marketplace_deal: { id: string };
  penny_price: { battery: string };
  relay_call_slots: { busy: { start: string; end: string }[]; their_timezone: string | null; minutes: number };
};
export type ArgsCheck<T extends DeskTool> = { ok: true; args: DeskArgs[T] } | { ok: false; why: string };

class ArgError extends Error {}
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
function text(a: Record<string, unknown>, key: string, max: number, opts: { optional?: boolean; allowEmpty?: boolean } = {}): string | undefined {
  const v = a[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new ArgError(`${key} is required.`);
  }
  if (typeof v !== "string") throw new ArgError(`${key} must be text.`);
  const t = v.trim();
  if (!t && !opts.allowEmpty) {
    if (opts.optional) return undefined;
    throw new ArgError(`${key} can't be empty.`);
  }
  if (t.length > max) throw new ArgError(`${key} is too long (${max.toLocaleString("en-GB")} characters at most).`);
  return t;
}
function addresses(a: Record<string, unknown>, key: string): string[] | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  const list = typeof v === "string" ? v.split(/[,;]/) : Array.isArray(v) ? v : null;
  if (!list) throw new ArgError(`${key} must be a list of email addresses.`);
  const out = list.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
  const bad = out.find((x) => !EMAIL.test(x));
  if (bad) throw new ArgError(`"${bad}" in ${key} isn't an email address.`);
  if (out.length > 20) throw new ArgError(`${key} has too many addresses.`);
  return out;
}

/** Reads one tool's arguments strictly: unknown tools, wrong types and impossible values are refused with a reason the chat can act on. */
export function readDeskArgs<T extends DeskTool>(tool: T, raw: unknown): ArgsCheck<T> {
  const a = rec(raw);
  try {
    const args = ((): DeskArgs[DeskTool] => {
      switch (tool) {
        case "relay_write_reply": return { body: text(a, "body", MAX_BODY)!, subject: text(a, "subject", 300, { optional: true }), reason: text(a, "reason", 300, { optional: true }) ?? "Relay's reply" };
        case "relay_update_draft": {
          const out = {
            draft_id: text(a, "draft_id", 100)!, version: text(a, "version", 100)!, body: text(a, "body", MAX_BODY, { optional: true }),
            subject: text(a, "subject", 300, { optional: true }), to: addresses(a, "to"), cc: addresses(a, "cc"), bcc: addresses(a, "bcc"),
            reason: text(a, "reason", 300, { optional: true }) ?? "Relay's change",
          };
          if (out.body === undefined && out.subject === undefined && !out.to && !out.cc && !out.bcc) throw new ArgError("Nothing to change: give body, subject, to, cc or bcc.");
          if (out.to && !out.to.length) throw new ArgError("to can't be empty.");
          return out;
        }
        case "relay_add_email": {
          const to = text(a, "to", 200)!;
          if (!EMAIL.test(to)) throw new ArgError(`"${to}" isn't an email address.`);
          const kind = a.to_kind;
          if (kind !== "buyer" && kind !== "supplier" && kind !== "other") throw new ArgError("to_kind must be buyer, supplier or other.");
          const mode = a.send_mode ?? "with_reply";
          if (!(SEND_MODES as readonly unknown[]).includes(mode)) throw new ArgError(`send_mode must be one of ${SEND_MODES.join(", ")}.`);
          const sendAt = text(a, "send_at", 40, { optional: true }) ?? null;
          if ((mode === "at" || mode === "unless_reply") && (!sendAt || Number.isNaN(Date.parse(sendAt)))) throw new ArgError(`send_mode ${mode} needs send_at as an ISO time.`);
          const replyOn = text(a, "reply_on", 100, { optional: true });
          const draftVersion = text(a, "draft_version", 100, { optional: true });
          if (draftVersion && !replyOn) throw new ArgError("draft_version goes with reply_on: the thread whose reply you are changing.");
          if (replyOn && a.on_thread === true) throw new ArgError("on_thread is this email's own thread; reply_on is someone else's. Give one.");
          return {
            ...(replyOn ? { reply_on: replyOn, ...(draftVersion ? { draft_version: draftVersion } : {}) } : {}),
            // On their own thread the subject is the thread's.
            to, to_kind: kind, subject: text(a, "subject", 300, { optional: !!replyOn }) ?? "", body: text(a, "body", MAX_BODY)!, send_mode: mode as SendMode,
            send_at: mode === "at" || mode === "unless_reply" ? new Date(sendAt!).toISOString() : null, why: text(a, "why", 200, { optional: true }) ?? "", on_thread: a.on_thread === true,
          };
        }
        case "relay_threads": return { person: text(a, "person", 200)!, about: text(a, "about", 300, { optional: true }) ?? "" };
        case "crm_query": return { sql: text(a, "sql", 8000)! };
        case "marketplace_account": {
          const email = text(a, "email", 200)!.toLowerCase();
          if (!EMAIL.test(email) || email.includes("*")) throw new ArgError(`"${email}" isn't an email address.`);
          return { email };
        }
        case "marketplace_listings": {
          const limit = typeof a.limit === "number" && Number.isFinite(a.limit) ? Math.min(25, Math.max(1, Math.round(a.limit))) : 10;
          return { query: text(a, "query", 200, { optional: true, allowEmpty: true }) ?? "", limit };
        }
        case "marketplace_deal": return { id: text(a, "id", 100)! };
        case "penny_price": return { battery: text(a, "battery", 200)! };
        case "relay_call_slots": {
          const busy = Array.isArray(a.busy) ? a.busy : [];
          if (busy.length > 500) throw new ArgError("busy has too many events; pass the next two weeks only.");
          const events = busy.map((b, i) => {
            const e = rec(b);
            const start = typeof e.start === "string" ? e.start : "", end = typeof e.end === "string" ? e.end : "";
            if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end))) throw new ArgError(`busy[${i}] needs start and end as ISO date-times.`);
            return { start, end };
          });
          const minutes = typeof a.minutes === "number" && a.minutes >= 15 && a.minutes <= 120 ? Math.round(a.minutes) : 30;
          return { busy: events, their_timezone: text(a, "their_timezone", 60, { optional: true }) ?? null, minutes };
        }
        default: throw new ArgError("Unknown tool.");
      }
    })();
    return { ok: true, args: args as DeskArgs[T] };
  } catch (error) {
    if (error instanceof ArgError) return { ok: false, why: error.message };
    throw error;
  }
}

/** Words in a marketplace search, for matching listing titles: every word must appear. */
export function matchesQuery(title: string, query: string): boolean {
  const words = query.toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length > 1);
  const hay = title.toLowerCase();
  return words.every((w) => hay.includes(w));
}
