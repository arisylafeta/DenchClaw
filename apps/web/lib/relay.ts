import "server-only";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { queryPg, withPgTransaction } from "./postgres";
import { readMailDraft } from "./crm-postgres/mail";
import { mailboxScopeSql } from "./mail-scope";
import { changeDraftIdentity, DraftActionError, editDraft, editableCopy, identitySignatures, sameVersion, textToHtml, splitCopy } from "./mail-draft-actions";
import type { DraftAttachment, MailDraft } from "./mail-types";
import { sendAtProblem, UNDO_SEND_SECONDS } from "./relay-send-time";
import { pickExamples, voiceExamplesBlock, type VoiceExample } from "./relay-voice";
import { type Evidence } from "./relay-learn-core";
import { dealSummaryText, isPersonalDomain, ownsDeal, replyIdentity, suggestDealAction, threadInbox, type ReplyIdentity } from "./relay-identity";
import { isTeamSender, SENDERS, senderRefusal, swapSignOff, type SenderKey } from "./relay-senders";
import { contextPack, HAS_FILES_SQL } from "./relay-context";
import { NO_PACK, SINCE_NOTE, sinceFrom, stripQuoted, type Pack } from "./relay-context-core";
import { julesReplies } from "./relay-jules";
import type { JulesReply } from "./relay-jules-core";
import { hasGap, type WaysState } from "./relay-ways-core";
import { applyFills, parseFills, sameFills, unfilledGaps } from "./relay-price-core";
import type { PriceFill } from "./relay-price-types";
import { type DismantlerPhase } from "./relay-checklist";
import { draftLeaks } from "./relay-leak";
import { leakSentence } from "./relay-leak-core";
import { HISTORY_CAP, hasPriceMarker, priceMarker, stockBlock, type HistoryEntry } from "./relay-talk-core";
import { priceDraft, stockFits } from "./relay-price";
import { readLessons } from "./relay-lessons";

const run = promisify(execFile);
const MAIL_CLI = "/usr/local/bin/rebattery-mail";
const KEYRING_PASSWORD_FILE = "/root/.hermes/workspace/.secrets/gog-keyring-password";

export const RELAY_TABS = ["action", "follow", "other"] as const;
export type RelayTab = (typeof RELAY_TABS)[number];
export type RelayPriority = "urgent" | "overdue" | "high" | "medium" | "low";

export type RelayMessage = { from_name: string | null; from_email: string | null; at: string | null; direction: string | null; text: string };
export type RelayEarlier = { who: string; when: string; summary: string };

export type RelayItem = {
  id: string;
  tab: RelayTab;
  status: "open" | "review" | "done";
  priority: RelayPriority;
  counterpart_name: string | null;
  counterpart_email: string | null;
  company: string | null;
  contact_type: string | null;
  headline: string;
  context: string;
  last_message: RelayMessage | null;
  earlier: RelayEarlier[];
  bulk_listing_id: string | null;
  deal_label: string | null;
  /** The linked deal as it is now (deal_label is a short copy taken when it was linked). */
  deal?: RelayDeal | null;
  waiting_since: string | null;
  /** The scan brought it back: a person in an ongoing conversation had no reply from anyone in time (relay_scan.py overdue). */
  overdue_since?: string | null;
  note: string;
  mail_thread_id: string | null;
  gmail_thread_id: string;
  updated_at: string;
  /** The kind of email (buyer_price, chase, ...), from the scan; picks the voice card and examples. */
  situation: string | null;
  /** Their newest email in the thread that has files; Relay shows its attachments (download, save to Drive). */
  attachment_message_id?: string | null;
  /** The shared inbox on the thread: supply@ for sellers, buy@ for buyers. Set on list views only. */
  inbox?: "supply" | "buy" | null;
  /** What Relay suggests for the deal: create one, or update it from their newest reply. */
  deal_action?: "create" | "update" | null;
  /** The latest Create deal or Update deal job on this email. */
  deal_job?: RelayDealJob | null;
  /** The email is from the linked deal's own seller or buyer, so "Draft the ask" can write the playbook's ask. */
  can_ask?: boolean;
  /** The linked deal was picked by hand with "Link to deal", so Unlink can take it back. Set on list views only. */
  relay_link?: boolean;
  /** The sender's dismantler company in the CRM and its listing permission. One or a few packs go to the marketplace, not a bulk deal. */
  dismantler?: RelayDismantler | null;
  /** Their newest email is an answer to a Jules email, and what the job that reads those made of it. Set on list views only. */
  jules?: JulesReply | null;
};

/** A linked bulk trade as Relay shows it under the name. price is the deal's note on the ask ("Seller ask: 3,000 per module x 120; …"). */
export type RelayDeal = { kind: string; summary: string | null; quantity: string | null; status: string; title?: string | null; location?: string | null; price?: string | null; stage?: string | null;
  /** Set when the lot is also on the marketplace: a published auction, or a listing. */
  auction_slug?: string | null; auction_status?: string | null; listing_id?: string | null };

export type RelayDismantler = { phase: DismantlerPhase; company_id: string; name: string };

export type RelayDraftView = {
  id: string;
  role: "primary" | "follow";
  position: number;
  title: string;
  why: string;
  state: "draft" | "gmail" | "sent" | "skipped";
  source_note: string;
  agent_log: string[];
  mail_message_id: string | null;
  gmail_draft_id: string | null;
  mail: {
    id: string; state: string; identity_key: string | null; from_email: string | null; to_emails: string[]; cc_emails: string[]; bcc_emails: string[];
    subject: string | null; main: string; updated_at: string; attachments: DraftAttachment[]; transport: string | null;
    /** Why the last send attempt did not go out, if it didn't. */
    failure: { reason: string; detail?: unknown } | null;
    /** When it will send, while it waits: the send-later time Alex picked, or (undo) the short hold after Send. */
    scheduled: { at: string; changed: boolean; undo: boolean } | null;
    warnings: string[];
  } | null;
  /** The ways to answer this email (relay-ways.ts): ways[picked] is this draft, the others can be picked instead. Null until written. */
  ways: WaysState | null;
  /** Relay's prices for the draft's price gaps, and Alex's (relay-price.ts). Sending writes them into the email. */
  fills?: PriceFill[];
};

const ITEM_COLUMNS = `i.id,i.tab,i.status,i.priority,i.counterpart_name,i.counterpart_email,i.company,i.contact_type,i.headline,i.context,i.last_message,
  i.earlier,i.bulk_listing_id,i.deal_label,i.waiting_since,i.overdue_since,i.note,i.mail_thread_id,i.gmail_thread_id,i.updated_at,i.situation,
  (select jsonb_build_object('kind', b.kind, 'summary', b.summary, 'quantity', b.quantity, 'status', b.status, 'title', b.context->>'listing_title',
     'location', b.location, 'price', b.spec->>'value_basis', 'stage', b.spec->>'trade_stage',
     'auction_slug', nullif(b.auction_slug, ''), 'auction_status', b.auction_status, 'listing_id', nullif(b.marketplace_listing_id, '')) from crm_bulk_listings b where b.id = i.bulk_listing_id) as deal,
  (select m.id from mail_message m where m.thread_id = i.mail_thread_id and m.direction = 'inbound' and m.has_attachments
     and ${mailboxScopeSql("m", "i.owner_id")} order by m.sent_at desc nulls last, m.created_at desc limit 1) as attachment_message_id`;

export const PRIORITY_ORDER = `case i.priority when 'urgent' then 0 when 'overdue' then 1 when 'high' then 2 when 'medium' then 3 else 4 end`;

/** Items waiting on the owner, by tab, most important first. Snoozed items stay hidden until their time comes. */
export async function listRelayItems(ownerId: string, tab: RelayTab): Promise<RelayItem[]> {
  return withDealInfo(await queryPg<RelayItem>(
    `select ${ITEM_COLUMNS} from relay_item i
     where i.owner_id = $1::uuid and i.status = 'open' and i.tab = $2 and (i.snooze_until is null or i.snooze_until <= now())
     order by ${PRIORITY_ORDER}, coalesce(i.waiting_since, i.updated_at) asc limit 200`, [ownerId, tab]));
}

export type RelayCounts = { action: number; follow: number; other: number; review: number; todos: number; sent_today: number; done_today: number; scheduled: number };

export async function relayCounts(ownerId: string): Promise<RelayCounts> {
  const [row] = await queryPg<RelayCounts>(
    `select
       count(*) filter (where status = 'open' and tab = 'action' and (snooze_until is null or snooze_until <= now()))::int as action,
       count(*) filter (where status = 'open' and tab = 'follow' and (snooze_until is null or snooze_until <= now()))::int as follow,
       count(*) filter (where status = 'open' and tab = 'other' and (snooze_until is null or snooze_until <= now()))::int as other,
       count(*) filter (where status = 'review')::int as review,
       (select count(*) from work_tasks w left join relay_task_meta m on m.work_task_id = w.id
          where lower(w.assignee_email) = (select lower(email) from crm_users where id = $1::uuid) and w.status in ('Planned','In Progress')
          and (m.snooze_until is null or m.snooze_until <= now()))::int as todos,
       (select count(*) from work_tasks w join relay_task_meta m on m.work_task_id = w.id
          where lower(w.assignee_email) = (select lower(email) from crm_users where id = $1::uuid) and w.status in ('Planned','In Progress')
          and m.snooze_until > now())::int as scheduled,
       (select count(*) from relay_draft d join relay_item x on x.id = d.item_id where x.owner_id = $1::uuid and d.state = 'sent' and coalesce(d.sent_at, d.updated_at) >= date_trunc('day', now()))::int as sent_today,
       count(*) filter (where status = 'done' and updated_at >= date_trunc('day', now()))::int as done_today
     from relay_item where owner_id = $1::uuid`, [ownerId]);
  return row ?? { action: 0, follow: 0, other: 0, review: 0, todos: 0, sent_today: 0, done_today: 0, scheduled: 0 };
}

export async function readRelayItem(id: string, ownerId: string): Promise<RelayItem | null> {
  const [row] = await queryPg<RelayItem>(`select ${ITEM_COLUMNS} from relay_item i where i.id = $1 and i.owner_id = $2::uuid`, [id, ownerId]);
  return row ?? null;
}

export type RelayItemPatch = { note?: string; status?: "open" | "done"; tab?: RelayTab; sticky?: boolean; snooze_until?: string | null; done_reason?: string };

/** Saves the note, marks done (no reply needed), moves between tabs or snoozes. Only the owner's own items. */
export async function updateRelayItem(id: string, ownerId: string, patch: RelayItemPatch): Promise<RelayItem | null> {
  const sets: string[] = []; const values: unknown[] = [id, ownerId];
  const add = (column: string, value: unknown) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  if (typeof patch.note === "string") add("note", patch.note.slice(0, 4000));
  if (patch.status) add("status", patch.status);
  // A move sticks: the scan keeps this tab until a message newer than the one Relay had seen arrives.
  // sticky: false (Undo) puts the tab back and hands it to the scan again.
  if (patch.tab) {
    add("tab", patch.tab);
    if (patch.sticky === false) sets.push("user_tab = null", "user_tab_seen_id = null");
    else { add("user_tab", patch.tab); sets.push(`user_tab_seen_id = coalesce(last_seen_message_id, (select mm.id from mail_message mm where mm.thread_id = relay_item.mail_thread_id order by coalesce(mm.sent_at, mm.accepted_at, mm.created_at) desc limit 1))`); }
  }
  if (patch.snooze_until !== undefined) add("snooze_until", patch.snooze_until);
  if (typeof patch.done_reason === "string") add("done_reason", patch.done_reason.slice(0, 200));
  if (!sets.length) return readRelayItem(id, ownerId);
  await queryPg(`update relay_item set ${sets.join(", ")}, updated_at = now() where id = $1 and owner_id = $2::uuid`, values);
  return readRelayItem(id, ownerId);
}

// ---------- rules ----------

export const DEFAULT_RULES = [
  "Two to four short lines. Warm and direct.",
  "British English. No em dashes.",
  "Never offer a price to a dismantler or supplier: ask for theirs.",
  "Every number must come from the thread or the deal.",
];

export type RelayRule = {
  id: string; text: string; source: "alex" | "learned"; state: "active" | "proposed"; action: "add" | "remove";
  target_id: string | null; why: string; evidence: Evidence[]; created_at: string;
};

/** The owner's rules in force and the proposals waiting for him (rejected ones stay hidden). Seeds the defaults once. */
export async function listRules(ownerId: string): Promise<RelayRule[]> {
  const read = () => queryPg<RelayRule>(`select id, text, source, state, action, target_id, why, evidence, created_at::text as created_at from relay_rule
    where owner_id = $1::uuid and state <> 'rejected' order by source, position, created_at`, [ownerId]);
  const [{ n }] = await queryPg<{ n: number }>("select count(*)::int as n from relay_rule where owner_id = $1::uuid", [ownerId]);
  if (n) return read();
  await withPgTransaction(async (tx) => {
    for (const [position, text] of DEFAULT_RULES.entries()) {
      await tx.query("insert into relay_rule (owner_id, text, position) values ($1::uuid, $2, $3)", [ownerId, text, position]);
    }
  });
  return read();
}

/** What drafts follow: his own rules and the learned rules he approved. Proposals never reach a prompt. */
export async function activeRules(ownerId: string): Promise<string[]> {
  return (await listRules(ownerId)).filter((r) => r.state === "active").map((r) => r.text);
}

// ---------- context for drafting ----------

type ThreadMessage = { id: string; direction: string; from_email: string | null; to_emails: string[]; cc_emails: string[]; subject: string | null; body_text: string | null; at: string; identity_key: string | null; state: string; rfc_message_id: string | null; has_files: boolean };

/** asOf: only what had arrived by then (the technical test set replays an email as it stood that day). */
async function threadMessages(mailThreadId: string | null, asOf?: string): Promise<ThreadMessage[]> {
  if (!mailThreadId) return [];
  return queryPg<ThreadMessage>(
    `select id, direction, from_email, coalesce(to_emails,'{}') as to_emails, coalesce(cc_emails,'{}') as cc_emails, subject, body_text,
       coalesce(sent_at, accepted_at, created_at)::text as at, identity_key, state, rfc_message_id, ${HAS_FILES_SQL} as has_files
     from mail_message where thread_id = $1 and state in ('received','accepted','sent','delivered','opened','clicked','replied')
       and ($2::timestamptz is null or coalesce(sent_at, accepted_at, created_at) <= $2::timestamptz)
     order by coalesce(sent_at, accepted_at, created_at) desc limit 8`, [mailThreadId, asOf ?? null]);
}

async function dealSummary(listingId: string | null, counterpartEmail: string | null): Promise<string> {
  if (!listingId) return "";
  const [row] = await queryPg<Record<string, unknown>>(
    `select b.*, lower(coalesce(b.email, p.email)) as owner_email from crm_bulk_listings b left join crm_people p on p.id = b.person_id where b.id = $1`,
    [listingId]).catch(() => []);
  return row ? dealSummaryText(row, counterpartEmail) : "";
}

export class RelayError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

// ---------- voice ----------

export type Voice = { guide: string; card: string | null; examples: VoiceExample[] };

/** The owner's active voice (relay_voice_study.py): the guide, this kind of email's card and his three closest real replies.
 * Null until a voice is published; drafting then works as before. */
export async function voiceFor(ownerId: string, item: Pick<RelayItem, "situation" | "contact_type">, theirText: string): Promise<Voice | null> {
  try {
    const [voice] = await queryPg<{ id: string; guide: string }>("select id, guide from relay_voice where owner_id = $1::uuid and active", [ownerId]);
    if (!voice) return null;
    const [card] = item.situation ? await queryPg<{ card: string }>("select card from relay_voice_situation where voice_id = $1 and situation = $2", [voice.id, item.situation]) : [];
    // Same situation; for an email the scan hasn't tagged yet, the same kind of contact.
    const pool = await queryPg<VoiceExample>(
      `select inbound, reply, contact_type, sent_at::text as sent_at from relay_voice_example
       where voice_id = $1 and (situation = $2 or ($2::text is null and contact_type = $3)) order by sent_at desc limit 80`,
      [voice.id, item.situation, item.contact_type]);
    return { guide: voice.guide, card: card?.card ?? null, examples: pickExamples(pool, item.contact_type, theirText) };
  } catch {
    return null;  // before the voice tables exist
  }
}

/** For a reply to a buyer: the stock that fits their ask, and how to offer it, so the writer leaves Relay a price marker
 * instead of a figure. Empty when nothing fits or the stock can't be read: the reply is still written, without offers. */
async function offerBlock(item: RelayItem, ownerId: string): Promise<string> {
  const fits = await stockFits(item.id, ownerId).catch((error) => { console.error("relay stock for draft", error); return []; });
  if (!fits.length) return "";
  return `${stockBlock(fits)}\nWhere the reply offers one of these, write its price exactly as ${priceMarker({ label: "<label>", key: "<key>" })} with that line's label and key. Relay works the price out and Alex checks it. Never write a figure of your own, and never name a supplier, their town or their cost.\n\n`;
}

/** Everything a draft is written from: the thread, the deal, the background on the person (relay-context.ts), the writing
 * rules, the owner's voice and who the reply goes to. background: false skips the look-up when only the addressing is needed;
 * offers: false leaves out the stock that fits (the chat adds its own). */
export async function draftContext(item: RelayItem, ownerId: string, note: string, opts: { background?: boolean; offers?: boolean; asOf?: string } = {}) {
  const messages = await threadMessages(item.mail_thread_id, opts.asOf);
  const rules = await activeRules(ownerId);
  const lastInbound = messages.find((m) => m.direction === "inbound");
  const deal = await dealSummary(item.bulk_listing_id, lastInbound?.from_email ?? item.counterpart_email);
  const voice = await voiceFor(ownerId, item, stripQuoted(lastInbound?.body_text ?? item.last_message?.text ?? ""));
  const transcript = [...messages].reverse().map((m) => `--- ${m.direction === "inbound" ? `From ${m.from_email}` : `From Alex (${m.from_email})`} · ${m.at}\nTo: ${m.to_emails.join(", ")}${m.cc_emails.length ? `\nCc: ${m.cc_emails.join(", ")}` : ""}\nSubject: ${m.subject ?? ""}\n${stripQuoted(m.body_text ?? "").slice(0, 3000)}`).join("\n\n");
  const to = (lastInbound?.from_email ?? item.counterpart_email ?? "").trim();
  const identity = replyIdentity(messages, item.contact_type);
  const pack: Pack = to && opts.background !== false ? await contextPack(to, messages, item.bulk_listing_id) : NO_PACK;
  const bulk = identity !== "alex" || !!item.bulk_listing_id || item.contact_type === "buyer" || item.contact_type === "supplier";
  const intake = bulk ? intakeGuide() : "";
  const toBuyer = item.contact_type === "buyer" || identity === "buy";
  const offers = toBuyer && opts.offers !== false ? await offerBlock(item, ownerId) : "";
  // The deal's own label stays out: it can name the buyer, and the reply may go to a supplier.
  const where = `Sending as: ${identity === "supply" ? "supply@rebattery.io, ReBattery's seller inbox" : identity === "buy" ? "buy@rebattery.io, ReBattery's buyer inbox" : "Alex's own address"}. Writing to: ${to || "unknown"}.\n`
    + (item.bulk_listing_id ? "This email is linked to a deal (record below).\n" : bulk ? "This email is not linked to a deal yet. If they are offering or asking for batteries, write the first reply the intake guide describes.\n" : "");
  const lessons = await readLessons();
  const prompt = `${voice ? voiceExamplesBlock(voice.card, voice.examples) : ""}${lessons ? `Alex's email-writing lessons (follow every one):\n${lessons}\n\n` : ""}${where}\n${intake ? `ReBattery's intake guide (follow it for what to ask, and for what never to share):\n${intake}\n\n` : ""}Alex's note (what he wants to say):\n${note}\n\n${item.tab === "follow" ? "This is a FOLLOW-UP: Alex wrote last and got no reply. Write a short, friendly chase.\n\n" : ""}Thread (oldest first):\n${transcript || `${item.headline}\n${item.context}\n${item.last_message?.text ?? ""}`}\n\n${deal ? `Linked deal record:\n${deal}\n\n` : ""}${pack.block ? `${pack.block}\n\n` : ""}${offers}Reply to: ${lastInbound?.from_email ?? item.counterpart_email ?? ""}`;
  if (!to) throw new RelayError(400, "Relay couldn't find who to reply to on this thread.");
  // known: every fact the writer was given, for checking a reply's numbers against.
  const known = `${note}\n${transcript || `${item.headline}\n${item.context}\n${item.last_message?.text ?? ""}`}\n${deal ?? ""}\n${pack.block ?? ""}`;
  return { messages, rules, prompt, to, identity, guide: voice?.guide ?? null, pack, known };
}
const INTAKE_GUIDE = "/root/.hermes/profiles/matcha/skills/bulk-trade-development/references/intake.md";
let intakeCache: { mtime: number; text: string } | null = null;

/** Matcha's intake reference (the bulk deal playbook, steps 1 to 6), without the section only Matcha's jobs need. Empty if missing. */
function intakeGuide(): string {
  try {
    const { mtimeMs } = statSync(INTAKE_GUIDE);
    if (intakeCache?.mtime !== mtimeMs) intakeCache = { mtime: mtimeMs, text: readFileSync(INTAKE_GUIDE, "utf8").split(/\n## Relay buttons/)[0].trim().slice(0, 16_000) };
    return intakeCache.text;
  } catch { return ""; }
}
export type RelayDealResult = { action?: string; listing_id?: string | null; title?: string; stage?: string; size?: string; gaps?: string[]; owner?: string; next?: string };
export type RelayDealJob = { id: string; item_id: string; status: RelayJob["status"]; action: "create" | "update"; error: string | null; result: RelayDealResult | null; steps: string[]; created_at: string };

/** Which shared inbox each email's thread involves, and the latest Create or Update deal job, plus what Relay suggests next. */
async function withDealInfo(items: RelayItem[]): Promise<RelayItem[]> {
  if (!items.length) return items;
  const threads = items.map((i) => i.mail_thread_id).filter((t): t is string => !!t);
  const inboxes = threads.length ? await queryPg<{ thread_id: string; supply: boolean; buy: boolean }>(
    `select m.thread_id::text as thread_id,
       bool_or(m.identity_key = 'supply' or exists (select 1 from unnest(coalesce(m.to_emails,'{}') || coalesce(m.cc_emails,'{}')) a where lower(a) = 'supply@rebattery.io')) as supply,
       bool_or(m.identity_key = 'buy' or exists (select 1 from unnest(coalesce(m.to_emails,'{}') || coalesce(m.cc_emails,'{}')) a where lower(a) = 'buy@rebattery.io')) as buy
     from mail_message m where m.thread_id::text = any($1) group by 1`, [threads]).catch(() => []) : [];
  const byThread = new Map(inboxes.map((r) => [r.thread_id, r]));
  const listingIds = [...new Set(items.map((i) => i.bulk_listing_id).filter((id): id is string => !!id))];
  const owners = listingIds.length ? await queryPg<{ id: string; owner_email: string | null }>(
    "select b.id, lower(coalesce(b.email, p.email)) as owner_email from crm_bulk_listings b left join crm_people p on p.id = b.person_id where b.id = any($1)", [listingIds]).catch(() => []) : [];
  const ownerOf = new Map(owners.map((o) => [o.id, o.owner_email]));
  const relayLinks = threads.length ? await queryPg<{ thread_id: string; bulk_listing_id: string }>(
    "select thread_id, bulk_listing_id from crm_bulk_thread_links where channel = 'mail' and thread_id = any($1) and labelled_by = $2 and state = 'confirmed'",
    [threads, RELAY_LINK]).catch(() => []) : [];
  const handLinked = new Set(relayLinks.map((r) => `${r.thread_id} ${r.bulk_listing_id}`));
  const dismantlers = await dismantlersOf(items.map((i) => i.counterpart_email ?? "").filter(Boolean)).catch(() => new Map<string, RelayDismantler>());
  const jules = await julesReplies(threads).catch(() => new Map<string, JulesReply>());
  return items.map((i) => {
    const box = i.mail_thread_id ? byThread.get(i.mail_thread_id) : undefined;
    const inbox = threadInbox(!!box?.supply, !!box?.buy, i.contact_type);
    const can_ask = !!i.bulk_listing_id && ownsDeal(ownerOf.get(i.bulk_listing_id), i.counterpart_email);
    // A dismantler writing as a buyer is a buyer: the dismantler channel is for their packs, not their purchases.
    const dismantler = i.contact_type === "buyer" || inbox === "buy" ? null : dismantlers.get((i.counterpart_email ?? "").toLowerCase()) ?? null;
    const relay_link = !!i.bulk_listing_id && handLinked.has(`${i.mail_thread_id} ${i.bulk_listing_id}`);
    return { ...i, inbox, deal_action: suggestDealAction(i, inbox, null), deal_job: null, can_ask, dismantler, relay_link, jules: (i.mail_thread_id && jules.get(i.mail_thread_id)) || null };
  });
}

/** Dismantlers among these senders, by the person's company or their company's email domain (never a personal domain). */
export async function dismantlersOf(emails: string[]): Promise<Map<string, RelayDismantler>> {
  const list = [...new Set(emails.map((e) => e.toLowerCase().trim()))];
  if (!list.length) return new Map();
  const domains = list.map((e) => e.split("@")[1] ?? "").filter((d) => d && !isPersonalDomain(d));
  const rows = await queryPg<{ email: string } & RelayDismantler>(
    `select distinct on (x.email) x.email, dm.stock_phase as phase, c.id as company_id, c.name
       from unnest($1::text[]) as x(email)
       join crm_dismantlers dm on dm.company_id in (
         select p.company_id from crm_people p where lower(p.email) = x.email and p.company_id is not null
         union select c.id from crm_companies c where lower(c.domain) = split_part(x.email, '@', 2) and split_part(x.email, '@', 2) = any($2::text[]))
       join crm_companies c on c.id = dm.company_id
      order by x.email, case dm.stock_phase when 'marketplace' then 0 when 'stock_only' then 1 else 2 end`, [list, domains]);
  return new Map(rows.map(({ email, ...d }) => [email, d]));
}

const RELAY_LINK = "relay";

/** The main copy of mail rows (body without the identity signature), as the editor shows it. */
async function mainCopies(mailIds: string[]): Promise<Map<string, string>> {
  if (!mailIds.length) return new Map();
  const signatures = await identitySignatures();
  const rows = await queryPg<{ id: string; body_text: string | null; identity_key: string | null }>("select id, body_text, identity_key from mail_message where id = any($1)", [mailIds]);
  return new Map(rows.map((r) => [r.id, splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main]));
}

/** Writes the drafts, attaches files and saves to-dos for one item, then puts it in Review. Shared by quick drafts, agent
 * jobs and the desk. keepTodos: the desk may have suggested a to-do earlier in the same turn, so Relay's suggestions stay. */
const MARKED_DONE = "Alex marked this email as no reply needed, so the reply wasn't saved. Stop here.";

export async function saveDraftOutputs(item: RelayItem, ownerId: string, note: string, ctx: Awaited<ReturnType<typeof draftContext>>, parsed: Record<string, unknown>, files: string[], origin: "note" | "job" | "desk" = "note", keepLinked = false, opts: { keepTodos?: boolean } = {}): Promise<void> {
  const itemId = item.id;
  const rawSubject = String(parsed.subject || ctx.messages[0]?.subject || item.headline || "").trim();
  const subject = (rawSubject.replace(/^((re|aw|fw|fwd)\s*:\s*)+/i, (m) => (/^(re|aw)/i.test(m) ? "Re: " : m)).slice(0, 300)) || "Re:";
  const body = String(parsed.body ?? "").trim();
  if (!body) throw new RelayError(502, "The assistant returned an empty draft. Try again.");
  const log = Array.isArray(parsed.log) ? parsed.log.filter((l): l is string => typeof l === "string").slice(0, 6) : [];
  const sources = Array.isArray(parsed.sources) ? parsed.sources.filter((l): l is string => typeof l === "string").slice(0, 6).map((l) => `Source: ${l}`) : [];
  const since = sinceFrom(ctx.pack.sources);
  if (since.length) log.push(`${SINCE_NOTE}${since.join("; ")}`);
  if (ctx.pack.read) log.push(ctx.pack.read);
  // "No reply needed" while Relay was still writing: the late draft is dropped, and the email stays done.
  const [now] = await queryPg<{ status: string }>("select status from relay_item where id = $1", [itemId]);
  if (now?.status === "done") throw new RelayError(409, MARKED_DONE);
  const primaryId = await createMailDraft({ identity: ctx.identity, to: [ctx.to], replyAll: true, thread: item.mail_thread_id, subject, body });
  if (files.length) {
    try { await run(MAIL_CLI, ["attachment", "add", primaryId, ...files], { timeout: 60_000, maxBuffer: 4 << 20 }); }
    catch { log.push("Couldn't attach the files; attach them with Attach stock list or in Gmail"); }
  }
  const followOns = Array.isArray(parsed.follow_ons) ? (parsed.follow_ons as Record<string, unknown>[]).slice(0, 3) : [];
  const todos = Array.isArray(parsed.todos) ? (parsed.todos as Record<string, unknown>[]).slice(0, 3) : [];
  const followRows: { title: string; why: string; mailId: string | null }[] = [];
  for (const f of followOns) {
    const fTo = typeof f.to === "string" && /@/.test(f.to) ? f.to.trim() : "";
    const fBody = String(f.body ?? "").trim();
    if (!fBody) continue;
    // A follow-on with no known recipient has no draft yet; the card says so.
    const mailId = fTo ? await createMailDraft({ identity: "alex", to: [fTo], replyAll: false, thread: null, subject: String(f.subject ?? f.title ?? "").slice(0, 300) || "(no subject)", body: fBody }).catch(() => null) : null;
    followRows.push({ title: String(f.title ?? "Follow-on email").slice(0, 120), why: String(f.why ?? "").slice(0, 200), mailId });
  }
  // What Relay wrote, split from the signature the same way as the sent copy, so learning compares like with like.
  const originals = await mainCopies([primaryId, ...followRows.map((f) => f.mailId).filter((id): id is string => !!id)]);
  await withPgTransaction(async (tx) => {
    const { rows: [locked] } = await tx.query<{ status: string }>("select status from relay_item where id = $1 for update", [itemId]);
    if (locked?.status === "done") throw new RelayError(409, MARKED_DONE);
    await tx.query(keepLinked ? SKIP_PRIMARY_SQL : SKIP_DRAFTS_SQL, [itemId]);
    await tx.query(`insert into relay_draft (item_id, role, position, title, why, mail_message_id, source_note, agent_log, original_body, origin, background) values ($1, 'primary', 0, $2, '', $3, $4, $5::jsonb, $6, $7, $8::jsonb)`,
      [itemId, `Reply to ${item.counterpart_name ?? ctx.to}`, primaryId, note, JSON.stringify([...log, ...sources]), originals.get(primaryId) ?? null, origin, JSON.stringify(ctx.pack.sources)]);
    // Linked emails kept from the chat stay first; new follow-ons go after them.
    const { rows: [{ next }] } = await tx.query<{ next: number }>("select coalesce(max(position), 0) + 1 as next from relay_draft where item_id = $1 and state <> 'skipped'", [itemId]);
    for (const [index, f] of followRows.entries()) {
      await tx.query(`insert into relay_draft (item_id, role, position, title, why, mail_message_id, source_note, original_body, origin) values ($1, 'follow', $2, $3, $4, $5, $6, $7, $8)`,
        [itemId, next + index, f.title, f.why, f.mailId, note, f.mailId ? originals.get(f.mailId) ?? null : null, origin]);
    }
    if (!opts.keepTodos) await tx.query("delete from relay_todo where item_id = $1 and state = 'suggested'", [itemId]);
    for (const t of todos) {
      const title = String(t.title ?? "").trim().slice(0, 160);
      if (!title) continue;
      await tx.query("insert into relay_todo (item_id, owner_id, title, detail, kind) values ($1, $5::uuid, $2, $3, $4)",
        [itemId, title, String(t.detail ?? "").slice(0, 200), t.kind === "promise" ? "promise" : "suggested", ownerId]);
    }
    await tx.query("update relay_item set status = 'review', updated_at = now() where id = $1", [itemId]);
  });
  // The writer leaves price markers for the stock it offers; Relay prices them now so the reply opens with its prices in.
  if (hasPriceMarker(body)) {
    const [draft] = await queryPg<{ id: string }>("select id from relay_draft where mail_message_id = $1 and role = 'primary'", [primaryId]);
    if (draft) await priceDraft(draft.id, ownerId).catch((error) => console.error("relay price new draft", error));
  }
}
export type RelayJob = { id: string; item_id: string; status: "queued" | "running" | "ready" | "finalising" | "done" | "failed"; steps: string[]; error: string | null; created_at: string; started_at: string | null; finished_at: string | null; note: string };

/** `replyAll`: copy in everyone on the thread's newest email, as Reply all would (replyAllPeople). */
export type NewDraft = { identity: ReplyIdentity; to: string[]; replyAll: boolean; thread: string | null; subject: string; body: string };

/** Our own mailboxes, never copied in. */
const OWN_ADDRESSES = `(select lower(trim(v)) from mail_identity mi, unnest(array[mi.address, mi.reply_to, mi.gmail_account]) v where v is not null)`;
/**
 * Who a reply copies in: everyone on the thread's newest sent or received email (its sender, To and Cc), as Reply all
 * would, less our own mailboxes. Not everyone ever on the thread: people dropped along the way stay dropped (Alex,
 * 17 Nov 2026: an Iveco reply copied four people from an earlier part of the thread). `thread` is a SQL expression.
 */
export const replyAllPeople = (thread: string) => `array(select distinct lower(trim(a)) from (
    select m.from_email, m.to_emails, m.cc_emails from mail_message m where m.thread_id = ${thread} and m.state in ('received', 'accepted')
    order by coalesce(m.sent_at, m.accepted_at, m.created_at) desc limit 1) n,
  unnest(array[n.from_email] || coalesce(n.to_emails, '{}') || coalesce(n.cc_emails, '{}')) a
  where coalesce(trim(a), '') <> '' and lower(trim(a)) not in ${OWN_ADDRESSES})`;

/** Creates a mail_message draft through the mail CLI, so threading, the identity signature and content policy apply. */
export async function createMailDraft(d: NewDraft): Promise<string> {
  // --sign: supply@ and buy@ sign only these one-to-one emails, never their broadcasts and notices.
  const args = ["draft", "--identity", d.identity, "--transport", "gmail", "--purpose", "personal", "--sign", "--to", d.to.join(","),
    `--subject=${d.subject}`, `--body=${d.body}`, `--html=${textToHtml(d.body)}`];  // the CLI wraps it with the signature in Gmail-native markup
  if (d.thread) args.push("--thread", d.thread);
  if (d.thread && d.replyAll) {
    // Not the mail tool's --cc-thread, which copies everyone ever on the thread.
    const [row] = await queryPg<{ people: string[] }>(`select ${replyAllPeople("$1")} as people`, [d.thread]);
    const to = new Set(d.to.map((a) => a.trim().toLowerCase()));
    const cc = (row?.people ?? []).filter((a) => !to.has(a));
    if (cc.length) args.push(`--cc=${cc.join(",")}`);
  }
  args.push("--apply");
  try {
    const { stdout } = await run(MAIL_CLI, args, { timeout: 90_000, maxBuffer: 8 << 20 });
    const id = (JSON.parse(stdout) as { message?: { id?: string }; id?: string }).message?.id;
    if (!id) throw new Error("no id");
    return id;
  } catch (error) {
    const out = (error as { stdout?: string }).stdout ?? "";
    try { const parsed = JSON.parse(out) as { refused?: string }; if (parsed.refused) throw new RelayError(409, `The mail tool refused the draft: ${parsed.refused}`); } catch (inner) { if (inner instanceof RelayError) throw inner; }
    throw new RelayError(502, "Couldn't save the draft. Try again.");
  }
}

// ---------- review ----------

/** Drops an item's unsent drafts; a dropped draft's send-later is cancelled with it, so it can never go out. */
export const SKIP_DRAFTS_SQL = `with s as (update relay_draft set state = 'skipped', updated_at = now() where item_id = $1 and state in ('draft','gmail') returning mail_message_id)
  update mail_message set personalization = personalization - 'scheduled_send' where id in (select mail_message_id from s) and state = 'draft' and personalization ? 'scheduled_send'`;
/** The same for the reply alone: a chat research job's new reply replaces it and the linked emails stay. */
const SKIP_PRIMARY_SQL = SKIP_DRAFTS_SQL.replace("state in ('draft','gmail')", "state in ('draft','gmail') and role = 'primary'");

type DraftRow = { id: string; item_id: string; role: "primary" | "follow"; position: number; title: string; why: string; state: RelayDraftView["state"]; source_note: string; agent_log: unknown; background: unknown; ways: unknown; mail_message_id: string | null; gmail_draft_id: string | null; fills?: unknown };

/** Drafts Gmail accepted are sent; an item whose primary reply is sent is done. Returns the items that just closed. */
export async function settleItems(itemIds: string[]): Promise<Set<string>> {
  if (!itemIds.length) return new Set();
  await recordSent(`d.item_id = any($1) and d.state in ('draft','gmail')`, [itemIds]);
  const closed = await queryPg<{ id: string }>(`update relay_item i set status = 'done', done_reason = 'sent', updated_at = now()
    where i.id = any($1) and i.status = 'review'
      and exists (select 1 from relay_draft d where d.item_id = i.id and d.role = 'primary' and d.state = 'sent')
      and not exists (select 1 from relay_draft d where d.item_id = i.id and d.role = 'primary' and d.state in ('draft','gmail'))
    returning i.id`, [itemIds]);
  return new Set(closed.map((r) => r.id));
}

/** Marks drafts Gmail accepted as sent and keeps the main copy that went out, for learning. */
async function recordSent(where: string, values: unknown[]): Promise<number> {
  const rows = await queryPg<{ id: string; mail_message_id: string; accepted_at: string | null }>(
    `select d.id, d.mail_message_id, m.accepted_at::text as accepted_at from relay_draft d join mail_message m on m.id = d.mail_message_id
     where m.state = 'accepted' and ${where}`, values);
  const copies = await mainCopies(rows.map((r) => r.mail_message_id));
  for (const r of rows) {
    await queryPg(`update relay_draft set sent_body = $2, sent_at = coalesce($3::timestamptz, sent_at, now()),
      updated_at = case when state = 'sent' then updated_at else now() end, state = 'sent' where id = $1`,
      [r.id, copies.get(r.mail_message_id) ?? null, r.accepted_at]);
  }
  return rows.length;
}

// ---------- sending ----------

const SEND_RUNNER = "/root/denchclaw/scripts-live/scripts/rebattery/relay_send.py";

/** True while the runner holds a claim on the draft's send (it is going out now). Matches relay_send.py RECLAIM_AFTER. */
const SEND_CLAIMED_SQL = "coalesce((personalization->'scheduled_send'->>'claimed_at')::timestamptz > now() - interval '20 minutes', false)";

/** A price fill as Alex's page showed it, sent back with Send so a re-price he did not see cannot go out. */
export type SeenFill = { key: string; value: number | null };

/**
 * Writes the draft's price fills into the email itself, so the version that is then approved, pinned or copied to
 * Gmail carries the prices Alex saw. Refuses, before anything is written, while any gap would still be open, or when
 * `seen` (the fills his page showed) differs from what is stored. Returns the mail as it now is. A draft with no
 * price gap is returned unchanged. Only ever call this before a pin: an edit after one makes the runner refuse it.
 */
async function withFills(draftId: string, mail: MailDraft, ownerId: string, gapRefusal: string, seen?: SeenFill[]): Promise<MailDraft> {
  // Read through to_jsonb so sending still works before migration 125 adds the column (then there are no fills).
  const [row] = await queryPg<{ fills: unknown }>("select to_jsonb(d)->'fills' as fills from relay_draft d where d.id = $1", [draftId]);
  const fills = parseFills(row?.fills);
  const main = (await editableCopy(mail)).main;
  if (seen && !sameFills(main, fills, seen)) throw new RelayError(409, "Relay's prices changed since you opened this. Reload to see the latest.");
  if (unfilledGaps(main, fills).length) throw new RelayError(400, gapRefusal);
  const filled = applyFills(main, fills);
  if (filled === main) return mail;
  await editDraft(mail, { body: filled });
  const after = await readMailDraft(mail.id, ownerId);
  if (!after || after.state !== "draft") throw new RelayError(409, "This draft changed while its prices went in. Reload to see the latest.");
  return after;
}

/**
 * The leak guard before anything leaves Relay: an email to the buyer may not carry a supplier's name, address or cost, and
 * one to a supplier may not carry the buyer's name, company, address or price. If the check itself can't run, nothing goes.
 */
export async function guardLeaks(draftId: string, ownerId: string, action: "send" | "schedule" | "gmail"): Promise<void> {
  let found: Awaited<ReturnType<typeof draftLeaks>>;
  try {
    found = await draftLeaks(draftId, ownerId);
  } catch (error) {
    console.error("relay leak check", error);
    throw new RelayError(503, `Relay couldn't check this email for supplier or buyer details, so it ${action === "gmail" ? "isn't in Gmail" : action === "schedule" ? "isn't scheduled" : "hasn't gone"}. Try again.`);
  }
  if (found.problems.length) throw new RelayError(409, `${leakSentence(found.to, found.problems)} Take it out before it goes.`);
}

/** unlessReply: the runner drops the send if any of `from` writes on one of `threads` after it was scheduled. */
export type UnlessReply = { threads: string[]; from: string[] };

/** What a send carries besides the version: the fills Alex saw, and for a chase, who replying first cancels it. */
export type SendOptions = { seen?: SeenFill[]; unlessReply?: UnlessReply | null };

/**
 * Pins the exact version Alex confirmed to a send time; the scheduled-send runner (relay_send.py --due) sends it then.
 * His version is checked first; then the price fills go into the email (withFills) and the version with them in is
 * the one pinned, so the approval digest and the runner's same-version check both cover the prices.
 */
async function pinSend(draftId: string, owner: { id: string; email: string }, updatedAt: string, sendAt: Date, undo: boolean, opts: SendOptions = {}): Promise<{ at: string; updated_at: string }> {
  const { seen, unlessReply = null } = opts;
  const relayDraft = await relayDraftForOwner(draftId, owner.id);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  let mail = await readMailDraft(relayDraft.mail_message_id, owner.id);
  if (!mail) throw new RelayError(404, "Not found");
  if (mail.state !== "draft") throw new RelayError(409, mail.state === "accepted" ? "Already sent." : "A send is already in progress or needs checking.");
  if (!sameVersion(mail.updated_at, updatedAt)) throw new RelayError(409, "This draft changed since you opened it. Reload to see the latest.");
  if (!mail.to_emails.length) throw new RelayError(400, `Add a recipient before ${undo ? "sending" : "scheduling"}.`);
  const [held] = await queryPg<{ id: string }>(`select id from mail_message where id = $1 and ${SEND_CLAIMED_SQL}`, [mail.id]);
  if (held) throw new RelayError(409, "This draft changed since you opened it, or it is sending now. Reload to see the latest.");
  mail = await withFills(draftId, mail, owner.id, "There's a gap to fill in before this can go.", seen);
  // A gap is something only Alex knows that the draft still needs: it never goes out with one in it.
  if (hasGap((await editableCopy(mail)).main)) throw new RelayError(400, "There's a gap to fill in before this can go.");
  await guardLeaks(draftId, owner.id, undo ? "send" : "schedule");
  const [row] = await queryPg<{ at: string }>(
    `update mail_message set personalization = jsonb_set(coalesce(personalization, '{}'::jsonb) - 'send_failure', '{scheduled_send}',
       jsonb_build_object('at', $2::timestamptz, 'version', updated_at, 'attachments', coalesce(personalization->'attachments', 'null'::jsonb), 'by', $3::text, 'set_at', now(), 'undo', $5::boolean)
         || case when $6::jsonb is null then '{}'::jsonb else jsonb_build_object('unless_reply', $6::jsonb) end, true)
     where id = $1 and state = 'draft' and date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz) and not ${SEND_CLAIMED_SQL}
     returning personalization->'scheduled_send'->>'at' as at`, [mail.id, sendAt.toISOString(), owner.email, new Date(mail.updated_at).toISOString(), undo, unlessReply ? JSON.stringify(unlessReply) : null]);
  if (!row) throw new RelayError(409, "This draft changed since you opened it, or it is sending now. Reload to see the latest.");
  return { at: row.at, updated_at: mail.updated_at };
}

/**
 * Send: holds the exact version Alex confirmed for UNDO_SEND_SECONDS so he can undo, then sends it through the same
 * runner and gates as Send later (approval digest, reply check, suppression, one claim per message), which records the
 * outcome on the message. The timer only makes the send prompt: if this process restarts meanwhile, the every-minute
 * scheduled-send cron sends it. Nothing here can kill a send half way.
 */
export async function queueSend(draftId: string, owner: { id: string; email: string }, updatedAt: string, seen?: SeenFill[], holdSeconds = UNDO_SEND_SECONDS): Promise<{ at: string; updated_at: string }> {
  // holdSeconds: how long Undo lasts. A send from Alex's Claude chat holds two minutes ("stop" there cancels it).
  const held = await pinSend(draftId, owner, updatedAt, new Date(Date.now() + holdSeconds * 1000), true, { seen });
  setTimeout(() => spawn("/usr/bin/python3", [SEND_RUNNER, "--due"], { detached: true, stdio: "ignore" }).unref(), holdSeconds * 1000 + 500).unref();
  return held;
}

/**
 * Send later: pins the exact version Alex confirmed and the time. The scheduled-send cron (relay_send.py --due) sends it
 * then through the same runner and gates as Send; if the draft changed after scheduling, or they replied meanwhile,
 * it does not go and Relay says why.
 */
export async function scheduleSend(draftId: string, owner: { id: string; email: string }, updatedAt: string, sendAt: Date, opts: SendOptions = {}): Promise<{ at: string; updated_at: string }> {
  const problem = sendAtProblem(sendAt);
  if (problem) throw new RelayError(400, problem);
  return pinSend(draftId, owner, updatedAt, sendAt, false, opts);
}

/** Undo send, or cancel a pending send-later: the draft stays as it is. Refused once the runner has claimed it. */
export async function cancelScheduledSend(draftId: string, ownerId: string): Promise<void> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  const rows = await queryPg<{ id: string }>(
    `update mail_message set personalization = personalization - 'scheduled_send' where id = $1 and state = 'draft' and personalization ? 'scheduled_send' and not ${SEND_CLAIMED_SQL} returning id`, [relayDraft.mail_message_id]);
  if (!rows.length) throw new RelayError(409, "Too late to stop it: it is sending now, or has already gone.");
}

/** Changes who an unsent Relay email is from, for the version Alex is looking at. The mail tool signs it as the new
 * sender and refuses an address Gmail cannot send as. Not while a send is held or scheduled: that version is pinned. */
export async function changeSender(draftId: string, ownerId: string, identity: SenderKey, updatedAt: string): Promise<void> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  const mail = await readMailDraft(relayDraft.mail_message_id, ownerId);
  if (!mail) throw new RelayError(404, "Not found");
  if (mail.state !== "draft") throw new RelayError(409, mail.state === "accepted" ? "Already sent." : "A send is already in progress or needs checking.");
  if (!sameVersion(mail.updated_at, updatedAt)) throw new RelayError(409, "This draft changed since you opened it. Reload to see the latest.");
  if (mail.identity_key === identity) return;
  const [held] = await queryPg<{ id: string }>("select id from mail_message where id = $1 and personalization ? 'scheduled_send'", [mail.id]);
  if (held) throw new RelayError(409, "Undo or cancel the send before changing who it is from.");
  try {
    await changeDraftIdentity(mail, identity);
    if (isTeamSender(mail.identity_key) !== isTeamSender(identity)) {
      const moved = await readMailDraft(mail.id, ownerId);
      const main = moved && (await editableCopy(moved)).main;
      const swapped = main && swapSignOff(main, isTeamSender(identity));
      if (moved && swapped && swapped !== main) await editDraft(moved, { body: swapped });
    }
  } catch (error) {
    const address = SENDERS.find((sender) => sender.key === identity)?.address ?? identity;
    const words = error instanceof DraftActionError ? senderRefusal(error.message.split(":")[0], address) : null;
    throw words ? new RelayError(409, words) : error;
  }
}

/** "Check if it went": looks for the email in Gmail Sent; marks it sent, or returns it to a draft that can be sent again. */
export async function settleStuckSend(draftId: string, ownerId: string): Promise<{ outcome: "sent" | "released" | "wait"; retry_after_seconds?: number }> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  try {
    const { stdout } = await run(MAIL_CLI, ["release", "--apply", relayDraft.mail_message_id], { timeout: 120_000, maxBuffer: 4 << 20 });
    return JSON.parse(stdout.slice(stdout.indexOf("{"))) as { outcome: "sent" | "released" | "wait"; retry_after_seconds?: number };
  } catch {
    throw new RelayError(502, "Couldn't check Gmail just now. Try again in a minute.");
  }
}

export async function relayDraftForOwner(draftId: string, ownerId: string): Promise<(DraftRow & { owner_ok: boolean; mail_thread_id: string | null }) | null> {
  const [row] = await queryPg<DraftRow & { owner_ok: boolean; mail_thread_id: string | null }>(
    `select d.id,d.item_id,d.role,d.position,d.title,d.why,d.state,d.source_note,d.agent_log,d.mail_message_id,d.gmail_draft_id, true as owner_ok, i.mail_thread_id
     from relay_draft d join relay_item i on i.id = d.item_id where d.id = $1 and i.owner_id = $2::uuid`, [draftId, ownerId]);
  return row ?? null;
}

/** Says a file is attached; nothing can be attached from Relay's chat or desk, so such a change is refused. */
export const claimsAttachment = (text: string) => /\b(attached|enclosed|attaching|i've attached|please find)\b/i.test(text);

/**
 * Saves an AI change to a Relay draft through the mail CLI (editDraft), keeping the copy it replaced in the draft's
 * history (newest last, HISTORY_CAP kept) so Undo can put it back, and recording what Alex asked for learning. A new
 * change clears Redo.
 */
export async function saveDraftBody(draftId: string, mail: MailDraft, changes: Parameters<typeof editDraft>[1], change: { reason: string; by: HistoryEntry["by"] }): Promise<void> {
  const before = (await editableCopy(mail)).main;
  await editDraft(mail, changes);
  const at = new Date().toISOString();
  const entry: HistoryEntry = { body: before, at, reason: change.reason.slice(0, 300), by: change.by };
  await queryPg(
    `update relay_draft set
       history = (select coalesce(jsonb_agg(e order by n), '[]'::jsonb) from (
         select e, n from jsonb_array_elements(coalesce(history, '[]'::jsonb) || jsonb_build_array($2::jsonb)) with ordinality as x(e, n) order by n desc limit $4) kept),
       redo = '[]'::jsonb, edit_requests = edit_requests || $3::jsonb, updated_at = now()
     where id = $1`,
    [draftId, JSON.stringify(entry), JSON.stringify([{ text: change.reason.slice(0, 300), at }]), HISTORY_CAP]);
}

/** What Alex changes by hand in a Relay draft: the text and/or who it goes to. */
export type DraftEdit = { body?: string; subject?: string; to?: string[]; cc?: string[]; bcc?: string[] };
const ADDRESS = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[a-z]{2,}$/i;

/**
 * The checks before a change to an unsent Relay draft, on the version the editor saw: it is still a draft, nobody changed
 * it since, no send is held or scheduled (that version is pinned, so it is cancelled first), and the addresses, subject and
 * text are usable. Returns the mail to change. Shared by Alex's own edit and the desk, whose dry run stops here.
 */
export async function checkRelayEdit(draftId: string, ownerId: string, updatedAt: string, edit: DraftEdit): Promise<MailDraft> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  const mail = await readMailDraft(relayDraft.mail_message_id, ownerId);
  if (!mail) throw new RelayError(404, "Not found");
  if (mail.state !== "draft") throw new RelayError(409, "This email was already sent.");
  if (!sameVersion(mail.updated_at, updatedAt)) throw new RelayError(409, "This draft changed since you opened it. Reload to see the latest.");
  const [pinned] = await queryPg<{ id: string }>("select id from mail_message where id = $1 and personalization ? 'scheduled_send'", [mail.id]);
  if (pinned) throw new RelayError(409, "It's waiting to send. Cancel that first, then edit it.");
  for (const list of [edit.to, edit.cc, edit.bcc]) {
    const bad = (list ?? []).find((a) => !ADDRESS.test(a));
    if (bad) throw new RelayError(400, `“${bad}” isn't an email address.`);
  }
  if (edit.to && !edit.to.length) throw new RelayError(400, "Add someone to send it to.");
  if (edit.subject !== undefined && (!edit.subject.trim() || edit.subject.length > 300)) throw new RelayError(400, "The subject must be 1 to 300 characters.");
  if (edit.body !== undefined && !edit.body.trim()) throw new RelayError(400, "The email is empty.");
  return mail;
}

/**
 * An edit of an unsent Relay draft, on the version the editor saw: Alex's own by default, or the desk's (change.by
 * "relay"). A body change keeps the copy it replaced, so Undo puts it back like any of Relay's changes.
 */
export async function editRelayDraft(draftId: string, ownerId: string, updatedAt: string, edit: DraftEdit,
  change: { reason: string; by: HistoryEntry["by"] } = { reason: "Your edit", by: "alex" }): Promise<void> {
  const mail = await checkRelayEdit(draftId, ownerId, updatedAt, edit);
  const changes = { subject: edit.subject, to: edit.to, cc: edit.cc, bcc: edit.bcc, body: edit.body };
  if (edit.body !== undefined && edit.body !== (await editableCopy(mail)).main) await saveDraftBody(draftId, mail, changes, change);
  else await editDraft(mail, { ...changes, body: undefined });
}

// ---------- stock lists ----------

const STOCK_LIST = "/root/denchclaw/scripts-live/scripts/rebattery/stock_list.py";
export type StockFilters = { chemistry: string[]; types: string[]; makes: string[]; minKwh: number | null; countries: string[]; prices: boolean; currency: "GBP" | "EUR" };
export type StockSummary = { file: string; rows: number; total_kwh: number; by_type: Record<string, number>; by_country: Record<string, number>; excluded: Record<string, number>; gaps: unknown[] };

const CHEMS: [RegExp, string][] = [[/\blfp\b|lifepo/i, "LFP"], [/\bnmc\b|\bncm\b/i, "NMC"], [/\bnca\b/i, "NCA"], [/\blto\b/i, "LTO"]];
const TYPES: [RegExp, string][] = [[/\bpacks?\b/i, "pack"], [/\bmodules?\b/i, "module"], [/\bcells?\b/i, "cell"], [/\bcontainers?\b|\bbess\b|\bcabinets?\b/i, "container"]];
const MAKES = ["Volkswagen", "Skoda", "Audi", "Cupra", "Tesla", "Nissan", "Renault", "Hyundai", "Kia", "BMW", "Mercedes", "Jaguar", "Porsche", "MG", "BYD", "Stellantis", "Peugeot", "Fiat", "Toyota", "Volvo", "Polestar", "Ford", "CATL", "LG", "Samsung", "Panasonic"];

/** First guess at the list a buyer wants, from Alex's note and their latest email. Alex confirms or changes it. */
export async function suggestStockFilters(draftId: string, ownerId: string): Promise<StockFilters> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft) throw new RelayError(404, "Not found");
  const [item] = await queryPg<{ context: string; last_text: string | null; note: string }>(
    "select context, last_message->>'text' as last_text, note from relay_item where id = $1", [relayDraft.item_id]);
  const text = `${relayDraft.source_note} ${item?.note ?? ""} ${item?.last_text ?? ""} ${item?.context ?? ""}`;
  return {
    chemistry: CHEMS.filter(([re]) => re.test(text)).map(([, v]) => v),
    types: TYPES.filter(([re]) => re.test(text)).map(([, v]) => v),
    makes: MAKES.filter((m) => new RegExp(`\\b${m}\\b`, "i").test(text)),
    minKwh: null, countries: [], prices: false, currency: /€|eur\b/i.test(text) ? "EUR" : "GBP",
  };
}

/** Builds the buyer stock list (Excel, fixed columns, supplier details stripped) and attaches it to the draft. */
export async function attachStockList(draftId: string, ownerId: string, f: StockFilters): Promise<StockSummary> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  const label = [...f.chemistry, ...f.makes, ...f.types.map((t) => `${t}s`)].join(" ").trim() || "available";
  const day = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const dir = mkdtempSync(join(tmpdir(), "relay-stock-"));
  const out = join(dir, `ReBattery stock - ${label.replace(/[^\w .-]/g, "")} - ${day}.xlsx`);
  const args = [STOCK_LIST, "--out", out, "--title", `ReBattery stock - ${label}`];
  if (f.chemistry.length) args.push("--chemistry", f.chemistry.join(","));
  if (f.types.length) args.push("--type", f.types.join(","));
  if (f.makes.length) args.push("--make", f.makes.join(","));
  if (f.countries.length) args.push("--countries", f.countries.join(","));
  if (f.minKwh != null) args.push("--min-kwh", String(f.minKwh));
  if (f.prices) args.push("--prices", "--currency", f.currency);
  try {
    let summary: StockSummary;
    try {
      const { stdout } = await run("/usr/bin/python3", args, { timeout: 120_000, maxBuffer: 8 << 20 });
      summary = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as StockSummary;
    } catch (error) {
      const code = (error as { code?: number }).code;
      throw new RelayError(code === 2 ? 422 : 502, code === 2 ? "The stock list failed its privacy check (a supplier detail slipped in), so nothing was attached." : "Couldn't build the stock list. Try again.");
    }
    if (!summary.rows) throw new RelayError(404, "No stock matches those filters. Widen them and try again.");
    try {
      await run(MAIL_CLI, ["attachment", "add", relayDraft.mail_message_id, out], { timeout: 60_000, maxBuffer: 4 << 20 });
    } catch {
      throw new RelayError(502, "Built the list but couldn't attach it to the draft. Try again.");
    }
    return summary;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Removes an attachment from an unsent draft. */
export async function detachFile(draftId: string, ownerId: string, sha256: string): Promise<void> {
  const relayDraft = await relayDraftForOwner(draftId, ownerId);
  if (!relayDraft?.mail_message_id) throw new RelayError(404, "Not found");
  try {
    await run(MAIL_CLI, ["attachment", "remove", relayDraft.mail_message_id, sha256], { timeout: 60_000 });
  } catch {
    throw new RelayError(409, "Couldn't remove it. The email may already be sent.");
  }
}

// ---------- Gmail drafts ----------

function gogEnv(): NodeJS.ProcessEnv {
  if (process.env.GOG_KEYRING_PASSWORD) return process.env;
  try { return { ...process.env, GOG_KEYRING_PASSWORD: readFileSync(process.env.GOG_KEYRING_PASSWORD_FILE || KEYRING_PASSWORD_FILE, "utf8").trim() }; } catch { return process.env; }
}

/** Done = no reply needed: marks the thread read and labels it "4 Sorted" in Gmail. It stays in the Gmail inbox. */
/** Done (no reply needed) or, on Follow up, "Don't chase": both label it Sorted in Gmail. A dismissed chase comes back only
 * when they write again (then as Action); the scan never turns it back into a chase. */
export async function markDone(itemId: string, ownerId: string, ownerEmail: string, reason: "user_done" | "no_chase" = "user_done"): Promise<RelayItem | null> {
  const item = await readRelayItem(itemId, ownerId);
  if (!item) throw new RelayError(404, "Not found");
  const args = ["--account", ownerEmail, "--gmail-no-send", "--enable-commands-exact", "gmail.thread.modify", "--no-input", "--json",
    "gmail", "thread", "modify", item.gmail_thread_id, "--remove", "UNREAD,1 Action,3 Follow up", "--add", "4 Sorted"];
  try {
    await run(process.env.GOG_BIN || "gog", args, { env: gogEnv(), timeout: 60_000, maxBuffer: 4 << 20 });
  } catch {
    throw new RelayError(502, "Gmail didn't accept the change. Try again.");
  }
  await queryPg(SKIP_DRAFTS_SQL, [itemId]);
  return updateRelayItem(itemId, ownerId, { status: "done", done_reason: reason });
}

// ---------- access ----------

/** Relay is Alex's alone for now: the page, the nav item and every route check this. */
export const RELAY_OWNER_EMAIL = "alex@rebattery.io";

// ---------- to-dos ----------

/** Accepts a suggested to-do: creates a Work Task (next REB key) in the Backlog project, assigned to the owner. */
export async function acceptTodo(todoId: string, owner: { id: string; email: string }): Promise<{ reb_key: string }> {
  return withPgTransaction(async (tx) => {
    const { rows: [todo] } = await tx.query<{ id: string; title: string; detail: string; state: string; item_id: string | null; headline: string | null; counterpart_name: string | null }>(
      `select t.id, t.title, t.detail, t.state, t.item_id, i.headline, i.counterpart_name from relay_todo t left join relay_item i on i.id = t.item_id
       where t.id = $1 and t.owner_id = $2::uuid for update of t`, [todoId, owner.id]);
    if (!todo) throw new RelayError(404, "Not found");
    if (todo.state !== "suggested") throw new RelayError(409, "Already handled.");
    await tx.query("lock table work_tasks in share row exclusive mode");
    const { rows: [{ next }] } = await tx.query<{ next: number }>("select coalesce(max(substring(reb_key from '^REB-([0-9]+)$')::int), 0) + 1 as next from work_tasks");
    const rebKey = `REB-${next}`; const taskId = `reb-task-${next}`;
    const assignee = ["alex@rebattery.io", "ari@rebattery.io"].includes(owner.email.toLowerCase()) ? owner.email.toLowerCase() : null;
    const { rows: [project] } = await tx.query<{ id: string }>("select id from projects where id = 'reb-project-backlog' and status in ('Planned','In Progress')");
    let title = todo.title;
    const { rows: [dup] } = await tx.query("select 1 from work_tasks where lower(title) = lower($1)", [title]);
    if (dup) title = `${title} (${todo.counterpart_name ?? "Relay"})`;
    await tx.query(`insert into work_tasks (id, reb_key, title, status, project_id, priority, repository, task_details, assignee_email, assignee_id)
      values ($1, $2, $3, 'Planned', $4, 'Medium', 'runtime-only', $5, $6, $7::uuid)`,
      [taskId, rebKey, title, project?.id ?? null, `${todo.detail ? `${todo.detail}\n\n` : ""}${todo.item_id ? `From Relay: ${todo.counterpart_name ?? ""} · ${todo.headline ?? ""}` : "Added in Relay"}`.trim(), assignee, assignee ? owner.id : null]);
    await tx.query("update relay_todo set state = 'accepted', work_task_id = $2, updated_at = now() where id = $1", [todoId, taskId]);
    return { reb_key: rebKey };
  });
}
