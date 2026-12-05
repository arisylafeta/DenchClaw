import "server-only";
import { queryPg } from "./postgres";
import { listRelayItems, type RelayItem } from "./relay";
import { stripQuoted } from "./relay-context-core";
import { findThreads } from "./relay-linked";
import { addressesOf } from "./relay-people";
import { listWaiting } from "./relay-rank";
import type { RankBand } from "./relay-rank-core";
import { draftRows } from "./relay-talk";

/**
 * Relay for Alex's own Claude chats, the reading part: his morning list (who is waiting, best first, with every draft
 * Relay has ready and the to-dos that go with it, then the people he is waiting on) and everything on one person. The
 * chat connector (scripts/rebattery/relay_chat_mcp.py) calls these through /api/relay/internal/chat/tools. Nothing here
 * writes or sends.
 */

const BANDS: RankBand[] = ["now", "today", "week", "later"];
const BODY_MAX = 4000;
const THEIRS_MAX = 1500;

type ItemRow = Pick<RelayItem, "id" | "counterpart_name" | "counterpart_email" | "headline" | "context" | "last_message" | "tab" | "status" | "waiting_since" | "mail_thread_id"> & { overdue_since: string | null };

const theirs = (i: ItemRow) => i.last_message ? {
  at: i.last_message.at, from_them: i.last_message.direction === "inbound",
  text: stripQuoted(i.last_message.text ?? "").slice(0, THEIRS_MAX),
} : null;

async function itemsByIds(ids: string[]): Promise<ItemRow[]> {
  if (!ids.length) return [];
  return queryPg<ItemRow>(
    `select id, counterpart_name, counterpart_email, headline, context, last_message, tab, status, waiting_since, mail_thread_id, overdue_since
       from relay_item where id = any($1)`, [ids]);
}

/** The emails Relay has ready on these items (the reply first, then the emails that go with it), each with the version to edit or approve. */
async function draftsFor(itemIds: string[]) {
  const all = await Promise.all(itemIds.map((id) => draftRows(id)));
  return all.flat().filter((d) => d.mail_message_id && d.state !== "skipped").map((d) => ({
    draft_id: d.id, item_id: d.item_id, kind: d.role === "primary" ? "reply" : "goes with it", title: d.title || null,
    from: d.from_email, to: d.to_emails, cc: d.cc_emails, subject: d.subject, version: d.updated_at,
    to_kind: d.to_kind, send_mode: d.send_mode, send_at: d.send_at, included: d.included,
    body: (d.body_text ?? "").slice(0, BODY_MAX),
  }));
}

async function todosFor(itemIds: string[]) {
  if (!itemIds.length) return [];
  return queryPg<{ id: string; item_id: string; title: string; detail: string | null; kind: string; state: string }>(
    `select id, item_id, title, detail, kind, state from relay_todo where item_id = any($1) and state in ('suggested', 'accepted') order by created_at`, [itemIds]);
}

/**
 * The morning list: everyone waiting on Alex, best first. The top `limit` come in full, with what Relay has ready; the rest
 * as one line each, so nobody waiting drops out of view. Then the people Alex is waiting on.
 */
export async function chatInbox(ownerId: string, limit = 30) {
  const view = await listWaiting(ownerId);
  const all = BANDS.flatMap((band) => view.bands[band].map((row) => ({ band, row })));
  const ranked = all.slice(0, limit);
  const waiting = await Promise.all(ranked.map(async ({ band, row }, i) => {
    const ids = [...new Set([...row.itemIds, ...row.reviewIds])];
    const [items, drafts, todos] = await Promise.all([itemsByIds(ids), draftsFor(ids), todosFor(ids)]);
    return {
      rank: i + 1, band, name: row.name, company: row.company, contact_type: row.contactType, tag: row.tag, why: row.why,
      ask: row.ask, waited: row.waited, waiting_since: row.waitingSince, emails_waiting: row.emails,
      emails: items.map((it) => ({
        item_id: it.id, email: it.counterpart_email, subject: it.headline, summary: it.context, overdue_since: it.overdue_since,
        newest: theirs(it),
      })),
      drafts, todos,
    };
  }));
  // Emails that aged out while the sender was still waiting on an answer (the scan's done_reason "dropped"), newest
  // first, leaving out anyone already on the list above.
  const listed = new Set(all.flatMap(({ row }) => [...row.itemIds, ...row.reviewIds]));
  const dropped = (await queryPg<ItemRow>(
    `select id, counterpart_name, counterpart_email, headline, context, last_message, tab, status, waiting_since, mail_thread_id, overdue_since
       from relay_item where owner_id = $1::uuid and status = 'done' and done_reason = 'dropped' and updated_at > now() - interval '60 days'
      order by coalesce(waiting_since, updated_at) desc limit 40`, [ownerId])).filter((it) => !listed.has(it.id)).map((it) => ({
    item_id: it.id, name: it.counterpart_name ?? it.counterpart_email, email: it.counterpart_email, subject: it.headline,
    summary: it.context, waiting_since: it.waiting_since, newest: theirs(it),
  }));
  const chase = (await listRelayItems(ownerId, "follow")).slice(0, 25).map((it) => ({
    item_id: it.id, name: it.counterpart_name ?? it.counterpart_email, email: it.counterpart_email, subject: it.headline,
    summary: it.context, waiting_since: it.waiting_since,
  }));
  return {
    counts: view.counts, shown: waiting.length,
    waiting,
    also_waiting: all.slice(limit).map(({ band, row }, i) => ({
      rank: limit + i + 1, band, name: row.name, company: row.company, ask: row.ask, waited: row.waited, tag: row.tag,
      item_ids: [...new Set([...row.itemIds, ...row.reviewIds])], has_draft: row.hasDraft,
    })),
    dropped,
    waiting_on_them: chase,
    scheduled: view.scheduled.map((r) => ({ name: r.name, ask: r.ask, at: r.scheduledAt })),
  };
}

/** Everything on one person or company: their addresses, their emails in Relay (open first) and Alex's threads with them. */
export async function chatPerson(ownerId: string, who: string, about = "") {
  const q = who.trim().toLowerCase();
  const addresses = q.includes("@") ? await addressesOf(ownerId, q) : [];
  const items = await queryPg<ItemRow & { company: string | null; contact_type: string | null; updated_at: string }>(
    `select id, counterpart_name, counterpart_email, headline, context, last_message, tab, status, waiting_since, mail_thread_id,
            overdue_since, company, contact_type, updated_at
       from relay_item
      where owner_id = $1::uuid and (lower(counterpart_email) = any($2)
         or ($3 <> '' and lower(coalesce(counterpart_name, '') || ' ' || coalesce(company, '') || ' ' || coalesce(counterpart_email, '')) like '%' || $3 || '%'))
      order by (status in ('open', 'review')) desc, updated_at desc limit 12`,
    [ownerId, addresses, q.includes("@") ? "" : q]);
  const threads = await findThreads(ownerId, "", who, about, 8);
  return {
    addresses: addresses.length ? addresses : [...new Set(items.map((i) => (i.counterpart_email ?? "").toLowerCase()).filter(Boolean))],
    emails: items.map((it) => ({
      item_id: it.id, name: it.counterpart_name, email: it.counterpart_email, company: it.company, contact_type: it.contact_type,
      subject: it.headline, summary: it.context, status: it.status, tab: it.tab, waiting_since: it.waiting_since, newest: theirs(it),
    })),
    threads,
  };
}
