import "server-only";
import { queryPg } from "./postgres";
import { DraftActionError, identitySignatures, sameVersion, splitCopy } from "./mail-draft-actions";
import {
    acceptTodo, cancelScheduledSend, queueSend, readRelayItem, RelayError, scheduleSend, type RelayItem, type UnlessReply
} from "./relay";
import { stockFits } from "./relay-price";
import { parseFills, unfilledGaps } from "./relay-price-core";
import type { PriceFill, StockFit } from "./relay-price-types";
import { threadSides, type GuardDraft } from "./relay-leak";
import { leaks, leakSentence, type Leak } from "./relay-leak-core";
import { sendAtProblem } from "./relay-send-time";
import { inPlaySql, viewRoleSql } from "./relay-round";
import { knownCosts, lastWritten, linkedThread } from "./relay-linked";
import { costClashes } from "./relay-linked-core";
import {
    hasPriceMarker, marks, readHistory, SEND_MODES, type HistoryEntry, type Mark, type ReadSummary, type SendMode, type TalkRole, type ToKind
} from "./relay-talk-core";

/** What a Relay turn did. blocked: a change that wasn't saved, and why (a leak, a scheduled send, the mail tool). */
export type TalkApplied = {
  edits: { draftId: string; title: string; reason: string; marks: Mark[] }[];
  added: { draftId: string; title: string; to: string; kind: string; sendMode: SendMode; sendAt: string | null; included: boolean }[];
  blocked: { draftId: string | null; title: string; why: string }[];
  todo: { id: string; title: string } | null;
  ruleOffer: { text: string; why: string } | null;
  research: { ask: string; started: boolean; why?: string } | null;
  prices: { draftId: string; fills: PriceFill[] }[];
  /** The leak guard's line when it checked a buyer's or a supplier's email this turn and found nothing. */
  guard: string | null;
};
/** A trace turn: what Relay read and how long it took. notes: what was dropped from the model's answer. */
export type TraceApplied = { ms: number; read: ReadSummary; notes: string[]; failed?: boolean;
  /** A line the desk's runner wrote as it worked: the tool it used, in its run (relay_desk.py). */
  desk?: { tool: string; run: string } };
/** A question the desk asked (relay_ask), with the answers Alex can tap. Tapping one sends it as his next chat message. */
export type AskApplied = { ask: { question: string; options: string[]; run: string | null } };

/** One draft as the chat page shows it. change: the last change, which Undo takes back; undone: the one Redo puts back. */
export type TalkDraft = {
  id: string; role: "primary" | "follow"; position: number; title: string; why: string; state: "draft" | "gmail" | "sent";
  to_kind: ToKind; send_mode: SendMode; send_at: string | null; included: boolean;
  mail: {
    id: string; state: string; from_email: string | null; to_emails: string[]; cc_emails: string[]; bcc_emails: string[]; subject: string | null; main: string; updated_at: string;
    scheduled: { at: string; undo: boolean; unless_reply: boolean } | null; failure: { reason: string; detail?: unknown } | null;
  } | null;
  change: { reason: string; at: string; by: HistoryEntry["by"] } | null;
  undone: { reason: string; at: string } | null;
  marks: Mark[];
  leaks: Leak[];
  /** Relay's prices for the price gaps, or Alex's once he changed or accepted one. */
  fills: PriceFill[];
  /** A gap nothing fills yet: Send stays blocked. */
  gaps: boolean;
  price_markers: boolean;
  /** Worth a look before it goes, never blocking: a price under the cost on record. */
  warnings?: string[];
  /** A reply on someone else's thread, shown here because it goes with this email: theirs is their newest email there. */
  thread?: { itemId: string; name: string; subject: string; theirs: { at: string; text: string } | null } | null;
  /** On the thread's own page: the other email this reply goes with. */
  goesWith?: { itemId: string; name: string } | null;
};

export type TalkRow = {
  id: string; item_id: string; linked_item_id: string | null; role: "primary" | "follow"; position: number; title: string; why: string; state: string; to_kind: ToKind | null;
  send_mode: SendMode; send_at: string | null; included: boolean; history: unknown; redo: unknown; background: unknown; fills: unknown; mail_message_id: string | null;
  mail_state: string | null; identity_key: string | null; from_email: string | null; to_emails: string[]; cc_emails: string[]; bcc_emails: string[]; subject: string | null;
  body_text: string | null; updated_at: string | null; thread_id: string | null;
  scheduled: { at?: string; undo?: boolean; unless_reply?: unknown } | null; failure: { reason: string; detail?: unknown } | null;
};

/**
 * The item's drafts that are still in play (not dropped, not sent in an earlier round), the reply first, with their mail.
 * A reply on someone else's thread that goes with this email comes last, as a linked email.
 */
export async function draftRows(itemId: string): Promise<TalkRow[]> {
  return queryPg<TalkRow>(
    `select d.id, d.item_id, d.linked_item_id, ${viewRoleSql("$1")} as role, d.position, case when d.item_id <> $1 and d.why <> '' then d.why else d.title end as title,
       case when d.item_id <> $1 then '' else d.why end as why, d.state, d.to_kind, d.send_mode, d.send_at::text as send_at, d.included, d.history, d.redo,
       d.background, d.fills, d.mail_message_id, m.state as mail_state, m.identity_key, m.from_email, coalesce(m.to_emails, '{}') as to_emails,
       coalesce(m.cc_emails, '{}') as cc_emails, coalesce(m.bcc_emails, '{}') as bcc_emails, m.subject, m.body_text, m.updated_at, m.thread_id,
       m.personalization->'scheduled_send' as scheduled, m.personalization->'send_failure' as failure
     from relay_draft d left join mail_message m on m.id = d.mail_message_id
     where ${inPlaySql("$1")} order by d.item_id = $1 desc, d.role = 'primary' desc, d.position, d.created_at`, [itemId]);
}

export const isSent = (r: TalkRow) => r.state === "sent" || r.mail_state === "accepted" || (!!r.mail_state && r.mail_state !== "draft");
export const guardOf = (r: TalkRow, body?: string): GuardDraft => ({ id: r.id, role: r.role, to_kind: r.to_kind, to: r.to_emails, body: body ?? r.body_text ?? "" });

async function ownItem(itemId: string, ownerId: string): Promise<RelayItem> {
  const item = await readRelayItem(itemId, ownerId);
  if (!item) throw new RelayError(404, "Not found");
  return item;
}

/** The drafts as the page shows them, each checked by the leak guard against everything on the thread. */
async function draftViews(item: RelayItem, ownerId: string, rows: TalkRow[], stock: StockFit[]): Promise<TalkDraft[]> {
  const signatures = await identitySignatures();
  const withMail = rows.filter((r) => r.mail_message_id);
  const [sides, costs, offered, threads, withItems] = await Promise.all([
    threadSides(item.id, ownerId, withMail.map((r) => guardOf(r)), stock),
    knownCosts(item),
    lastWritten(item),
    Promise.all(rows.filter((r) => r.item_id !== item.id).map(async (r) => [r.id, await linkedThread(ownerId, r.item_id)] as const)).then((x) => new Map(x)),
    Promise.all(rows.filter((r) => r.item_id === item.id && r.linked_item_id).map(async (r) => [r.id, await readRelayItem(r.linked_item_id!, ownerId)] as const)).then((x) => new Map(x)),
  ]);
  return rows.map((r) => {
    const thread = threads.get(r.id);
    const goesWith = withItems.get(r.id);
    const main = splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main;
    const history = readHistory(r.history);
    const redo = readHistory(r.redo);
    const last = history[history.length - 1] ?? null;
    const toKind = sides.kinds.get(r.id) ?? r.to_kind ?? "other";
    const sent = isSent(r);
    return {
      id: r.id, role: r.role, position: r.position, title: r.title, why: r.why, state: sent ? "sent" : r.state === "gmail" ? "gmail" : "draft",
      to_kind: toKind, send_mode: r.send_mode, send_at: r.send_at, included: r.role === "primary" || r.included,
      mail: r.mail_message_id ? {
        id: r.mail_message_id, state: r.mail_state ?? "draft", from_email: r.from_email, to_emails: r.to_emails, cc_emails: r.cc_emails, bcc_emails: r.bcc_emails, subject: r.subject, main,
        updated_at: r.updated_at ?? "", failure: r.failure,
        scheduled: r.mail_state === "draft" && r.scheduled?.at ? { at: r.scheduled.at, undo: r.scheduled.undo === true, unless_reply: !!r.scheduled.unless_reply } : null,
      } : null,
      change: last ? { reason: last.reason, at: last.at, by: last.by } : null,
      undone: redo.length ? { reason: redo[redo.length - 1].reason, at: redo[redo.length - 1].at } : null,
      // Marks show the last change; after an Undo the page says "back to how it was" instead.
      marks: last && !redo.length && !sent ? marks(last.body, main) : [],
      leaks: r.body_text && !sent ? leaks({ toKind, body: r.body_text }, sides.facts) : [],
      fills: parseFills(r.fills),
      // Only gaps nothing fills: a price marker Relay or Alex has priced goes in at Send.
      gaps: unfilledGaps(main, parseFills(r.fills)).length > 0,
      price_markers: hasPriceMarker(main),
      warnings: toKind === "buyer" && !sent ? costClashes(r.role === "primary" ? `${main}\n${offered}` : main, costs) : [],
      thread: thread ? { itemId: thread.item_id, name: thread.name ?? thread.email, subject: thread.subject, theirs: thread.theirs ? { at: thread.theirs.at, text: thread.theirs.text.slice(0, 1200) } : null } : null,
      goesWith: goesWith && goesWith.status !== "done" ? { itemId: goesWith.id, name: goesWith.counterpart_name ?? goesWith.counterpart_email ?? "another email" } : null,
    };
  });
}

export async function addTurn(itemId: string, ownerId: string, role: TalkRole, text: string, target: string, applied: TalkApplied | TraceApplied | AskApplied | null): Promise<void> {
  await queryPg("insert into relay_talk (item_id, owner_id, role, text, target, applied) values ($1, $2::uuid, $3, $4, $5, $6::jsonb)",
    [itemId, ownerId, role, text.slice(0, 4000), target, applied ? JSON.stringify(applied) : null]);
}

/** The words for a change Relay couldn't make. Anything other than a refusal is a real fault and is thrown on. */
const blockedWhy = (error: unknown) => {
  if (error instanceof RelayError || error instanceof DraftActionError) return error.message;
  throw error;
};

/** One of Alex's drafts, seen from the page he is on (viewItem): its own thread, or the email it goes with. */
async function ownDraft(draftId: string, ownerId: string, viewItem?: string): Promise<{ item: RelayItem; row: TalkRow; rows: TalkRow[] }> {
  const [found] = await queryPg<{ item_id: string; linked_item_id: string | null }>("select d.item_id, d.linked_item_id from relay_draft d join relay_item i on i.id = d.item_id where d.id = $1 and i.owner_id = $2::uuid", [draftId, ownerId]);
  if (!found) throw new RelayError(404, "Not found");
  const item = await ownItem(viewItem && viewItem === found.linked_item_id ? viewItem : found.item_id, ownerId);
  const rows = await draftRows(item.id);
  const row = rows.find((r) => r.id === draftId);
  if (!row?.mail_message_id) throw new RelayError(404, "Not found");
  return { item, row, rows };
}

async function refreshed(item: RelayItem, ownerId: string): Promise<TalkDraft[]> {
  const [rows, stock] = await Promise.all([draftRows(item.id), stockFits(item.id, ownerId)]);
  return draftViews(item, ownerId, rows, stock);
}

export type LinkedPatch = { included?: boolean; sendMode?: SendMode; sendAt?: string | null };

/** Ticks a linked email to go or not, and sets when it goes. The reply always goes; a waiting send has to be cancelled first. */
export async function setLinked(draftId: string, ownerId: string, patch: LinkedPatch, viewItem?: string): Promise<TalkDraft[]> {
  const { item, row } = await ownDraft(draftId, ownerId, viewItem);
  if (row.role === "primary") throw new RelayError(400, "The reply always goes. Change the linked emails instead.");
  if (isSent(row)) throw new RelayError(409, "This email was already sent.");
  if (row.scheduled) throw new RelayError(409, "It's waiting to send. Cancel the send first.");
  const mode = patch.sendMode ?? row.send_mode;
  if (!SEND_MODES.includes(mode)) throw new RelayError(400, "That isn't a way to send.");
  let at = patch.sendAt === undefined ? row.send_at : patch.sendAt;
  if (mode === "at" || mode === "unless_reply") {
    if (!at) throw new RelayError(400, "Pick when it goes.");
    const when = new Date(at);
    const problem = sendAtProblem(when);
    if (problem) throw new RelayError(400, problem);
    at = when.toISOString();
  } else at = null;
  await queryPg("update relay_draft set included = $2, send_mode = $3, send_at = $4, updated_at = now() where id = $1",
    [draftId, patch.included ?? row.included, mode, at]);
  return refreshed(item, ownerId);
}

export type SendOutcome = { draftId: string; title: string; outcome: "queued" | "scheduled" | "todo" | "cancelled" | "failed"; at?: string; why?: string };

/**
 * "Send the reply and N more", on Alex's confirm: the reply and every ticked with_reply email go through queueSend (the
 * 30 second hold), the at and unless_reply ones through scheduleSend, and the after_order ones become a to-do. Everything
 * is checked first (the version Alex saw, a recipient, no gap, no leak, a usable time) and nothing goes if any fails.
 * Each send then goes through the normal path, which checks the gap and the leak again.
 */
/**
 * opts (Alex's Claude chat): holdSeconds, how long Undo lasts on an email sent now; at, send the reply and the emails that
 * go with it at that time instead (each linked email with its own time keeps it); unlessReply, and only if they haven't
 * written by then.
 */
export type SendOpts = { holdSeconds?: number; at?: Date; unlessReply?: boolean };

export async function sendWithLinked(itemId: string, owner: { id: string; email: string }, updatedAtByDraft: Record<string, string>, opts: SendOpts = {}): Promise<{ results: SendOutcome[]; drafts: TalkDraft[] }> {
  const item = await ownItem(itemId, owner.id);
  if (opts.at) {
    const problem = sendAtProblem(opts.at);
    if (problem) throw new RelayError(400, `Nothing was sent. ${problem}`);
  }
  const [rows, stock] = await Promise.all([draftRows(itemId), stockFits(itemId, owner.id)]);
  const signatures = await identitySignatures();
  const open = rows.filter((r) => r.mail_message_id && !isSent(r));
  const primary = open.find((r) => r.role === "primary");
  const linked = open.filter((r) => r.role === "follow" && r.included);
  const going = [...(primary ? [primary] : []), ...linked.filter((r) => r.send_mode !== "after_order")];
  if (!going.length && !linked.length) throw new RelayError(409, "There's nothing here to send.");

  const sides = await threadSides(itemId, owner.id, rows.filter((r) => r.mail_message_id).map((r) => guardOf(r)), stock);
  const problems: string[] = [];
  for (const r of going) {
    const name = r.role === "primary" ? "The reply" : `"${r.title}"`;
    const seen = updatedAtByDraft[r.id];
    if (!seen || !r.updated_at || !sameVersion(r.updated_at, seen)) { problems.push(`${name} changed since you opened it. Reload to see the latest.`); continue; }
    if (r.scheduled) { problems.push(`${name} is already waiting to send.`); continue; }
    if (!r.to_emails.length) problems.push(`${name} has no recipient.`);
    if (unfilledGaps(splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main, parseFills(r.fills)).length) problems.push(`${name} has a gap to fill in.`);
    const found = leaks({ toKind: sides.kinds.get(r.id) ?? "other", body: r.body_text ?? "" }, sides.facts);
    if (found.length) problems.push(leakSentence(r.to_emails.join(", "), found));
    if (r.send_mode === "at" || r.send_mode === "unless_reply") {
      const problem = r.send_at ? sendAtProblem(new Date(r.send_at)) : "Pick when it goes.";
      if (problem && r.role === "follow") problems.push(`${name}: ${problem}`);
    }
  }
  if (problems.length) throw new RelayError(409, `Nothing was sent. ${problems.join(" ")}`);

  const results: SendOutcome[] = [];
  const unlessOf = (r: TalkRow): UnlessReply => ({
    threads: [...new Set([r.thread_id, item.mail_thread_id].filter((t): t is string => !!t))],
    from: [...new Set([...r.to_emails, ...(r.thread_id && r.thread_id === item.mail_thread_id && item.counterpart_email ? [item.counterpart_email] : [])].map((a) => a.toLowerCase()))],
  });
  // The reply first: if it can't go, none of the linked emails do.
  if (primary) {
    if (opts.at) {
      const scheduled = await scheduleSend(primary.id, owner, updatedAtByDraft[primary.id], opts.at, { unlessReply: opts.unlessReply ? unlessOf(primary) : null });
      results.push({ draftId: primary.id, title: primary.title, outcome: "scheduled", at: scheduled.at });
    } else {
      const held = await queueSend(primary.id, owner, updatedAtByDraft[primary.id], undefined, opts.holdSeconds);
      results.push({ draftId: primary.id, title: primary.title, outcome: "queued", at: held.at });
    }
  }
  for (const r of linked) {
    try {
      if (r.send_mode === "after_order") {
        const title = `Send "${r.title}" once ${item.counterpart_name ?? item.counterpart_email ?? "they"} orders`.slice(0, 160);
        const [todo] = await queryPg<{ id: string }>(
          `insert into relay_todo (item_id, owner_id, title, detail, kind) select $1, $2::uuid, $3, 'The linked email is ready in Relay', 'suggested'
           where not exists (select 1 from relay_todo where item_id = $1 and title = $3 and state in ('suggested', 'accepted')) returning id`, [itemId, owner.id, title]);
        if (todo) await acceptTodo(todo.id, owner);
        results.push({ draftId: r.id, title: r.title, outcome: "todo" });
      } else if (r.send_mode === "with_reply" && opts.at) {
        const scheduled = await scheduleSend(r.id, owner, updatedAtByDraft[r.id], opts.at, { unlessReply: opts.unlessReply ? unlessOf(r) : null });
        results.push({ draftId: r.id, title: r.title, outcome: "scheduled", at: scheduled.at });
      } else if (r.send_mode === "with_reply") {
        const held = await queueSend(r.id, owner, updatedAtByDraft[r.id], undefined, opts.holdSeconds);
        results.push({ draftId: r.id, title: r.title, outcome: "queued", at: held.at });
      } else {
        const unless: UnlessReply | null = r.send_mode === "unless_reply" ? unlessOf(r) : null;
        const scheduled = await scheduleSend(r.id, owner, updatedAtByDraft[r.id], new Date(r.send_at!), { unlessReply: unless });
        results.push({ draftId: r.id, title: r.title, outcome: "scheduled", at: scheduled.at });
      }
    } catch (error) {
      // The reply is already held, so one linked email failing must not hide what happened to the rest.
      if (!(error instanceof RelayError || error instanceof DraftActionError)) console.error("relay send with linked", error);
      const why = error instanceof RelayError || error instanceof DraftActionError ? error.message : "Couldn't queue it. Try it on its own.";
      results.push({ draftId: r.id, title: r.title, outcome: "failed", why });
    }
  }
  return { results, drafts: await refreshed(item, owner.id) };
}

/** Undo for "Send the reply and N more": stops every send still held or scheduled on this email. One that has already
 * started going is reported, not hidden. */
export async function cancelAll(itemId: string, ownerId: string): Promise<{ results: SendOutcome[]; drafts: TalkDraft[] }> {
  const item = await ownItem(itemId, ownerId);
  // A reply on someone else's thread that Alex set for later from its own page isn't this email's to stop.
  const waiting = (await draftRows(itemId)).filter((r) => r.scheduled && r.mail_state === "draft" && (r.item_id === itemId || r.scheduled.undo));
  const results: SendOutcome[] = [];
  for (const r of waiting) {
    try {
      await cancelScheduledSend(r.id, ownerId);
      results.push({ draftId: r.id, title: r.title, outcome: "cancelled" });
    } catch (error) {
      results.push({ draftId: r.id, title: r.title, outcome: "failed", why: blockedWhy(error) });
    }
  }
  return { results, drafts: await refreshed(item, ownerId) };
}
