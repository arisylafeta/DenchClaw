import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { queryPg, withPgTransaction } from "./postgres";
import { readMailDraft } from "./crm-postgres/mail";
import { identitySignatures, sameVersion, splitCopy } from "./mail-draft-actions";
import { isTeamSender } from "./relay-senders";
import { getSupabaseAdminClient } from "./platform-admin/supabase";
import {
  checkRelayEdit, claimsAttachment, createMailDraft, draftContext, editRelayDraft, readRelayItem, RELAY_OWNER_EMAIL, RelayError, replyAllPeople,
  saveDraftBody, saveDraftOutputs, type RelayItem,
} from "./relay";
import { listingActivity, marketplace as marketplaceAccount, sellerSetup, type ListingRow } from "./relay-context";
import { activityText, stripQuoted } from "./relay-context-core";
import { marketplaceListings, pennyCards, priceDraft, priceStock, stockFits } from "./relay-price";
import { parseFills } from "./relay-price-core";
import type { StockFit } from "./relay-price-types";
import { guardDrafts, threadSides, type GuardDraft } from "./relay-leak";
import { leaks, leakSentence } from "./relay-leak-core";
import { findThreads, knownCosts, lastWritten, linkedThread, relatedThreads } from "./relay-linked";
import { costClashes, sameMailbox } from "./relay-linked-core";
import { addressesOf } from "./relay-people";
import { sendAtProblem } from "./relay-send-time";
import { callSlots } from "./relay-slots-core";
import { chatInbox, chatPerson } from "./relay-chat";
import { chatWant, chatWants } from "./relay-wants";
import { listFiles } from "./relay-files";
import { chatVoice } from "./relay-chat-voice";
import { plainEmail, signOffFor } from "./relay-chat-voice-core";
import { readTokenFor } from "./relay-read";
import { hasPriceMarker, type ToKind } from "./relay-talk-core";
import { draftRows, guardOf, isSent, type TalkRow } from "./relay-talk";
import { cappedSql, checkReadOnlySql, matchesQuery, readDeskArgs, rowsAnswer, SQL_TIMEOUT_MS, type DeskArgs, type DeskDraft, type DeskState } from "./relay-desk-core";

/**
 * Relay behind Alex's Claude chat: the read tools (chatTool) and the guarded writes (chatDeskWrite) the chat connector
 * (scripts/rebattery/relay_chat_mcp.py) calls through /api/relay/internal/chat. The chat writes every email itself; these
 * writes go through the same guarded code as the rest of Relay: the leak guard, history and Undo, version checks, the gap
 * fields and the mail CLI's content policy. Nothing here sends, and nothing creates a Gmail draft.
 */

async function ownItem(itemId: string, ownerId: string): Promise<RelayItem> {
  const item = await readRelayItem(itemId, ownerId);
  if (!item) throw new RelayError(404, "Not found");
  return item;
}

/** The owner the internal calls act for: Relay is Alex's alone. */
export async function deskOwner(): Promise<string> {
  const [owner] = await queryPg<{ id: string }>("select id from crm_users where lower(email) = lower($1)", [RELAY_OWNER_EMAIL]);
  if (!owner) throw new RelayError(404, "No Relay owner");
  return owner.id;
}

/** A write from Alex's Claude chat, on his word; by: whose words they are ("alex" when he gave them). */
type Ctx = { item: RelayItem; ownerId: string; dryRun: boolean; by: "alex" | "relay" };

/** The email's facts, thread, drafts (with versions and prices), the stock that fits with Relay's prices, and the rules. */
export async function deskState(item: RelayItem, ownerId: string): Promise<DeskState> {
  const [ctx, rows, stock, signatures, related, costs, offered] = await Promise.all([
    draftContext(item, ownerId, "(desk)", { background: false, offers: false }),
    draftRows(item.id),
    stockFits(item.id, ownerId).catch((error) => { console.error("relay desk stock", error); return [] as StockFit[]; }),
    identitySignatures(),
    relatedThreads(item, ownerId, 4).catch((error) => { console.error("relay related threads", error); return []; }),
    knownCosts(item),
    lastWritten(item),
  ]);
  const names = new Map(related.map((t) => [t.item_id, t.name ?? t.email]));
  const priced = await priceStock(stock, { askedDelivered: false }).catch(() => []);
  const sides = await threadSides(item.id, ownerId, rows.filter((r) => r.mail_message_id).map((r) => guardOf(r)), stock);
  const drafts: DeskDraft[] = rows.filter((r) => r.mail_message_id).map((r) => ({
    id: r.id, role: r.role, title: r.title, to: r.to_emails, cc: r.cc_emails, bcc: r.bcc_emails, subject: r.subject,
    body: splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main,
    version: r.updated_at ? new Date(r.updated_at).toISOString() : null, to_kind: sides.kinds.get(r.id) ?? r.to_kind ?? "other",
    send_mode: r.send_mode, send_at: r.send_at, included: r.role === "primary" || r.included,
    waiting_to_send: !!(r.mail_state === "draft" && r.scheduled?.at), sent: isSent(r),
    fills: parseFills(r.fills).map(({ key, label, value, by, basis, working, warnings }) => ({ key, label, value, by, basis, working, warnings })),
    thread_of: r.item_id === item.id ? null : names.get(r.item_id) ?? r.to_emails[0] ?? "their",
    warnings: (sides.kinds.get(r.id) ?? r.to_kind) === "buyer" && !isSent(r) ? costClashes(`${splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main}${r.role === "primary" ? `\n${offered}` : ""}`, costs) : [],
  }));
  const deal = item.deal ?? null;
  // Who the reply goes from: the draft's sender once there is one (Alex may have switched it), else Relay's pick.
  const from = rows.find((r) => r.role === "primary" && r.mail_message_id)?.identity_key ?? ctx.identity;
  return {
    item: {
      id: item.id, who: { name: item.counterpart_name, email: item.counterpart_email, company: item.company }, contact_type: item.contact_type,
      situation: item.situation, headline: item.headline, tab: item.tab, waiting_since: item.waiting_since,
      sending_as: from === "supply" ? "supply@rebattery.io (ReBattery's seller inbox)" : from === "buy" ? "buy@rebattery.io (ReBattery's buyer inbox)" : "Alex's own address",
      reply_to: ctx.to || null,
      team_inbox: isTeamSender(from) ? `${from}@rebattery.io` : null,
      deal: item.bulk_listing_id ? { label: item.deal_label, summary: deal?.summary ?? null, quantity: deal?.quantity ?? null, status: deal?.status ?? null, price: deal?.price ?? null, stage: deal?.stage ?? null } : null,
    },
    thread: ctx.messages.map((m) => ({
      message_id: m.id, direction: m.direction ?? "", from: m.from_email, to: m.to_emails, cc: m.cc_emails, at: m.at, subject: m.subject,
      text: stripQuoted(m.body_text ?? "").slice(0, 4000), has_files: !!m.has_files,
    })),
    others: await otherEmails(item, ownerId),
    ...(await personHistory(item, ownerId)),
    drafts,
    related,
    costs,
    stock: stock.map((s, i) => ({
      key: s.key, label: s.label, kind: s.kind, kwh: s.kwh, year: s.year, soh: s.soh, cost: s.cost, listed: s.listed,
      supplier: { name: s.supplier.name, country: s.supplier.country },
      relay_price: priced[i] ? { value: priced[i].value, basis: priced[i].basis, working: priced[i].working, warnings: priced[i].warnings } : null,
    })),
    rules: ctx.rules,
  };
}

/**
 * The conversation with this person outside this thread: their and our latest emails on other threads (any of our inboxes)
 * and their WhatsApp chat, so a draft answers the conversation as it stands now, not as this thread left it.
 */
async function personHistory(item: RelayItem, ownerId: string): Promise<Pick<DeskState, "history" | "whatsapp">> {
  const addresses = await addressesOf(ownerId, item.counterpart_email);
  if (!addresses.length) return {};
  const until = new Date().toISOString();
  const mail = await queryPg<{ at: string; direction: string; from_email: string | null; subject: string | null; body_text: string | null }>(
    `select coalesce(sent_at, accepted_at, created_at)::text as at, direction, from_email, subject, left(body_text, 4000) as body_text
       from mail_message
      where state in ('accepted', 'received', 'frozen') and thread_id is distinct from $2
        and coalesce(sent_at, accepted_at, created_at) > now() - interval '45 days' and coalesce(sent_at, accepted_at, created_at) <= $3::timestamptz
        and (lower(from_email) = any($1) or exists (select 1 from unnest(coalesce(to_emails, '{}') || coalesce(cc_emails, '{}')) a where lower(a) = any($1)))
      order by coalesce(sent_at, accepted_at, created_at) desc limit 6`, [addresses, item.mail_thread_id, until]);
  const whatsapp = await queryPg<{ at: string; direction: string; body: string | null }>(
    `select m.occurred_at::text as at, m.direction, left(m.body, 1000) as body
       from whatsapp_message m
       join whatsapp_thread_member tm on tm.thread_id = m.thread_id
       join whatsapp_identity_link l on l.identity_id = tm.identity_id and (l.valid_to is null or l.valid_to > now())
       join crm_people p on p.id = l.person_id
      where lower(p.email) = any($1) and m.deleted_at is null and coalesce(m.body, '') <> ''
        and m.occurred_at > now() - interval '45 days' and m.occurred_at <= $2::timestamptz
      order by m.occurred_at desc limit 10`, [addresses, until]).catch(() => []);
  return {
    history: mail.map((m) => ({ at: m.at, direction: m.direction, from: m.from_email, subject: m.subject, text: stripQuoted(m.body_text ?? "") })),
    whatsapp: whatsapp.map((w) => ({ at: w.at, direction: w.direction, text: w.body ?? "" })),
  };
}

/** The same person's other emails still waiting on Alex (open, or drafted and unsent), on other threads and from any of
 * their addresses, newest first. */
async function otherEmails(item: RelayItem, ownerId: string): Promise<NonNullable<DeskState["others"]>> {
  const addresses = await addressesOf(ownerId, item.counterpart_email);
  if (!addresses.length) return [];
  const rows = await queryPg<{ id: string; last_message: RelayItem["last_message"]; headline: string }>(
    `select id, last_message, headline from relay_item where owner_id = $1::uuid and id <> $2 and status in ('open', 'review')
       and lower(counterpart_email) = any($3) order by updated_at desc limit 5`, [ownerId, item.id, addresses]);
  return rows.filter((r) => r.last_message?.direction === "inbound").map((r) => ({
    item_id: r.id, subject: r.headline, at: r.last_message?.at ?? null, text: stripQuoted(r.last_message?.text ?? "").slice(0, 3000),
  }));
}

/** The tools Alex's own Claude chats get (relay_chat_mcp.py): read only, across all his emails, no desk run or open email. */
export const CHAT_TOOLS = ["relay_inbox", "relay_email", "relay_person", "relay_threads", "relay_call_slots", "crm_query", "marketplace_account",
  "marketplace_listings", "marketplace_deal", "penny_price", "relay_wants", "relay_want", "relay_files", "relay_voice"] as const;
export type ChatTool = (typeof CHAT_TOOLS)[number];
export const isChatTool = (v: unknown): v is ChatTool => typeof v === "string" && (CHAT_TOOLS as readonly string[]).includes(v);

const str = (a: Record<string, unknown>, key: string) => (typeof a[key] === "string" ? (a[key] as string).trim() : "");

/** One tool call from a chat. Shared look-ups check their arguments as the desk does; nothing here writes. */
export async function chatTool(tool: ChatTool, raw: unknown): Promise<string> {
  const ownerId = await deskOwner();
  const a = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  switch (tool) {
    case "relay_wants": {
      const lane = a.lane === "one_off" || a.lane === "bulk" ? a.lane : "all";
      const limit = typeof a.limit === "number" && a.limit >= 1 ? Math.min(Math.round(a.limit), 60) : 25;
      return JSON.stringify(await chatWants(lane, limit));
    }
    case "relay_want": {
      const ref = str(a, "ref");
      if (!ref) throw new RelayError(400, "ref is required: the want's code, like W-7f3a (from relay_wants).");
      return JSON.stringify(await chatWant(ref.slice(0, 80)));
    }
    case "relay_inbox": {
      const limit = typeof a.limit === "number" && a.limit >= 1 ? Math.min(Math.round(a.limit), 40) : 15;
      return JSON.stringify(await chatInbox(ownerId, limit));
    }
    case "relay_voice": {
      const id = str(a, "item_id");
      if (!id) throw new RelayError(400, "item_id is required (from relay_inbox or relay_person).");
      return JSON.stringify(await chatVoice(ownerId, id));
    }
    case "relay_files": {
      const id = str(a, "item_id");
      if (!id) throw new RelayError(400, "item_id is required (from relay_inbox or relay_person).");
      await ownItem(id, ownerId);
      return JSON.stringify(await listFiles(id));
    }
    case "relay_email": {
      const id = str(a, "item_id");
      if (!id) throw new RelayError(400, "item_id is required (from relay_inbox or relay_person).");
      const item = await ownItem(id, ownerId);
      const state = await deskState(item, ownerId);
      // The chat's proof of reading: relay_write and relay_add_email need it (relay-read.ts).
      const token = await readTokenFor(item);
      return JSON.stringify({ ...(token ? { read_token: token } : {}), ...state });
    }
    case "relay_person": {
      const who = str(a, "who");
      if (!who) throw new RelayError(400, "who is required: an email address, name or company.");
      return JSON.stringify(await chatPerson(ownerId, who.slice(0, 200), str(a, "about").slice(0, 300)));
    }
    case "relay_threads": {
      const checked = readDeskArgs("relay_threads", a);
      if (!checked.ok) throw new RelayError(400, checked.why);
      const threads = await findThreads(ownerId, "", checked.args.person, checked.args.about, 8);
      return threads.length ? JSON.stringify(threads) : `Alex has no Relay thread with "${checked.args.person}".`;
    }
    case "relay_call_slots": {
      const checked = readDeskArgs("relay_call_slots", a);
      if (!checked.ok) throw new RelayError(400, checked.why);
      const slots = callSlots({ busy: checked.args.busy, now: new Date(), theirZone: checked.args.their_timezone, minutes: checked.args.minutes });
      return slots.length ? JSON.stringify(slots) : "No free slot in the next ten weekdays under Alex's rules.";
    }
    default: {
      const checked = readDeskArgs(tool, a);
      if (!checked.ok) throw new RelayError(400, checked.why);
      switch (tool) {
        case "crm_query": return crmQuery((checked.args as DeskArgs["crm_query"]).sql);
        case "marketplace_account": {
          const found = await marketplaceAccount((checked.args as DeskArgs["marketplace_account"]).email);
          return found ? JSON.stringify(found) : "Couldn't read the marketplace just now.";
        }
        case "marketplace_listings": {
          const q = checked.args as DeskArgs["marketplace_listings"];
          const { listings, errors } = await marketplaceListings(q.query, q.limit);
          return JSON.stringify({
            listings: listings.map((c) => ({ id: c.key.replace(/^listing:/, ""), title: c.title, seller: c.seller, make: c.make, model: c.model, kwh: c.kwh, price: c.price, currency: c.currency, country: c.country, year: c.year, soh: c.soh, link: c.href })),
            note: errors.length ? errors.join(" ") : undefined,
          });
        }
        case "marketplace_deal": return marketplaceRecord((checked.args as DeskArgs["marketplace_deal"]).id);
        case "penny_price": {
          const battery = (checked.args as DeskArgs["penny_price"]).battery;
          const cards = (await pennyCards()).filter((c) => matchesQuery(`${c.battery_key} ${c.battery} ${c.segment}`, battery)).slice(0, 5);
          return cards.length ? JSON.stringify(cards) : `Penny has no price card matching "${battery}".`;
        }
      }
    }
  }
  throw new RelayError(400, "Unknown tool.");
}

/**
 * Writing from Alex's Claude chat: the desk's own guarded write tools (the reply, a draft change, an email that goes with
 * it), with the same checks (versions, the buyer/supplier guard, pricing). by "alex" when the words are his, so the
 * edit counts as his (a lesson for the voice).
 */
export async function chatDeskWrite(itemId: string, tool: "relay_write_reply" | "relay_update_draft" | "relay_add_email", raw: Record<string, unknown>,
  by: "alex" | "relay", dryRun: boolean, identity?: string | null): Promise<string> {
  // identity: who it will go from (alex, buy, supply, hello), so the sign-off matches ("The ReBattery team" for buy@ and supply@).
  const args = { ...raw, ...(typeof raw.body === "string" ? { body: signOffFor(plainEmail(raw.body), identity) } : {}) };
  const checked = readDeskArgs(tool, args);
  if (!checked.ok) throw new RelayError(400, checked.why);
  const ownerId = await deskOwner();
  const ctx: Ctx = { item: await ownItem(itemId, ownerId), ownerId, dryRun, by };
  if (tool === "relay_write_reply") return writeReply(ctx, checked.args as DeskArgs["relay_write_reply"]);
  if (tool === "relay_update_draft") return updateDraft(ctx, checked.args as DeskArgs["relay_update_draft"]);
  return addEmail(ctx, checked.args as DeskArgs["relay_add_email"]);
}

// ---------- the write tools ----------

const dry = (would: string) => `DRY RUN, nothing was changed. Would: ${would}`;
const mainOf = async (r: TalkRow) => splitCopy(r.body_text, (await identitySignatures()).get(r.identity_key ?? "") ?? null).main;

/** What the leak guard says about one Relay email as it would be after this change, checked against everything on the thread. */
async function guard(ctx: Ctx, rows: TalkRow[], target: GuardDraft): Promise<{ kind: ToKind; refusal: string | null }> {
  const planned = [...rows.filter((r) => r.mail_message_id && r.id !== target.id).map((r) => guardOf(r)), target];
  const sides = await threadSides(ctx.item.id, ctx.ownerId, planned);
  const kind = sides.kinds.get(target.id) ?? "other";
  const problems = leaks({ toKind: kind, body: target.body }, sides.facts);
  return { kind, refusal: problems.length ? `${leakSentence(target.to.join(", ") || "them", problems)} Rewrite it without that.` : null };
}

/** The draft as it is after a change, for the tool's answer: its id, version and Relay's prices. */
async function after(draftId: string, note: string, itemId?: string): Promise<string> {
  const row = (await draftRows(itemId ?? (await queryPg<{ item_id: string }>("select item_id from relay_draft where id = $1", [draftId]))[0]?.item_id ?? "")).find((r) => r.id === draftId);
  if (!row) return note;
  const fills = parseFills(row.fills).map((f) => ({ key: f.key, label: f.label, value: f.value, by: f.by, working: f.working }));
  return JSON.stringify({ done: note, draft_id: row.id, version: row.updated_at ? new Date(row.updated_at).toISOString() : null, prices: fills });
}

/** Prices a buyer-side draft that carries price markers. A supplier email never gets the buyer's price. */
async function priceIfMarked(ctx: Ctx, draftId: string, kind: ToKind, body: string): Promise<string> {
  if (kind === "supplier" || !hasPriceMarker(body)) return "";
  try {
    await priceDraft(draftId, ctx.ownerId);
    return " Priced it.";
  } catch (error) {
    if (!(error instanceof RelayError)) console.error("relay desk pricing", error);
    return " Couldn't work out the prices just now; the price gaps are still open.";
  }
}

/** How many files are on a draft's email (Relay attached them: a cleaned file, a stock list or Alex's upload). */
async function draftFileCount(mailMessageId: string | null | undefined): Promise<number> {
  if (!mailMessageId) return 0;
  const [row] = await queryPg<{ files: number }>(
    "select coalesce(jsonb_array_length(case when jsonb_typeof(personalization->'attachments') = 'array' then personalization->'attachments' end), 0)::int as files from mail_message where id = $1",
    [mailMessageId]);
  return row?.files ?? 0;
}

async function writeReply(ctx: Ctx, a: DeskArgs["relay_write_reply"]): Promise<string> {
  const rows = await draftRows(ctx.item.id);
  const primary = rows.find((r) => r.role === "primary" && r.mail_message_id && !isSent(r));
  if (claimsAttachment(a.body) && !(primary && (claimsAttachment(await mainOf(primary)) || (await draftFileCount(primary.mail_message_id)) > 0))) {
    throw new RelayError(422, "Nothing can be attached from here. Don't say a file is attached; say Alex will send it, and suggest a to-do.");
  }
  if (primary) {
    if (primary.scheduled) throw new RelayError(409, "The reply is waiting to send. Alex has to cancel the send before it can change.");
    const { kind, refusal } = await guard(ctx, rows, guardOf(primary, a.body));
    if (refusal) throw new RelayError(422, refusal);
    const mail = await readMailDraft(primary.mail_message_id!, ctx.ownerId);
    if (!mail || mail.state !== "draft") throw new RelayError(409, "The reply has already gone.");
    if (ctx.dryRun) return dry(`replace the reply ${primary.id} to ${primary.to_emails.join(", ")} (Undo keeps the old copy)${a.subject ? `, subject "${a.subject}"` : ""}${hasPriceMarker(a.body) && kind !== "supplier" ? ", then price it" : ""}.\n--- new body ---\n${a.body}`);
    await saveDraftBody(primary.id, mail, { body: a.body, subject: a.subject }, { reason: a.reason, by: ctx.by });
    return after(primary.id, `Replaced the reply.${await priceIfMarked(ctx, primary.id, kind, a.body)}`);
  }
  const draftCtx = await draftContext(ctx.item, ctx.ownerId, a.reason, { background: false, offers: false });
  const { refusal } = await guard(ctx, rows, { id: "new:reply", role: "primary", to_kind: null, to: [draftCtx.to], body: a.body });
  if (refusal) throw new RelayError(422, refusal);
  if (ctx.dryRun) {
    const [cc] = ctx.item.mail_thread_id ? await queryPg<{ people: string[] }>(`select ${replyAllPeople("$1")} as people`, [ctx.item.mail_thread_id]) : [];
    const copied = (cc?.people ?? []).filter((p) => p !== draftCtx.to.toLowerCase());
    return dry(`create the reply as ${draftCtx.identity} to ${draftCtx.to}${copied.length ? `, cc ${copied.join(", ")}` : ""} on the thread${a.subject ? `, subject "${a.subject}"` : ""}${hasPriceMarker(a.body) ? ", then price it" : ""}.\n--- body ---\n${a.body}`);
  }
  await saveDraftOutputs(ctx.item, ctx.ownerId, a.reason, draftCtx, { subject: a.subject ?? "", body: a.body, log: ["Written by Relay's desk"] }, [], "desk", true, { keepTodos: true });
  const [made] = await queryPg<{ id: string }>("select id from relay_draft where item_id = $1 and role = 'primary' and state = 'draft' order by created_at desc limit 1", [ctx.item.id]);
  return made ? after(made.id, "Wrote the reply.") : "Wrote the reply.";
}

async function updateDraft(ctx: Ctx, a: DeskArgs["relay_update_draft"]): Promise<string> {
  await knownAddresses(ctx, [...(a.to ?? []), ...(a.cc ?? []), ...(a.bcc ?? [])]);
  const rows = await draftRows(ctx.item.id);
  const row = rows.find((r) => r.id === a.draft_id && r.mail_message_id);
  if (!row) throw new RelayError(404, "That draft isn't on this email. Call relay_state for the ids.");
  if (isSent(row)) throw new RelayError(409, "That email has already gone.");
  const current = await mainOf(row);
  const body = a.body ?? current;
  if (a.body !== undefined && claimsAttachment(a.body) && !claimsAttachment(current) && (await draftFileCount(row.mail_message_id)) === 0) {
    throw new RelayError(422, "Nothing can be attached from here. Don't say a file is attached; say Alex will send it.");
  }
  const { kind, refusal } = await guard(ctx, rows, { ...guardOf(row, body), to: a.to ?? row.to_emails });
  if (refusal) throw new RelayError(422, refusal);
  const edit = { body: a.body, subject: a.subject, to: a.to, cc: a.cc, bcc: a.bcc };
  if (ctx.dryRun) {
    await checkRelayEdit(row.id, ctx.ownerId, a.version, edit);
    const what = [a.body !== undefined && "the text", a.subject !== undefined && `the subject to "${a.subject}"`, a.to && `To to ${a.to.join(", ")}`, a.cc && `Cc to ${a.cc.join(", ") || "nobody"}`, a.bcc && `Bcc to ${a.bcc.join(", ") || "nobody"}`].filter(Boolean).join(", ");
    return dry(`change ${what} of "${row.title}" (${row.id}), recorded as Relay's change so Undo works.${a.body !== undefined ? `\n--- new body ---\n${a.body}` : ""}`);
  }
  await editRelayDraft(row.id, ctx.ownerId, a.version, edit, { reason: a.reason, by: ctx.by });
  return after(row.id, `Updated "${row.title}".${await priceIfMarked(ctx, row.id, kind, body)}`);
}

/**
 * Refuses an address Relay has never seen: not a CRM contact, never a sender, not copied on an email they sent on this
 * thread (our own sends don't count: a wrong address would vouch for itself). Gmail search results drop the dots in
 * addresses (rickimayhew@ for ricki.mayhew@), and a made-up address bounces.
 */
async function knownAddresses(ctx: Ctx, addresses: string[]): Promise<void> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) return;
  const known = new Set((await queryPg<{ a: string }>(
    `select a from unnest($1::text[]) a where exists (select 1 from crm_people p where lower(p.email) = a)
       or exists (select 1 from mail_message m where m.direction = 'inbound' and lower(m.from_email) = a)
       or exists (select 1 from mail_message m where m.thread_id = $2 and m.direction = 'inbound' and (lower(m.from_email) = a or a = any(select lower(x) from unnest(m.to_emails || m.cc_emails) x)))`,
    [wanted, ctx.item.mail_thread_id ?? ""])).map((r) => r.a));
  const unknown = wanted.filter((a) => !known.has(a));
  if (!unknown.length) return;
  const domains = [...new Set(unknown.map((a) => a.split("@")[1]).filter(Boolean))];
  const near = (await queryPg<{ a: string }>(
    `select distinct lower(email) as a from crm_people where split_part(lower(email), '@', 2) = any($1) limit 6`, [domains])).map((r) => r.a);
  throw new RelayError(422, `Relay has never had an email from ${unknown.join(", ")}, and it isn't a CRM contact, so it may bounce. Gmail search drops the dots in addresses: take the address from the CRM (crm_people) or from the From line of an email they sent.${near.length ? ` Known addresses there: ${near.join(", ")}.` : ""} If none fits, ask Alex.`);
}

async function addEmail(ctx: Ctx, a: DeskArgs["relay_add_email"]): Promise<string> {
  if (claimsAttachment(a.body)) throw new RelayError(422, "Nothing can be attached from here. Don't say a file is attached.");
  if (a.reply_on) return addOnThread(ctx, a, a.reply_on);
  await knownAddresses(ctx, [a.to]);
  if (a.send_at) {
    const problem = sendAtProblem(new Date(a.send_at));
    if (problem) throw new RelayError(400, problem);
  }
  const rows = await draftRows(ctx.item.id);
  const { kind, refusal } = await guard(ctx, rows, { id: "new:email", role: "follow", to_kind: a.to_kind, to: [a.to], body: a.body });
  if (refusal) throw new RelayError(422, refusal);
  const counterpart = (ctx.item.counterpart_email ?? "").toLowerCase();
  // A chase to the person on this thread goes on the thread, as the reply does; anything else is a new email from Alex.
  const onThread = a.on_thread && !!ctx.item.mail_thread_id && a.to.toLowerCase() === counterpart;
  const title = (a.why || a.subject).slice(0, 120);
  if (ctx.dryRun) return dry(`add a linked email "${title}" to ${a.to} (${kind}), ${a.send_mode}${a.send_at ? ` at ${a.send_at}` : ""}${onThread ? ", on this thread" : ", as a new email from Alex"}.\nSubject: ${a.subject}\n--- body ---\n${a.body}`);
  const draftCtx = onThread ? await draftContext(ctx.item, ctx.ownerId, "(desk)", { background: false, offers: false }) : null;
  const subject = onThread ? (() => {
    const s = (draftCtx!.messages[0]?.subject ?? ctx.item.headline ?? "").trim();
    return /^re:/i.test(s) ? s : `Re: ${s}`;
  })() : a.subject;
  const mailId = await createMailDraft({ identity: onThread ? draftCtx!.identity : "alex", to: [a.to], replyAll: false, thread: onThread ? ctx.item.mail_thread_id : null, subject, body: a.body });
  const [made] = await queryPg<{ id: string }>(
    `insert into relay_draft (item_id, role, position, title, why, mail_message_id, source_note, original_body, origin, send_mode, send_at, included, to_kind)
     values ($1, 'follow', (select coalesce(max(position), 0) + 1 from relay_draft where item_id = $1), $2, $3, $4, $5, $6, 'desk', $7, $8, true, $9) returning id`,
    [ctx.item.id, title, a.why, mailId, "Relay's desk", a.body, a.send_mode, a.send_at, kind]);
  return after(made.id, `Added "${title}" to ${a.to}.${await priceIfMarked(ctx, made.id, kind, a.body)}`);
}

/**
 * relay_add_email with reply_on: the email goes on that person's own thread. It is the reply there (its own page shows it),
 * and it also shows beside this one, ticked to go with it. A reply already waiting there is changed, never doubled, and one
 * Alex wrote himself only when he asks for it in the chat. An answered thread gets it as a linked email of this one, on the
 * thread, so it isn't opened again. Checked by the leak guard on both emails. Never sends.
 */
async function addOnThread(ctx: Ctx, a: DeskArgs["relay_add_email"], replyOn: string): Promise<string> {
  if (replyOn === ctx.item.id) throw new RelayError(400, "That's this email's own thread: use relay_write_reply, or on_thread for a chase.");
  const target = await readRelayItem(replyOn, ctx.ownerId);
  const thread = await linkedThread(ctx.ownerId, replyOn);
  if (!target?.mail_thread_id || !thread) throw new RelayError(404, "No thread with that id. Use a Thread id from relay_state or relay_threads.");
  const there = await draftContext(target, ctx.ownerId, a.why || "(desk)", { background: false, offers: false });
  if (!sameMailbox(there.to, a.to)) throw new RelayError(422, `A reply on that thread goes to ${there.to}, not ${a.to}. Pick the thread with the right person, or leave reply_on out for a new email.`);
  if (a.send_at) {
    const problem = sendAtProblem(new Date(a.send_at));
    if (problem) throw new RelayError(400, problem);
  }
  const rows = await draftRows(ctx.item.id);
  const waiting = thread.draft;
  const draft: GuardDraft = { id: waiting?.draft_id ?? "new:email", role: "follow", to_kind: a.to_kind, to: [there.to], body: a.body };
  const { refusal } = await guard(ctx, rows, draft);
  if (refusal) throw new RelayError(422, refusal);
  const onTheirs = [...(await guardDrafts(target.id)).filter((d) => d.id !== draft.id), { ...draft, role: "primary" as const }];
  const theirSides = await threadSides(target.id, ctx.ownerId, onTheirs);
  const problems = leaks({ toKind: theirSides.kinds.get(draft.id) ?? a.to_kind, body: a.body }, theirSides.facts);
  if (problems.length) throw new RelayError(422, `${leakSentence(there.to, problems)} Rewrite it without that.`);

  const title = (a.why || `Reply to ${thread.name ?? there.to}`).slice(0, 120);
  const link = (id: string) => queryPg(
    "update relay_draft set linked_item_id = $2, why = $3, to_kind = $4, send_mode = $5, send_at = $6, included = true, updated_at = now() where id = $1",
    [id, ctx.item.id, title, a.to_kind, a.send_mode, a.send_at]);

  if (waiting) {
    if (waiting.waiting_to_send) throw new RelayError(409, "The reply there is waiting to send. Alex has to cancel it before it can change.");
    if (waiting.linked_item_id && waiting.linked_item_id !== ctx.item.id) {
      const other = await readRelayItem(waiting.linked_item_id, ctx.ownerId);
      if (other && other.status !== "done") throw new RelayError(409, "The reply there already goes with another of Alex's emails. Tell Alex what to add to it.");
    }
    if (!a.draft_version) throw new RelayError(409, `A reply is already waiting there. Pass draft_version ${waiting.version} and the whole text: keep what it says and add yours.\n--- it says ---\n${waiting.body}`);
    if (!sameVersion(waiting.version, a.draft_version)) throw new RelayError(409, `The reply there changed since you read it. It is now version ${waiting.version}:\n${waiting.body}`);
    if (ctx.dryRun) return dry(`change the reply waiting on ${there.to}'s thread "${thread.subject}" and send it with this one (${a.send_mode}).\n--- new body ---\n${a.body}`);
    const mail = await mailOf(waiting.draft_id, ctx.ownerId);
    await saveDraftBody(waiting.draft_id, mail, { body: a.body }, { reason: title, by: ctx.by });
    await link(waiting.draft_id);
    return after(waiting.draft_id, `Changed the reply waiting on ${there.to}'s thread; it goes with this one.`, ctx.item.id);
  }
  if (ctx.dryRun) return dry(`write the reply on ${there.to}'s thread "${thread.subject}" and send it with this one (${a.send_mode}).\n--- body ---\n${a.body}`);
  if (target.status !== "done") {
    await saveDraftOutputs(target, ctx.ownerId, title, there, { subject: "", body: a.body, log: ["Written by Relay's desk, to go with another email"] }, [], "desk", true, { keepTodos: true });
    const [made] = await queryPg<{ id: string }>("select id from relay_draft where item_id = $1 and role = 'primary' and state = 'draft' order by created_at desc limit 1", [target.id]);
    if (!made) throw new RelayError(502, "Couldn't save the reply on that thread. Try again.");
    await link(made.id);
    return after(made.id, `Wrote the reply on ${there.to}'s thread; it goes with this one.`, ctx.item.id);
  }
  const subject = thread.subject.trim();
  const mailId = await createMailDraft({ identity: there.identity, to: [there.to], replyAll: true, thread: target.mail_thread_id, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`, body: a.body });
  const [made] = await queryPg<{ id: string }>(
    `insert into relay_draft (item_id, role, position, title, why, mail_message_id, source_note, original_body, origin, send_mode, send_at, included, to_kind)
     values ($1, 'follow', (select coalesce(max(position), 0) + 1 from relay_draft where item_id = $1), $2, '', $3, $4, $5, 'desk', $6, $7, true, $8) returning id`,
    [ctx.item.id, title, mailId, "Relay's desk", a.body, a.send_mode, a.send_at, a.to_kind]);
  return after(made.id, `Added "${title}" on ${there.to}'s thread.`);
}

async function mailOf(draftId: string, ownerId: string) {
  const [row] = await queryPg<{ mail_message_id: string }>("select mail_message_id from relay_draft where id = $1", [draftId]);
  const mail = row && await readMailDraft(row.mail_message_id, ownerId);
  if (!mail || mail.state !== "draft") throw new RelayError(409, "That reply has already gone.");
  return mail;
}

// ---------- the read tools ----------

/** One checked SELECT in a READ ONLY transaction with a statement timeout and a row cap. Postgres's error goes back to the desk. */
async function crmQuery(sql: string): Promise<string> {
  const checked = checkReadOnlySql(sql);
  if (!checked.ok) throw new RelayError(400, checked.why);
  try {
    const rows = await withPgTransaction(async (tx) => {
      await tx.query("set transaction read only");
      await tx.query(`set local statement_timeout = ${SQL_TIMEOUT_MS}`);
      return (await tx.query<Record<string, unknown>>(cappedSql(checked.sql))).rows;
    });
    return rowsAnswer(rows);
  } catch (error) {
    const pg = error as { code?: string; message?: string };
    if (typeof pg.code === "string" && /^[0-9A-Z]{5}$/.test(pg.code)) throw new RelayError(400, `The database said: ${pg.message ?? pg.code}`);
    throw error;
  }
}

/** A marketplace listing or deal by id, read live from the platform. Read only. */
async function marketplaceRecord(id: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new RelayError(400, "That isn't a listing or deal id.");
  const db = getSupabaseAdminClient() as unknown as SupabaseClient;
  for (const table of ["listings", "deals"] as const) {
    const { data, error } = await db.from(table).select("*").eq("id", id).limit(1).abortSignal(AbortSignal.timeout(4000));
    if (error) {
      // A malformed id for that table (uuid columns) is just "not this table".
      if (/invalid input syntax/i.test(error.message)) continue;
      throw new RelayError(502, `Couldn't read the marketplace: ${error.message}`);
    }
    if (!data?.length) continue;
    if (table === "deals") return JSON.stringify({ kind: "deal", record: data[0] });
    // A listing comes with what has happened on it and its seller's setup, so a reply never asks Alex for either.
    const row = data[0] as ListingRow & { supplier_account_id: string | null };
    const signal = AbortSignal.timeout(5000);
    const [activity, seller] = await Promise.all([
      listingActivity(db, [row], signal).then((m) => m.get(row.id) ?? null).catch(() => null),
      row.supplier_account_id ? (async () => {
        const { data: acct } = await db.from("accounts").select("stripe_connect_status").eq("id", row.supplier_account_id!).limit(1).abortSignal(signal);
        return sellerSetup(db, row.supplier_account_id!, (acct?.[0] as { stripe_connect_status?: string } | undefined)?.stripe_connect_status ?? null, signal);
      })().catch(() => null) : Promise.resolve(null),
    ]);
    return JSON.stringify({ kind: "listing", record: row, activity, activity_text: activity ? activityText(activity) : "couldn't read activity", seller_setup: seller });
  }
  return `No marketplace listing or deal has the id ${id}.`;
}
