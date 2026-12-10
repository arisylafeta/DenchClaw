#!/usr/bin/env python3
"""Relay background send: runs `rebattery-mail send` for one approved draft, detached from the web request.

Started by the CRM after Alex confirms (lib/relay.ts queueSend) as: relay_send.py <mail_message id> <approver email>
Send later: `relay_send.py --due` (cron, every minute) sends each draft whose personalization.scheduled_send time has
come (set by lib/relay.ts scheduleSend), through the same path. It claims a schedule by removing it, so a draft is
tried once; it refuses a draft edited after scheduling (the pinned version differs) or one more than MISSED_AFTER late.
A schedule with `unless_reply` (a linked chase from Relay's chat, lib/relay-talk.ts) is cancelled instead if one of the
people it names wrote on one of its threads after it was scheduled: "Not sent: they replied first".
Prints one line per Relay email that did not go (whichever runner tried it, once each, by name and in plain words, for
Alex's WhatsApp through the "Relay send later" job), nothing otherwise.
The mail CLI owns the send and its safety gates (approval digest, reply check, suppression, idempotency claim)
and records failures after its claim. This runner only adds what the CLI cannot: a refusal BEFORE the claim leaves
the draft untouched, so the reason is stored in personalization.send_failure for Relay to show. The field is not
part of the approval digest.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone

import psycopg2

DSN = os.environ.get("RELAY_DSN", "host=/var/run/postgresql dbname=denchclaw")
CLI = "/usr/local/bin/rebattery-mail"
TIMEOUT = 900  # well past any normal send; the CLI's own provider timeouts are 30-180 s
MISSED_AFTER = timedelta(hours=6)  # a send-later time this far gone (runner down) waits for Alex instead


def note(conn, message_id: str, failure: dict | None) -> None:
    with conn.cursor() as cur:
        if failure is None:
            cur.execute("update mail_message set personalization = personalization - 'send_failure' where id = %s and state = 'draft'", (message_id,))
        else:
            stamped = {**failure, "at": datetime.now(timezone.utc).isoformat()}
            cur.execute("""update mail_message set personalization = jsonb_set(coalesce(personalization, '{}'::jsonb), '{send_failure}', %s::jsonb, true)
                where id = %s and state = 'draft'""", (json.dumps(stamped), message_id))
    conn.commit()


def refusal(stdout: str, stderr: str) -> dict:
    for text in (stdout, stderr):
        start = text.find("{")
        if start != -1:
            try:
                data = json.loads(text[start:])
                return {"reason": data.get("refused") or data.get("error") or "send_failed", "detail": data}
            except ValueError:
                pass
    line = (stderr or stdout).strip().splitlines()[-1:] or ["send_failed"]
    return {"reason": "send_failed", "detail": {"message": line[0][:300]}}


def main(message_id: str, approver: str) -> int:
    if not re.fullmatch(r"[\w:.-]{1,200}", message_id) or "@" not in approver:
        return 2
    conn = psycopg2.connect(DSN)
    try:
        note(conn, message_id, None)
        try:
            result = subprocess.run([CLI, "send", "--apply", "--approved-by", approver, "--", message_id],
                                    text=True, capture_output=True, timeout=TIMEOUT, check=False)
        except subprocess.TimeoutExpired:
            # The CLI marks a claimed message unknown itself; a draft that never got claimed gets the reason here.
            note(conn, message_id, {"reason": "send_timed_out", "detail": {}})
            return 1
        if result.returncode:
            note(conn, message_id, refusal(result.stdout or "", result.stderr or ""))
            return 1
        return 0
    finally:
        conn.close()


THEY_REPLIED = {"reason": "they_replied_first", "detail": {"message": "Not sent: they replied first"}}


def decide(row: dict, now: datetime) -> dict | None:
    """What to do with one claimed schedule: None to send it, else the failure to record on the draft."""
    if row.get("replied"):
        return THEY_REPLIED
    if not row["same_version"]:
        return {"reason": "schedule_changed", "detail": {"at": row["at"]}}
    if now - row["at"] > MISSED_AFTER:
        return {"reason": "schedule_missed", "detail": {"at": row["at"]}}
    if not row["by"] or "@" not in row["by"]:
        return {"reason": "schedule_invalid", "detail": {}}
    return None


RECLAIM_AFTER = timedelta(minutes=20)  # a claim this old was left by a runner that died; the next run retries it
AT_SQL = "(case when m.personalization->'scheduled_send'->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' then (m.personalization->'scheduled_send'->>'at')::timestamptz end)"
# unless_reply: {threads: [mail_thread ids], from: [addresses]}. They replied: one of those people wrote on one of those
# threads after the send was scheduled (set_at).
REPLIED_SQL = """coalesce(m.personalization->'scheduled_send' ? 'unless_reply' and exists (
    select 1 from mail_message r
    where r.direction = 'inbound'
      and r.thread_id in (select jsonb_array_elements_text(m.personalization->'scheduled_send'->'unless_reply'->'threads'))
      and lower(trim(r.from_email)) in (select lower(trim(a)) from jsonb_array_elements_text(m.personalization->'scheduled_send'->'unless_reply'->'from') a)
      and coalesce(r.sent_at, r.accepted_at, r.created_at) > (m.personalization->'scheduled_send'->>'set_at')::timestamptz), false)"""


def claim_next(conn) -> dict | None:
    """Claims the next due schedule (one row per transaction) by stamping claimed_at, keeping the pin so a runner that
    dies mid-way is retried. Only drafts Relay still holds count: a draft dropped by Done or a re-draft never sends.
    same_version compares the pinned version and attachments with the draft as it is now, just before sending."""
    with conn.cursor() as cur:
        cur.execute(f"""with d as (
              select m.id from mail_message m
              where m.state = 'draft' and m.personalization ? 'scheduled_send' and {AT_SQL} <= now()
                and exists (select 1 from relay_draft rd where rd.mail_message_id = m.id and rd.state in ('draft','gmail'))
                and coalesce((m.personalization->'scheduled_send'->>'claimed_at')::timestamptz, '-infinity') < now() - %s::interval
              order by {AT_SQL} limit 1
              for update of m skip locked)
            update mail_message m set personalization = jsonb_set(m.personalization, '{{scheduled_send,claimed_at}}', to_jsonb(now()), true)
            from d where m.id = d.id
            returning m.id, m.personalization->'scheduled_send'->>'by', {AT_SQL},
              coalesce(m.updated_at = (m.personalization->'scheduled_send'->>'version')::timestamptz
                and coalesce(m.personalization->'scheduled_send'->'attachments', 'null'::jsonb) = coalesce(m.personalization->'attachments', 'null'::jsonb), false),
              {REPLIED_SQL}""",
                    (f"{int(RECLAIM_AFTER.total_seconds())} seconds",))
        r = cur.fetchone()
    conn.commit()
    return {"id": r[0], "by": r[1], "at": r[2], "same_version": r[3], "replied": r[4]} if r else None


def unpin(conn, message_id: str) -> None:
    with conn.cursor() as cur:
        cur.execute("update mail_message set personalization = personalization - 'scheduled_send' where id = %s", (message_id,))
    conn.commit()


# What a failed send means for Alex, by the mail tool's or this runner's rule; lib/relay-chat-act-core.ts sendProblemWords
# says the same in his chat.
WORDS = {
    "approval_identity_mismatch": "the sender's details changed since it was written",
    "thread_has_reply": "they wrote again before it went", "they_replied": "they wrote again before it went",
    "schedule_changed": "it was edited after you said send", "schedule_missed": "its send time passed while the sender was down",
    "live_send_disabled": "sending is switched off on the server", "gmail_auth_unavailable": "Gmail's sign-in failed on the server",
    "recipient_suppressed": "the recipient is on the do-not-email list", "recipient_opted_out": "the recipient opted out",
    "send_timed_out": "Gmail didn't answer in time (check Sent before sending again)",
}


def announce_failures(conn) -> None:
    """One line per Relay email that failed and hasn't been announced, then marks it announced. Covers sends tried by
    any runner (the one the CRM starts after Undo, and this job), so no failure is silent."""
    with conn.cursor() as cur:
        cur.execute("""select m.id, coalesce(i.counterpart_name, i.counterpart_email), d.role, m.subject, m.personalization->'send_failure'->>'reason'
                         from mail_message m join relay_draft d on d.mail_message_id = m.id join relay_item i on i.id = d.item_id
                        where m.state = 'draft' and m.personalization ? 'send_failure' and d.state in ('draft', 'gmail')
                          and not coalesce((m.personalization->'send_failure'->>'announced')::boolean, false)
                        order by m.id limit 20""")
        rows = cur.fetchall()
        for message_id, name, role, subject, reason in rows:
            what = "reply to" if role == "primary" else "email to"
            print(f"Relay couldn't send your {what} {name or 'them'} (\"{(subject or '')[:60]}\"): {WORDS.get(reason or '', (reason or 'unknown').replace('_', ' '))}. "
                  "Open your Relay chat to fix it, then say send.")
            cur.execute("""update mail_message set personalization = jsonb_set(personalization, '{send_failure,announced}', 'true'::jsonb, true)
                            where id = %s""", (message_id,))
    conn.commit()


def run_due(limit: int = 50) -> int:
    """Sends due scheduled drafts one at a time. Per-email failures are recorded on the draft and printed (no
    addresses); the exit code is non-zero only when the runner itself breaks."""
    conn = psycopg2.connect(DSN)
    try:
        for _ in range(limit):
            row = claim_next(conn)
            if not row:
                break
            problem = decide(row, datetime.now(timezone.utc))
            if problem:
                note(conn, row["id"], problem)
                ok = False
            else:
                ok = main(row["id"], row["by"]) == 0
            unpin(conn, row["id"])
        announce_failures(conn)
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--due"]:
        sys.exit(run_due())
    sys.exit(main(*(sys.argv[1:3] + ["", ""])[:2]))
