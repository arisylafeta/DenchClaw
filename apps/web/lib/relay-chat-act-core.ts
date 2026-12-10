/**
 * Relay in Alex's Claude chat, the acting part's pure rules: what "ok" needs before it approves a draft, what "send"
 * needs before anything goes, and reading the times he types. The server side is relay-chat-act.ts.
 */
import { createHash } from "node:crypto";
import { londonWallToUtc } from "./relay-send-time";
import { isSenderKey, SENDERS, type SenderKey } from "./relay-senders";

/** At most this many emails go in one "send" from the chat. */
export const MAX_CHAT_SEND = 15;
/** How long a send from the chat waits before it goes: "stop" in the chat cancels it. */
export const CHAT_HOLD_SECONDS = 120;

export type ApprovalDraft = {
  label: string;
  /** What is wrong with this version: the checker's must_fix and the card's own flags. */
  wrong: string[];
  /** Gaps only Alex can fill, still in the draft. */
  gaps: string[];
  hasRecipient: boolean;
};

/**
 * Why "ok" can't approve these drafts, or [] when it can. Gaps always block (fill them first); what is wrong blocks
 * unless Alex says "ok anyway", which is recorded with the approval.
 */
export function approvalProblems(drafts: ApprovalDraft[], anyway: boolean): string[] {
  const out: string[] = [];
  for (const d of drafts) {
    if (!d.hasRecipient) out.push(`${d.label} has no recipient.`);
    if (d.gaps.length) out.push(`${d.label} still has ${d.gaps.length === 1 ? "a gap" : "gaps"} to fill: ${d.gaps.join("; ")}.`);
    if (d.wrong.length && !anyway) out.push(`${d.label} is marked wrong: ${d.wrong.join("; ")}. Fix it, or say "ok anyway".`);
  }
  return out;
}

export type SendDraft = { label: string; version: string | null; approved: string | null; wrongNow: string[]; override: string | null };

/**
 * Why an email can't go from the chat, or [] when it can: every draft going must be approved, on the version it has now,
 * and nothing may be newly wrong with it unless the approval said "ok anyway".
 */
export function sendProblems(drafts: SendDraft[], same: (a: string, b: string) => boolean): string[] {
  const out: string[] = [];
  for (const d of drafts) {
    if (!d.approved) { out.push(`${d.label} isn't approved.`); continue; }
    if (!d.version || !same(d.approved, d.version)) { out.push(`${d.label} changed since you approved it.`); continue; }
    if (d.wrongNow.length && !d.override) out.push(`${d.label} is marked wrong: ${d.wrongNow.join("; ")}.`);
  }
  return out;
}

/**
 * A time Alex gave, as an instant: an ISO time with its zone, or a London wall-clock "YYYY-MM-DD HH:MM", or a bare date
 * (8:00 that morning, when Relay's quick picks start). null when it can't be read.
 */
export function parseLondonTime(text: string): Date | null {
  const t = text.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(t)) {
    const d = new Date(t);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const m = t.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  if (!m) return null;
  const time = m[2] ? `${m[2].padStart(2, "0")}:${m[3]}` : "08:00";
  const d = londonWallToUtc(m[1], time);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * The proof that the chat read the email before writing a reply to it: relay_email hands it out, relay_write and
 * relay_add_email need it. It is tied to the thread's newest message (its id), so an email that arrives after the read
 * needs a fresh read. Keyed with the internal secret so it can't be made up.
 */
export function readToken(secret: string, itemId: string, newestMessageId: string | null): string {
  return createHash("sha256").update(`relay-read:${secret}:${itemId}:${newestMessageId ?? "none"}`).digest("hex").slice(0, 16);
}

/** Why the chat can't write yet, or null when the token shows it read the email as it is now. */
export function readTokenProblem(given: string, expected: string): string | null {
  if (!given) { return "Read the email first: call relay_email for this item and pass its read_token. It shows the whole thread, everyone on it (cc too) and what was already said."; }
  if (given !== expected) { return "The thread has changed since you read it (a new email came in). Call relay_email again and pass the new read_token."; }
  return null;
}

/** "send this one from supply@": who a draft goes from, by key ("alex", "buy", "supply", "hello") or address. */
export function senderKeyOf(value: string): SenderKey | null {
  const v = value.trim().toLowerCase().replace(/@.*$/, "").replace(/@$/, "");
  return isSenderKey(v) ? v : (SENDERS.find((s) => s.address === value.trim().toLowerCase())?.key ?? null);
}

/**
 * A send that didn't go, or a draft the mail check refuses, in Alex's words: what happened and what to do. The mail
 * tool's rule names (rebattery_mail) and the send runner's (relay_send.py) on the left.
 */
export function sendProblemWords(rule: string, detail: Record<string, unknown> = {}): string {
  const changed = Array.isArray(detail.changed) ? (detail.changed as string[]).map((k) => k.replace(/_/g, " ")).join(", ") : "";
  const words: Record<string, string> = {
    approval_identity_mismatch: `the sender's details changed since this was written${changed ? ` (${changed})` : ""}: say "refresh sender" to accept the sender as it is now, then ok again`,
    thread_has_reply: "they wrote again after this was drafted, so this draft can't go as is: read their new email and send a fresh reply from Relay's page or Gmail",
    they_replied: "they wrote again after this was drafted, so this draft can't go as is: read their new email and send a fresh reply from Relay's page or Gmail",
    they_replied_first: "they replied first, so this follow-up wasn't needed: nothing to do",
    preflight_error: "the mail check refused it just before sending",
    send_timed_out: "Gmail didn't answer in time: check Gmail Sent before sending it again",
    schedule_changed: "it was edited after you said send: approve it again, then send",
    schedule_missed: "its send time passed while Relay's sender was down: say send again",
    schedule_invalid: "the send had no approver on record: approve it again, then send",
    live_send_disabled: "sending is switched off on the server",
    gmail_auth_unavailable: "Gmail's sign-in failed on the server, so nothing could go: try again in a few minutes, or ask Ari",
    gmail_send_as_missing: "Gmail can't send as this address yet (Settings, Accounts, Send mail as)",
    recipient_suppressed: "the recipient is on the do-not-email list (a bounce or a complaint)",
    recipient_opted_out: "the recipient opted out of email from us",
    recipient_unverified: "the recipient's address isn't verified yet",
    literal_merge_token: "a placeholder like {first_name} is still in the email",
    approval_digest_mismatch: "it changed after it was approved: approve it again, then send",
    approval_stale: "its approval is out of date: approve it again, then send",
    reply_anchor_missing: "the email it replies to can't be found in Gmail yet: try again in a few minutes",
    gmail_reply_anchor_missing: "the email it replies to can't be found in Gmail yet: try again in a few minutes",
    identity_unavailable: "its sender is switched off: move it to another sender with relay_from",
    signature_missing: "a team-inbox email needs the team signature",
    not_a_draft: "it has already been sent or is being sent",
  };
  return words[rule] ?? `the mail check refused it (${rule.replace(/_/g, " ")})`;
}
