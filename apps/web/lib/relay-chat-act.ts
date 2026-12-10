import "server-only";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { identitySignatures, sameVersion, splitCopy } from "./mail-draft-actions";
import { queryPg } from "./postgres";
import { editRelayDraft, markDone, readRelayItem, RELAY_OWNER_EMAIL, RelayError, updateRelayItem } from "./relay";
import { CHAT_HOLD_SECONDS, MAX_CHAT_SEND, approvalProblems, parseLondonTime, readTokenProblem, senderKeyOf, sendProblemWords, sendProblems } from "./relay-chat-act-core";
import { readTokenFor } from "./relay-read";
import { draftFlags } from "./relay-chat-core";
import { chatDeskWrite, startDesk, waitForDesk } from "./relay-desk";
import { attachFile } from "./relay-files";
import { attachStockList, changeSender, detachFile, settleStuckSend, suggestStockFilters } from "./relay";
import { SENDERS, type SenderKey } from "./relay-senders";
import { parseFills, unfilledGaps } from "./relay-price-core";
import { addTurn, cancelAll, draftRows, isSent, sendWithLinked, setLinked, type TalkRow } from "./relay-talk";

/**
 * Relay in Alex's Claude chat, the acting part: "ok" (approve the exact version he saw), edit, skip, done, snooze, send,
 * send later and stop, called by the chat connector (scripts/rebattery/relay_chat_mcp.py) through
 * /api/relay/internal/chat/act. Sending goes through Relay's own send (sendWithLinked: versions, recipients, gaps, the
 * buyer/supplier guard, the reply first), and only for drafts approved here on the version they still have. Every action
 * is written to the email's conversation in Relay, so the page shows what was done from the chat.
 */

const SEND_FLAG = process.env.RELAY_CHAT_SEND_FLAG || "/root/.hermes/workspace/relay/chat-send-on";
const CHECKER = process.env.RELAY_CHECKER || "/root/denchclaw/scripts-live/scripts/rebattery/relay_check_drafts.py";

type Owner = { id: string; email: string };

export async function chatOwner(): Promise<Owner> {
  const [owner] = await queryPg<{ id: string; email: string }>("select id, email from crm_users where lower(email) = lower($1)", [RELAY_OWNER_EMAIL]);
  if (!owner) throw new RelayError(404, "No Relay owner.");
  return owner;
}

type ApprovalRow = { id: string; approved_version: string | null; approved_note: string | null; must_fix: string[] | null; files: number };

/** The drafts of an email that would go on "send": the reply and the linked emails ticked to go, unsent. */
async function going(itemId: string, ownerId: string): Promise<TalkRow[]> {
  const [item] = await queryPg<{ id: string }>("select id from relay_item where id = $1 and owner_id = $2::uuid and status in ('open', 'review')", [itemId, ownerId]);
  if (!item) throw new RelayError(404, "That email isn't open in Relay.");
  return (await draftRows(itemId)).filter((r) => r.mail_message_id && !isSent(r) && r.state !== "skipped" && (r.role === "primary" || r.included));
}

async function approvals(ids: string[]): Promise<Map<string, ApprovalRow>> {
  if (!ids.length) return new Map();
  const rows = await queryPg<ApprovalRow>(
    `select d.id, d.approved_version, d.approved_note, coalesce(jsonb_array_length(m.personalization->'attachments'), 0)::int as files,
            case when d.checked_version = m.updated_at::text then array(select jsonb_array_elements_text(coalesce(d.checks->'must_fix', '[]'::jsonb))) end as must_fix
       from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = any($1)`, [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

const MAIL_CLI = process.env.RELAY_MAIL_CLI || "/usr/local/bin/rebattery-mail";

/**
 * The mail tool's own send-time checks, run now without sending (rebattery-mail check): sender, content, signature,
 * recipients, a reply on the thread. Plain-words problems, one per draft that would be refused; [] when all would go.
 */
async function mailReady(rows: TalkRow[], unchecked: string[] = []): Promise<string[]> {
  const problems: string[] = [];
  for (const r of rows) {
    if (!r.mail_message_id) continue;
    const answer = await new Promise<Record<string, unknown> | null>((resolve) => {
      execFile(MAIL_CLI, ["check", r.mail_message_id!], { timeout: 60_000, maxBuffer: 1 << 20 }, (_error, stdout) => {
        try { resolve(JSON.parse(stdout || "null")); } catch { resolve(null); }
      });
    });
    if (!answer) { unchecked.push(label(r)); continue; } // the check itself couldn't run: the send keeps its own gate, so say so, don't block
    const refused = typeof answer.refused === "string" ? [{ refused: answer.refused, ...answer }] : (answer.problems as Record<string, unknown>[] | undefined) ?? [];
    for (const p of refused) problems.push(`${label(r)}: ${sendProblemWords(String(p.refused), p)}.`);
  }
  return problems;
}

const label = (r: TalkRow) => (r.role === "primary" ? "The reply" : `The email to ${r.to_emails.join(", ") || "them"}`);

/** What is wrong with a draft now, and the gaps left for Alex, as the card shows them. */
async function readiness(rows: TalkRow[]) {
  const signatures = await identitySignatures();
  const found = await approvals(rows.map((r) => r.id));
  const now = new Date();
  return rows.map((r) => {
    const main = splitCopy(r.body_text, signatures.get(r.identity_key ?? "") ?? null).main;
    const a = found.get(r.id);
    return {
      row: r, label: label(r), approval: a,
      wrong: [...draftFlags(r.body_text ?? "", r.updated_at, now, a?.files ?? 0), ...(a?.must_fix ?? []).filter((m) => !m.startsWith("A call time is left as a gap"))],
      gaps: unfilledGaps(main, parseFills(r.fills)),
    };
  });
}

const summary = (r: TalkRow) => ({ draft_id: r.id, kind: r.role === "primary" ? "reply" : "goes with it", from: r.from_email, to: r.to_emails, subject: r.subject, version: r.updated_at });

/** A send failure is about the draft as it was: once it changes (edit, new sender, refreshed sender), the note goes. */
async function clearFailures(itemId: string): Promise<void> {
  await queryPg(`update mail_message m set personalization = m.personalization - 'send_failure'
                  from relay_draft d where d.mail_message_id = m.id and (d.item_id = $1 or d.linked_item_id = $1)
                    and m.state = 'draft' and m.personalization ? 'send_failure'`, [itemId]);
}

/** Who a draft goes from now (its identity key). */
async function senderOf(draftId: string): Promise<string | null> {
  const [row] = await queryPg<{ identity_key: string | null }>(
    "select m.identity_key from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = $1", [draftId]);
  return row?.identity_key ?? null;
}

/** Moves a draft to another sender with Relay's own switch (version check, sign-off swap, refused while a send waits). */
async function moveSender(owner: Owner, itemId: string, draftId: string, key: SenderKey, dryRun: boolean) {
  const rows = await going(itemId, owner.id);
  const row = rows.find((r) => r.id === draftId);
  if (!row?.updated_at) throw new RelayError(404, "That draft isn't on this email.");
  const address = SENDERS.find((s) => s.key === key)!.address;
  if (dryRun) return { draft_id: draftId, would_send_from: address, now_from: row.from_email, dry_run: true };
  await changeSender(draftId, owner.id, key, row.updated_at);
  await clearFailures(itemId);
  await addTurn(itemId, owner.id, "relay", `${label(row)} now goes from ${address} (Alex's Claude chat).`, "all", null);
  return { draft_id: draftId, from: address };
}

/** "ok": approve the version of each draft going on this email, as it is now. "ok anyway" (anyway) over what is wrong. */
export async function approve(owner: Owner, itemId: string, anyway: string | null, dryRun: boolean) {
  const rows = await going(itemId, owner.id);
  if (!rows.length) throw new RelayError(409, "There's no draft on this email to approve.");
  const ready = await readiness(rows);
  const problems = approvalProblems(ready.map((d) => ({ label: d.label, wrong: d.wrong, gaps: d.gaps, hasRecipient: d.row.to_emails.length > 0 })), !!anyway);
  // The mail tool's own send-time checks, now: what would stop it at send is found at "ok" (10 Dec 2026: two replies
  // were refused two minutes after "send" for a sender setting, and nobody heard).
  const unchecked: string[] = [];
  if (!problems.length) problems.push(...await mailReady(rows, unchecked));
  if (problems.length) throw new RelayError(409, `Not approved. ${problems.join(" ")}`);
  if (!dryRun) {
    for (const d of ready) {
      await queryPg("update relay_draft set approved_version = $2, approved_at = now(), approved_note = $3 where id = $1",
        [d.row.id, d.row.updated_at, d.wrong.length && anyway ? `ok anyway: ${anyway}`.slice(0, 500) : null]);
    }
    await addTurn(itemId, owner.id, "relay", `Approved in Alex's Claude chat${anyway ? ` (ok anyway: ${anyway})` : ""}: ${ready.map((d) => d.label.toLowerCase()).join(", ")}.`, "all", null);
  }
  return { approved: ready.map((d) => summary(d.row)), dry_run: dryRun,
    ...(unchecked.length ? { note: `Couldn't run the pre-send check for ${unchecked.join(", ")} just now; the send will still check it.` } : {}) };
}

/** Takes an approval back. */
export async function unapprove(owner: Owner, itemId: string) {
  const rows = await going(itemId, owner.id);
  await queryPg("update relay_draft set approved_version = null, approved_at = null, approved_note = null where id = any($1)", [rows.map((r) => r.id)]);
  return { unapproved: rows.length };
}

/**
 * "send" (at: null) or "send at …": every approved email, or the ones named. All of them are checked first: one that
 * isn't approved, changed since, or is newly wrong is refused and named, and the rest still go. Sends hold two minutes.
 */
export async function send(owner: Owner, itemIds: string[] | null, at: Date | null, unlessReply: boolean, dryRun: boolean) {
  if (!dryRun) {
    try { accessSync(SEND_FLAG, constants.R_OK); } catch { throw new RelayError(503, "Sending from the chat is switched off."); }
  }
  const ids = itemIds?.length ? itemIds : (await queryPg<{ item_id: string }>(
    `select distinct d.item_id from relay_draft d join relay_item i on i.id = d.item_id
      where i.owner_id = $1::uuid and i.status in ('open', 'review') and d.approved_version is not null and d.state in ('draft', 'gmail')`, [owner.id])).map((r) => r.item_id);
  if (!ids.length) throw new RelayError(409, "Nothing is approved to send. Say \"ok\" on the emails you want to go first.");
  const plan: { itemId: string; rows: TalkRow[] }[] = [];
  const refused: { item_id: string; why: string }[] = [];
  for (const itemId of ids) {
    try {
      const ready = await readiness(await going(itemId, owner.id));
      const problems = sendProblems(ready.map((d) => ({
        label: d.label, version: d.row.updated_at, approved: d.approval?.approved_version ?? null, wrongNow: d.wrong, override: d.approval?.approved_note ?? null,
      })), (a, b) => sameVersion(a, b));
      if (!ready.length) problems.push("There's nothing here to send.");
      if (!problems.length) problems.push(...await mailReady(ready.map((d) => d.row)));
      if (problems.length) refused.push({ item_id: itemId, why: problems.join(" ") });
      else plan.push({ itemId, rows: ready.map((d) => d.row) });
    } catch (error) {
      refused.push({ item_id: itemId, why: error instanceof Error ? error.message : "Couldn't read it." });
    }
  }
  const count = plan.reduce((n, p) => n + p.rows.length, 0);
  if (count > MAX_CHAT_SEND) throw new RelayError(409, `That's ${count} emails; the chat sends at most ${MAX_CHAT_SEND} at once. Name the ones to send first.`);
  if (dryRun) return { would_send: plan.map((p) => ({ item_id: p.itemId, drafts: p.rows.map(summary) })), refused, at: at?.toISOString() ?? null, dry_run: true };

  const sent: { item_id: string; results: unknown }[] = [];
  for (const p of plan) {
    try {
      const versions = Object.fromEntries(p.rows.map((r) => [r.id, r.updated_at!]));
      const { results } = await sendWithLinked(p.itemId, owner, versions, at ? { at, unlessReply } : { holdSeconds: CHAT_HOLD_SECONDS });
      sent.push({ item_id: p.itemId, results });
      await addTurn(p.itemId, owner.id, "relay", at
        ? `Set to send from Alex's Claude chat at ${at.toISOString()}${unlessReply ? ", unless they reply first" : ""}.`
        : `Sent from Alex's Claude chat (it goes in ${CHAT_HOLD_SECONDS / 60} minutes; "stop" cancels it).`, "all", null);
    } catch (error) {
      refused.push({ item_id: p.itemId, why: error instanceof Error ? error.message : "Couldn't send it." });
    }
  }
  return { sent, refused, hold_seconds: at ? null : CHAT_HOLD_SECONDS, at: at?.toISOString() ?? null };
}

/**
 * "Did it go?": for these emails (or every one sent or scheduled from Relay in the last day), each draft's state: sent
 * (and when), waiting (and when it goes), or failed (and why, in plain words). wait: hold on until nothing sent in the
 * last few minutes is still waiting, up to about two and a half minutes, so the chat can report once after "send".
 */
export async function sentStatus(owner: Owner, itemIds: string[] | null, wait: boolean) {
  const read = () => queryPg<{ item_id: string; name: string | null; role: string; to: string[]; subject: string | null; mail_state: string;
    sent_at: string | null; at: string | null; failure: { reason?: string; detail?: Record<string, unknown> } | null }>(
    `select d.item_id, coalesce(i.counterpart_name, i.counterpart_email) as name, d.role, m.to_emails as to, m.subject, m.state as mail_state,
            coalesce(m.sent_at, d.sent_at)::text as sent_at, m.personalization->'scheduled_send'->>'at' as at, m.personalization->'send_failure' as failure
       from relay_draft d join mail_message m on m.id = d.mail_message_id join relay_item i on i.id = d.item_id
      where i.owner_id = $1::uuid and (($2::text[] is not null and d.item_id = any($2))
         or ($2::text[] is null and (m.personalization ? 'scheduled_send' or m.personalization ? 'send_failure' or coalesce(m.sent_at, d.sent_at) > now() - interval '1 day')))
        and d.state <> 'skipped'
      order by coalesce(m.sent_at, d.sent_at, m.updated_at) desc limit 40`, [owner.id, itemIds?.length ? itemIds : null]);
  const until = Date.now() + (wait ? 120_000 : 0); // inside the connector's timeout; the chat asks again if still waiting
  let rows = await read();
  while (wait && Date.now() < until && rows.some((r) => r.mail_state === "draft" && r.at && Date.parse(r.at) < Date.now() + 5 * 60_000 && !r.failure)
    || wait && Date.now() < until && rows.some((r) => r.mail_state === "sending")) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    rows = await read();
  }
  return rows.map((r) => ({
    item_id: r.item_id, name: r.name, kind: r.role === "primary" ? "reply" : "goes with it", to: r.to, subject: r.subject,
    status: r.mail_state === "accepted" ? "sent" : r.mail_state === "sending" ? "sending" : r.mail_state === "unknown" ? "unknown"
      : r.mail_state === "failed" || r.failure?.reason ? "failed" : r.at ? "waiting" : "not sent",
    ...(r.mail_state === "accepted" ? { sent_at: r.sent_at } : {}), ...(r.at && r.mail_state === "draft" ? { goes_at: r.at } : {}),
    ...(r.mail_state === "unknown" ? { why: "Gmail didn't confirm whether it went: check Gmail Sent, or say \"check if it went\" (relay_settle)" } : {}),
    ...(r.mail_state === "failed" ? { why: `${r.failure?.reason ? sendProblemWords(String((r.failure.detail as { cause?: string } | undefined)?.cause ?? r.failure.reason), r.failure.detail ?? {}) : "Gmail refused it"}; say "check if it went" (relay_settle) to put it back as a draft` } : {}),
    ...(r.failure?.reason && r.mail_state === "draft" ? { why: sendProblemWords(r.failure.reason, r.failure.detail ?? {}) } : {}),
  }));
}

/** "stop": cancels every send still held or scheduled on this email. */
export async function stop(owner: Owner, itemId: string) {
  const { results } = await cancelAll(itemId, owner.id);
  await addTurn(itemId, owner.id, "relay", "Stopped from Alex's Claude chat.", "all", null);
  return { results };
}

/** "no" to one email that goes with the reply: it stays as a draft but won't go. The reply itself is "done", not skipped. */
export async function skip(owner: Owner, draftId: string) {
  const [row] = await queryPg<{ item_id: string; role: string }>(
    "select d.item_id, d.role from relay_draft d join relay_item i on i.id = d.item_id where d.id = $1 and i.owner_id = $2::uuid", [draftId, owner.id]);
  if (!row) throw new RelayError(404, "Not found.");
  if (row.role === "primary") throw new RelayError(409, "The reply always goes with the email. To leave the whole email, say \"done\".");
  await setLinked(draftId, owner.id, { included: false });
  await addTurn(row.item_id, owner.id, "relay", "One email that went with the reply was left out from Alex's Claude chat.", "all", null);
  return { skipped: draftId };
}

export async function done(owner: Owner, itemId: string) {
  const item = await markDone(itemId, owner.id, owner.email);
  if (!item) throw new RelayError(404, "That email isn't open in Relay.");
  return { done: itemId };
}

/** "snooze to Thursday": off the list until then (London time; a bare date means 8:00). */
export async function snooze(owner: Owner, itemId: string, until: string) {
  const at = parseLondonTime(until);
  if (!at || at.getTime() < Date.now()) throw new RelayError(400, "Give a future time, like 2026-12-10 or 2026-12-10 14:00 (London).");
  const item = await updateRelayItem(itemId, owner.id, { snooze_until: at.toISOString() });
  if (!item) throw new RelayError(404, "That email isn't open in Relay.");
  return { snoozed_until: at.toISOString() };
}

/**
 * Edits. replace: Alex's own words, swapped in exactly in one draft (no model). instruction: Relay's writer (Opus, the
 * desk) changes the drafts as he asks, then the checker reads them again. Either way the approval drops, as the version changes.
 */
export async function edit(owner: Owner, itemId: string, opts: { draftId?: string; replace?: { from: string; to: string }; instruction?: string; dryRun: boolean }) {
  if (opts.replace) {
    if (!opts.draftId) throw new RelayError(400, "Say which draft to change (draft_id).");
    const rows = await going(itemId, owner.id);
    const row = rows.find((r) => r.id === opts.draftId);
    if (!row?.updated_at) throw new RelayError(404, "That draft isn't on this email.");
    const signatures = await identitySignatures();
    const main = splitCopy(row.body_text, signatures.get(row.identity_key ?? "") ?? null).main;
    const times = main.split(opts.replace.from).length - 1;
    if (times !== 1) throw new RelayError(409, times ? `"${opts.replace.from}" appears ${times} times; quote more of it.` : `"${opts.replace.from}" isn't in that draft.`);
    const body = main.replace(opts.replace.from, opts.replace.to);
    if (opts.dryRun) return { would_be: body, dry_run: true };
    await editRelayDraft(row.id, owner.id, row.updated_at, { body }, { reason: "Edited in Alex's Claude chat", by: "alex" });
    return { edited: row.id, body };
  }
  if (!opts.instruction?.trim()) throw new RelayError(400, "Say what to change.");
  if (opts.dryRun) return { would_ask_writer: opts.instruction, dry_run: true };
  const run = await startDesk(itemId, owner.id, "chat", opts.instruction);
  const status = await waitForDesk(run.id, "chat");
  if (status !== "done") throw new RelayError(502, `Relay's writer didn't finish (${status}).`);
  const [said] = await queryPg<{ text: string }>(
    "select text from relay_talk where item_id = $1 and role = 'relay' and created_at >= $2::timestamptz order by created_at desc limit 1", [itemId, run.created_at]);
  const checked = await new Promise<string>((resolve) => {
    execFile("/usr/bin/python3", [CHECKER, "--apply", "--item", itemId], { timeout: 240_000, cwd: "/root/denchclaw/scripts-live" },
      (error, stdout) => resolve(error ? "" : stdout));
  });
  let checks: unknown = null;
  try { checks = JSON.parse(checked).results; } catch { /* the card shows "not checked yet" */ }
  const rows = await going(itemId, owner.id);
  return { writer_says: said?.text ?? null, drafts: rows.map((r) => ({ ...summary(r), body: r.body_text })), checks };
}

/** A reply written in the chat needs proof the chat read the email as it is now (relay_email's read_token). */
async function requireRead(itemId: string, ownerId: string, given: string): Promise<void> {
  const item = await readRelayItem(itemId, ownerId);
  if (!item) { throw new RelayError(404, "No such email in Relay."); }
  const expected = await readTokenFor(item);
  if (!expected) { throw new RelayError(503, "Relay can't check the read just now. Try again shortly."); }
  const problem = readTokenProblem(given, expected);
  if (problem) { throw new RelayError(409, problem); }
}

export async function chatAct(tool: string, raw: unknown): Promise<unknown> {
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const dryRun = args.dry_run === true;
  const owner = await chatOwner();
  const need = (k: string) => { const v = str(k); if (!v) throw new RelayError(400, `${k} is required.`); return v; };
  switch (tool) {
    case "relay_approve": return approve(owner, need("item_id"), str("anyway") || null, dryRun);
    case "relay_unapprove": return unapprove(owner, need("item_id"));
    case "relay_send": {
      const ids = Array.isArray(args.item_ids) ? args.item_ids.filter((v): v is string => typeof v === "string") : null;
      return send(owner, ids, null, false, dryRun);
    }
    case "relay_schedule": {
      const at = parseLondonTime(need("at"));
      if (!at) throw new RelayError(400, "Give the time as 2026-12-08 09:00 (London) or an ISO time.");
      return send(owner, [need("item_id")], at, args.unless_reply === true, dryRun);
    }
    case "relay_stop": return stop(owner, need("item_id"));
    case "relay_refresh_sender": {
      // "refresh sender": Alex accepts the sender's details as they are now; the version changes, so it needs his ok again.
      const itemId = need("item_id");
      const rows = await going(itemId, owner.id);
      const targets = str("draft_id") ? rows.filter((r) => r.id === str("draft_id")) : rows;
      if (!targets.length) throw new RelayError(409, "There's no draft on this email to refresh.");
      if (dryRun) return { would_refresh: targets.map(summary), dry_run: true };
      for (const r of targets) {
        await new Promise<void>((resolve, reject) => execFile(MAIL_CLI, ["edit", "--refresh-sender", "--", r.mail_message_id!], { timeout: 60_000 },
          (error) => (error ? reject(new RelayError(502, "Couldn't refresh the sender just now. Try again in a minute.")) : resolve())));
      }
      await clearFailures(itemId);
      await addTurn(itemId, owner.id, "relay", "The sender's details were refreshed in Alex's Claude chat; it needs his ok again.", "all", null);
      return { refreshed: targets.length, next: "ok again, then send" };
    }
    case "relay_settle": {
      // "check if it went": a send that failed or is unknown after Gmail started is checked in Gmail Sent; it's marked
      // sent if it went, or put back as a draft that can be sent again.
      const itemId = need("item_id");
      const [row] = await queryPg<{ id: string }>(
        `select d.id from relay_draft d join mail_message m on m.id = d.mail_message_id join relay_item i on i.id = d.item_id
          where (d.item_id = $1 or d.linked_item_id = $1) and i.owner_id = $2::uuid and m.state in ('failed', 'unknown', 'sending')
          ${str("draft_id") ? "and d.id = $3" : ""} order by m.updated_at desc limit 1`, str("draft_id") ? [itemId, owner.id, str("draft_id")] : [itemId, owner.id]);
      if (!row) throw new RelayError(409, "Nothing on this email is waiting to be checked.");
      const out = await settleStuckSend(row.id, owner.id);
      if (out.outcome === "released") await clearFailures(itemId);
      return { ...out, meaning: out.outcome === "sent" ? "It did go: it's in Gmail Sent." : out.outcome === "released"
        ? "It didn't go. It's a draft again: approve it and send." : `Gmail isn't sure yet: ask again in ${out.retry_after_seconds ?? 60} seconds.` };
    }
    case "relay_sent": {
      const ids = Array.isArray(args.item_ids) ? args.item_ids.filter((v): v is string => typeof v === "string") : null;
      return { emails: await sentStatus(owner, ids, args.wait === true) };
    }
    case "relay_skip": return skip(owner, need("draft_id"));
    case "relay_done": return done(owner, need("item_id"));
    case "relay_snooze": return snooze(owner, need("item_id"), need("until"));
    case "relay_from": {
      // "send this one from supply@": the draft (draft_id, or the email's reply) moves to that sender.
      const itemId = need("item_id");
      const key = senderKeyOf(need("from"));
      if (!key) throw new RelayError(400, `Relay sends from ${SENDERS.map((s) => s.address).join(", ")}.`);
      const draftId = str("draft_id") || (await going(itemId, owner.id)).find((r) => r.role === "primary")?.id;
      if (!draftId) throw new RelayError(409, "There's no draft on this email to move.");
      return moveSender(owner, itemId, draftId, key, dryRun);
    }
    case "relay_write": {
      // The reply, written in the chat (or Alex's own words: alex_words). Replaces Relay's reply as one change, with Undo.
      const itemId = need("item_id");
      await requireRead(itemId, owner.id, str("read_token"));
      const key = str("from") ? senderKeyOf(str("from")) : null;
      if (str("from") && !key) throw new RelayError(400, `Relay sends from ${SENDERS.map((s) => s.address).join(", ")}.`);
      const primary = (await going(itemId, owner.id).catch(() => [])).find((r) => r.role === "primary");
      const said = await chatDeskWrite(itemId, "relay_write_reply", { body: need("body"), subject: str("subject") || undefined,
        reason: args.alex_words === true ? "Alex's words, in his Claude chat" : "Written in Alex's Claude chat" }, args.alex_words === true ? "alex" : "relay", dryRun,
        key ?? (primary ? await senderOf(primary.id) : null));
      if (!dryRun) {
        await clearFailures(itemId);
        await addTurn(itemId, owner.id, "relay", args.alex_words === true ? "The reply now has Alex's own wording (from his Claude chat)." : "The reply was rewritten in Alex's Claude chat.", "all", null);
      }
      const after = (await going(itemId, owner.id)).find((r) => r.role === "primary");
      const moved = key && after && (await senderOf(after.id)) !== key ? await moveSender(owner, itemId, after.id, key, dryRun) : null;
      return { result: said, ...(moved ? { from: moved } : {}) };
    }
    case "relay_add_email": {
      // An email that goes with this one (to a supplier, a partner, someone new), written in the chat.
      const itemId = need("item_id");
      await requireRead(itemId, owner.id, str("read_token"));
      // Who it goes from: as asked, else the same sender as the reply.
      const primary = (await going(itemId, owner.id).catch(() => [])).find((r) => r.role === "primary");
      const key = str("from") ? senderKeyOf(str("from")) : ((primary ? await senderOf(primary.id) : null) as SenderKey | null);
      if (str("from") && !key) throw new RelayError(400, `Relay sends from ${SENDERS.map((s) => s.address).join(", ")}.`);
      const to = need("to");
      const [{ started }] = await queryPg<{ started: string }>("select now()::text as started");
      const said = await chatDeskWrite(itemId, "relay_add_email", {
        to, to_kind: str("to_kind") || "other", subject: need("subject"), body: need("body"), send_mode: str("send_mode") || "with_reply",
        send_at: str("send_at") || null, why: str("why") || "Written in Alex's Claude chat", on_thread: args.on_thread === true,
        ...(str("reply_on") ? { reply_on: str("reply_on") } : {}),
      }, args.alex_words === true ? "alex" : "relay", dryRun, key);
      if (dryRun || !key) return { result: said };
      // The draft this call wrote: on this email, or on their own thread linked to it (reply_on), changed just now.
      const [made] = await queryPg<{ id: string }>(
        `select d.id from relay_draft d join mail_message m on m.id = d.mail_message_id
          where (d.item_id = $1 or d.linked_item_id = $1) and d.state in ('draft', 'gmail') and m.state = 'draft' and m.updated_at >= $3::timestamptz
            and lower($2) = any(select lower(a) from unnest(m.to_emails) a)
          order by m.updated_at desc limit 1`, [itemId, to, started]);
      if (!made) return { result: said, note: `Couldn't find the new email to set its sender; check it goes from ${key}@ on its card (relay_from).` };
      if ((await senderOf(made.id)) === key) return { result: said };
      try {
        return { result: said, from: await moveSender(owner, itemId, made.id, key, false) };
      } catch (error) {
        // The email is written; only its sender didn't change. Say so rather than fail, so the chat doesn't write it twice.
        return { result: said, note: `The email is saved, but its sender couldn't be changed to ${key}@ (${error instanceof Error ? error.message : "error"}). Try relay_from on it.` };
      }
    }
    case "relay_attach": {
      const draftId = need("draft_id");
      const [row] = await queryPg<{ item_id: string }>("select item_id from relay_draft where id = $1", [draftId]);
      const done = await attachFile(owner.id, draftId, need("message_id"), need("file"), str("name") || null, dryRun);
      if (!dryRun && row) await addTurn(row.item_id, owner.id, "relay", `Attached "${String(done.file)}" in Alex's Claude chat${done.cleaned ? " (a cleaned copy)" : ""}.`, "all", null);
      return done;
    }
    case "relay_detach": {
      const draftId = need("draft_id");
      await detachFile(draftId, owner.id, need("sha256"));
      return { detached: true };
    }
    case "relay_attach_stock": {
      const draftId = need("draft_id");
      const filters = await suggestStockFilters(draftId, owner.id);
      if (dryRun) return { would_attach_stock_list: filters, dry_run: true };
      return attachStockList(draftId, owner.id, filters);
    }
    case "relay_edit": {
      const replace = args.replace && typeof args.replace === "object" ? args.replace as { from?: unknown; to?: unknown } : null;
      return edit(owner, need("item_id"), {
        draftId: str("draft_id") || undefined, instruction: str("instruction") || undefined, dryRun,
        replace: replace && typeof replace.from === "string" && typeof replace.to === "string" && replace.from ? { from: replace.from, to: replace.to } : undefined,
      });
    }
    default: throw new RelayError(404, `Unknown tool ${tool}.`);
  }
}
