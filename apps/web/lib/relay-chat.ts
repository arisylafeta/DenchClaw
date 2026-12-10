import "server-only";
import { queryPg } from "./postgres";
import { listRelayItems, type RelayItem } from "./relay";
import { stripQuoted } from "./relay-context-core";
import { findThreads } from "./relay-linked";
import { addressesOf } from "./relay-people";
import { listWaiting } from "./relay-rank";
import type { RankBand } from "./relay-rank-core";
import { draftRows } from "./relay-talk";
import { sendProblemWords } from "./relay-chat-act-core";
import { addressForms, cardSummary, clip, draftChecks, draftFlags, draftGaps, draftStatus } from "./relay-chat-core";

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
    to_kind: d.to_kind, send_mode: d.send_mode, send_at: d.send_at, included: d.included, scheduled: d.scheduled, failure: d.failure, mail_state: d.mail_state,
    body: (d.body_text ?? "").slice(0, BODY_MAX),
  }));
}

/**
 * The newest email between us and these people, on any thread and from any of our inboxes: a draft older than this answers
 * a conversation that has moved on (Lubomír's 20 Nov draft, after he and Alex had written on another thread).
 */
async function newestBetween(addresses: string[]): Promise<{ at: string | null; inbound: boolean } | null> {
  const list = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (!list.length) return null;
  const [row] = await queryPg<{ at: string | null; direction: string | null }>(
    `select coalesce(sent_at, accepted_at, created_at)::text as at, direction from mail_message
      where state in ('accepted', 'received', 'frozen')
        and (lower(from_email) = any($1) or exists (select 1 from unnest(coalesce(to_emails, '{}') || coalesce(cc_emails, '{}')) a where lower(a) = any($1)))
      order by coalesce(sent_at, accepted_at, created_at) desc limit 1`, [list]);
  return row?.at ? { at: row.at, inbound: row.direction === "inbound" } : null;
}

/** The checker's reading of each draft (relay_check_drafts.py), only where it read the version Relay has now. */
async function checksFor(draftIds: string[]): Promise<Map<string, { must_fix: string[]; to_verify: string[] }>> {
  // The checker's call-time note duplicates the card's own flag (draftFlags); the card keeps one.
  if (!draftIds.length) return new Map();
  const rows = await queryPg<{ id: string; checks: { must_fix?: string[]; to_verify?: string[] } | null }>(
    `select d.id, d.checks from relay_draft d join mail_message m on m.id = d.mail_message_id
      where d.id = any($1) and d.checks is not null and d.checked_version = m.updated_at::text`, [draftIds]).catch(() => []);
  return new Map(rows.map((r) => [r.id, {
    must_fix: (r.checks?.must_fix ?? []).filter((m) => !m.startsWith("A call time is left as a gap")), to_verify: r.checks?.to_verify ?? [],
  }]));
}

/** The files on each draft: name, size and sha256 (to remove one). */
async function filesFor(draftIds: string[]): Promise<Map<string, { file: string; size_kb: number; sha256: string }[]>> {
  if (!draftIds.length) return new Map();
  const rows = await queryPg<{ id: string; files: { filename?: string; sizeBytes?: number; sha256?: string; storedPath?: string }[] | null }>(
    `select d.id, m.personalization->'attachments' as files from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = any($1)`, [draftIds]).catch(() => []);
  return new Map(rows.map((r) => [r.id, (Array.isArray(r.files) ? r.files : []).map((f) => ({
    file: f.filename ?? "", size_kb: Math.round((f.sizeBytes ?? 0) / 1024), sha256: f.sha256 ?? "",
  }))]));
}

/** The drafts Alex approved in his Claude chat ("ok") on the version they still have. */
async function approvedFor(draftIds: string[]): Promise<Set<string>> {
  if (!draftIds.length) return new Set();
  const rows = await queryPg<{ id: string }>(
    `select d.id from relay_draft d join mail_message m on m.id = d.mail_message_id
      where d.id = any($1) and d.approved_version is not null and date_trunc('milliseconds', d.approved_version::timestamptz) = date_trunc('milliseconds', m.updated_at)`,
    [draftIds]).catch(() => []);
  return new Set(rows.map((r) => r.id));
}

async function todosFor(itemIds: string[]) {
  if (!itemIds.length) return [];
  return queryPg<{ id: string; item_id: string; title: string; detail: string | null; kind: string; state: string }>(
    `select id, item_id, title, detail, kind, state from relay_todo where item_id = any($1) and state in ('suggested', 'accepted') order by created_at`, [itemIds]);
}

/** The reply Relay has ready for this person, if the conversation has moved on since it was written: the item it sits on. */
export async function staleReply(ownerId: string, itemIds: string[]): Promise<string | null> {
  const [items, drafts] = await Promise.all([itemsByIds(itemIds), draftsFor(itemIds)]);
  const replies = drafts.filter((d) => d.kind === "reply");
  if (!replies.length) return null;
  const newest = await newestBetween((await Promise.all(items.map((it) => addressesOf(ownerId, it.counterpart_email)))).flat());
  return replies.find((d) => draftStatus(d.version, newest) === "stale")?.item_id ?? null;
}

/**
 * The morning list as cards: everyone waiting on Alex, best first. The top `limit` come as cards (their ask, their newest
 * email, Relay's drafts in full with a status: ready, stale or no draft, and per draft what is wrong, what needs Alex and
 * what to check, summed up in one line); the rest
 * one line each, so nobody waiting drops out of view. Then the dropped emails and the people Alex is waiting on. Sized to
 * be read in one go.
 */
export async function chatInbox(ownerId: string, limit = 15) {
  const now = new Date();
  const view = await listWaiting(ownerId);
  const all = BANDS.flatMap((band) => view.bands[band].map((row) => ({ band, row })));
  const ranked = all.slice(0, limit);
  const waiting = await Promise.all(ranked.map(async ({ band, row }, i) => {
    const ids = [...new Set([...row.itemIds, ...row.reviewIds])];
    const [items, drafts, todos] = await Promise.all([itemsByIds(ids), draftsFor(ids), todosFor(ids)]);
    const people = await Promise.all(items.map((it) => addressesOf(ownerId, it.counterpart_email)));
    const newest = await newestBetween(people.flat());
    const replies = drafts.filter((d) => d.kind === "reply");
    const statuses = replies.map((d) => draftStatus(d.version, newest));
    const status = !replies.length ? "no draft" : statuses.includes("stale") ? "stale" : "ready";
    const [checks, approved, files] = await Promise.all([checksFor(drafts.map((d) => d.draft_id)), approvedFor(drafts.map((d) => d.draft_id)), filesFor(drafts.map((d) => d.draft_id))]);
    const cards = drafts.map((d) => {
      const c = checks.get(d.draft_id);
      return {
        draft_id: d.draft_id, version: d.version, kind: d.kind, from: d.from, to: d.to, cc: d.cc, subject: d.subject, body: clip(d.body, 2500),
        // Three kinds of note on this exact version: wrong (the checker's, shown by the context, plus what code finds) blocks
        // an "ok"; needs_you are the gaps only Alex can fill; check are figures it couldn't trace and its doubts.
        checked: checks.has(d.draft_id), approved: approved.has(d.draft_id), files: files.get(d.draft_id) ?? [],
        // A send that didn't go says so on the card, in plain words (10 Dec 2026: two failed sends went unnoticed).
        send: d.mail_state === "unknown" ? { status: "unknown", why: "Gmail didn't confirm whether it went: say \"check if it went\"" }
          : d.mail_state === "failed" ? { status: "failed", why: "Gmail refused it: say \"check if it went\" to put it back as a draft" }
          : d.failure?.reason ? { status: "failed", why: sendProblemWords(d.failure.reason, (d.failure.detail ?? {}) as Record<string, unknown>) }
          : d.scheduled?.at ? { status: "waiting", goes_at: d.scheduled.at } : null,
        wrong: [...(d.mail_state === "unknown" ? ["send unknown: Gmail didn't confirm whether it went"] : d.mail_state === "failed" ? ["send failed: Gmail refused it"]
          : d.failure?.reason && d.failure.reason !== "they_replied_first" ? [`send failed: ${sendProblemWords(d.failure.reason, (d.failure.detail ?? {}) as Record<string, unknown>)}`] : []),
          ...draftFlags(d.body, d.version, now, files.get(d.draft_id)?.length ?? 0), ...(c?.must_fix ?? [])],
        needs_you: draftGaps(d.body).needsYou,
        check: [...draftChecks(d.body, now), ...(c?.to_verify ?? [])],
      };
    });
    const wrong = cards.reduce((n, c) => n + c.wrong.length, 0), needsYou = cards.reduce((n, c) => n + c.needs_you.length, 0);
    const newestTheirs = items.map((it) => it.last_message).filter((m) => m?.direction === "inbound")
      .sort((a, b) => (b?.at ?? "").localeCompare(a?.at ?? ""))[0];
    return {
      rank: i + 1, band, name: row.name, company: row.company, contact_type: row.contactType, tag: row.tag,
      ask: clip(row.ask, 160), waited: row.waited, item_ids: ids,
      their_newest: newestTheirs ? { at: newestTheirs.at, text: clip(stripQuoted(newestTheirs.text ?? ""), 700) } : null,
      status, summary: cardSummary(status, wrong, needsYou),
      drafts: cards,
      todos: todos.map((t) => t.title),
    };
  }));
  // Emails that aged out while the sender was still waiting on an answer (the scan's done_reason "dropped"), newest
  // first, leaving out anyone already on the list above.
  const listed = new Set(all.flatMap(({ row }) => [...row.itemIds, ...row.reviewIds]));
  const dropped = (await queryPg<ItemRow>(
    `select id, counterpart_name, counterpart_email, headline, context, last_message, tab, status, waiting_since, mail_thread_id, overdue_since
       from relay_item where owner_id = $1::uuid and status = 'done' and done_reason = 'dropped' and updated_at > now() - interval '60 days'
      order by coalesce(waiting_since, updated_at) desc limit 40`, [ownerId])).filter((it) => !listed.has(it.id)).map((it) => ({
    item_id: it.id, name: it.counterpart_name ?? it.counterpart_email, subject: clip(it.headline, 120), waiting_since: it.waiting_since,
  }));
  const chase = (await listRelayItems(ownerId, "follow")).slice(0, 25).map((it) => ({
    item_id: it.id, name: it.counterpart_name ?? it.counterpart_email, subject: clip(it.headline, 120), waiting_since: it.waiting_since,
  }));
  return {
    counts: {
      ...view.counts, stale: waiting.filter((w) => w.status === "stale").length, no_draft: waiting.filter((w) => w.status === "no draft").length,
      wrong: waiting.filter((w) => w.status === "ready" && w.summary.includes("wrong")).length,
      ready: waiting.filter((w) => w.status === "ready" && !w.summary.includes("wrong")).length,
    },
    waiting,
    also_waiting: all.slice(limit).map(({ band, row }, i) => ({
      rank: limit + i + 1, band, name: row.name, ask: clip(row.ask, 120), waited: row.waited, has_draft: row.hasDraft,
      item_ids: [...new Set([...row.itemIds, ...row.reviewIds])],
    })),
    dropped,
    waiting_on_them: chase,
    scheduled: view.scheduled.map((r) => ({ name: r.name, ask: r.ask, at: r.scheduledAt })),
  };
}

/**
 * The addresses behind a name or company, from the CRM: everyone whose name, or whose company's name, has every word
 * asked for ("Andrew Stock" is astock@gogreenraven.com, a name Relay had only as "Astock").
 */
async function crmAddresses(words: string[]): Promise<string[]> {
  if (!words.length) return [];
  const rows = await queryPg<{ email: string }>(
    `select distinct lower(p.email) as email from crm_people p left join crm_companies c on c.id = p.company_id
      where coalesce(p.email, '') <> ''
        and ((select bool_and(lower(coalesce(p.full_name, '')) like '%' || w || '%') from unnest($1::text[]) w)
          or (select bool_and(lower(coalesce(c.name, '')) like '%' || w || '%') from unnest($1::text[]) w))
      limit 20`, [words]).catch(() => []);
  return rows.map((r) => r.email);
}

/** Everything on one person or company: their addresses, their emails in Relay (open first) and Alex's threads with them. */
export async function chatPerson(ownerId: string, who: string, about = "") {
  const q = who.trim().toLowerCase();
  const words = q.includes("@") ? [] : q.split(/[\s,]+/).filter((w) => w.length >= 2);
  const found = q.includes("@") ? [q] : await crmAddresses(words);
  const addresses = [...new Set((await Promise.all(found.map((a) => addressesOf(ownerId, a)))).flat().map((a) => a.toLowerCase()))];
  // By address (theirs, from the CRM), or by every word of the name in Relay's own name, company and address.
  const items = await queryPg<ItemRow & { company: string | null; contact_type: string | null; updated_at: string }>(
    `select id, counterpart_name, counterpart_email, headline, context, last_message, tab, status, waiting_since, mail_thread_id,
            overdue_since, company, contact_type, updated_at
       from relay_item
      where owner_id = $1::uuid and (lower(counterpart_email) = any($2)
         or split_part(lower(coalesce(counterpart_email, '')), '@', 1) = any($4)
         or (cardinality($3::text[]) > 0 and (select bool_and(lower(coalesce(counterpart_name, '') || ' ' || coalesce(company, '') || ' ' || coalesce(counterpart_email, '')) like '%' || w || '%') from unnest($3::text[]) w)))
      order by (status in ('open', 'review')) desc, updated_at desc limit 12`,
    [ownerId, addresses, words, addressForms(words)]);
  const threads = await findThreads(ownerId, "", addresses[0] ?? items[0]?.counterpart_email ?? who, about, 8);
  return {
    addresses: addresses.length ? addresses : [...new Set(items.map((i) => (i.counterpart_email ?? "").toLowerCase()).filter(Boolean))],
    emails: items.map((it) => ({
      item_id: it.id, name: it.counterpart_name, email: it.counterpart_email, company: it.company, contact_type: it.contact_type,
      subject: it.headline, summary: it.context, status: it.status, tab: it.tab, waiting_since: it.waiting_since, newest: theirs(it),
    })),
    threads,
  };
}
