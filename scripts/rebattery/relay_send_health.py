#!/usr/bin/env python3
"""Relay send health: finds Relay emails that would fail to send, before Alex says send.

  relay_send_health.py [--force]

Runs hourly ("Relay send health" job); it checks when a sender's settings changed since its last run (the 3 Dec 2026
change that silently stopped older drafts), or on its first run after 07:00 London each day, or with --force. Then:
  - every open Relay draft's sender snapshot against its sender now, with the mail tool's own rule
    (rebattery_mail.policy.sender_changes: only what the recipient sees, for how the email goes out);
  - every approved or scheduled Relay email through the mail tool's full read-only check (`rebattery-mail check`).
Prints one short report when anything would fail (for Alex's WhatsApp), nothing otherwise. Read-only on mail; writes only
its own state file.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import psycopg2  # noqa: E402
import psycopg2.extras  # noqa: E402

from rebattery_mail import policy  # noqa: E402

DSN = "host=/var/run/postgresql dbname=denchclaw"
CLI = "/usr/local/bin/rebattery-mail"
STATE = Path("/root/.hermes/workspace/relay/send-health.json")
LONDON = ZoneInfo("Europe/London")


def due(state: dict, identities_stamp: str, now: dt.datetime, force: bool) -> str | None:
    """Why to run now, or None: a sender changed, the morning run, or forced."""
    if force:
        return "asked"
    if "identities" not in state:
        return "first check"
    if state.get("identities") != identities_stamp:
        return "a sender's settings changed"
    local = now.astimezone(LONDON)
    if local.hour >= 7 and state.get("morning") != local.date().isoformat():
        return "morning check"
    return None


IDENTITY_COLUMNS = "key, address, display_name, reply_to, gmail_account, postmark_stream, transactional_postmark_stream, active"


def identities_fingerprint(cur) -> str:
    """The senders' details themselves, hashed: any change shows, even one made without touching updated_at."""
    cur.execute(f"select {IDENTITY_COLUMNS} from mail_identity order by key")
    return hashlib.sha256(json.dumps([dict(r) for r in cur.fetchall()], default=str, sort_keys=True).encode()).hexdigest()[:16]


def as_sent(author: dict, transport: str | None) -> dict:
    """The identity as the mail tool sends it (policy.identity): transactional Postmark mail takes its transactional stream."""
    if str(transport or "").startswith("postmark-transactional") and author.get("transactional_postmark_stream"):
        return {**author, "postmark_stream": author["transactional_postmark_stream"]}
    return author


def stale_senders(cur) -> list[dict]:
    """Open Relay drafts whose sender changed, in a way the recipient would see, since they were written."""
    cur.execute(f"select {IDENTITY_COLUMNS} from mail_identity")
    ids = {r["key"]: dict(r) for r in cur.fetchall()}
    cur.execute("""select m.id, m.identity_key, m.transport, m.personalization->'identity_snapshot' as snap,
                          coalesce(i.counterpart_name, i.counterpart_email) as name
                     from relay_draft d join mail_message m on m.id = d.mail_message_id join relay_item i on i.id = d.item_id
                    where d.state in ('draft', 'gmail') and m.state = 'draft' and i.status in ('open', 'review')""")
    out = []
    for r in cur.fetchall():
        author = ids.get(r["identity_key"])
        changed = policy.sender_changes(r["snap"] or {}, as_sent(author, r["transport"]), r["transport"]) if author and r["snap"] else ["snapshot_missing"]
        if changed:
            out.append({"id": r["id"], "name": r["name"], "sender": r["identity_key"], "changed": changed})
    return out


def failing_queued(cur) -> list[dict]:
    """Approved or scheduled Relay emails that the mail tool's full check would refuse now."""
    cur.execute("""select m.id, coalesce(i.counterpart_name, i.counterpart_email) as name
                     from relay_draft d join mail_message m on m.id = d.mail_message_id join relay_item i on i.id = d.item_id
                    where d.state in ('draft', 'gmail') and m.state = 'draft' and i.status in ('open', 'review')
                      and (d.approved_version is not null or m.personalization ? 'scheduled_send') limit 40""")
    out = []
    for r in cur.fetchall():
        try:
            res = subprocess.run([CLI, "check", r["id"]], capture_output=True, text=True, timeout=90)
        except (subprocess.TimeoutExpired, OSError):
            out.append({"id": r["id"], "name": r["name"], "rules": ["check_unavailable"]})
            continue
        try:
            answer = json.loads(res.stdout or "")
        except ValueError:  # the check itself couldn't run: say so rather than pass it
            out.append({"id": r["id"], "name": r["name"], "rules": ["check_unavailable"]})
            continue
        problems = answer.get("problems") or ([answer] if answer.get("refused") else [])
        if problems:
            out.append({"id": r["id"], "name": r["name"], "rules": [p.get("refused") for p in problems]})
    return out


def report(stale: list[dict], queued: list[dict], why: str) -> str:
    if not stale and not queued:
        return ""
    lines = [f"Relay send check ({why}):"]
    if queued:
        lines.append(f"- {len(queued)} approved or scheduled email(s) would not send now: " +
                     ", ".join(f"{q['name']} ({', '.join(r.replace('_', ' ') for r in q['rules'] if r)})" for q in queued[:6]))
    if stale:
        by = {}
        for s in stale:
            by.setdefault((s["sender"], ", ".join(c.replace("_", " ") for c in s["changed"])), []).append(s["name"])
        for (sender, changed), names in by.items():
            lines.append(f"- {len(names)} draft(s) from {sender}@ were written before its {changed} changed, so they'd be refused: "
                         + ", ".join(n or "?" for n in names[:6]) + ("…" if len(names) > 6 else ""))
    lines.append("Ask in your Relay chat to fix them before sending.")
    return "\n".join(lines)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args(argv)
    conn = psycopg2.connect(DSN, options="-c default_transaction_read_only=on")
    cur = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    stamp = identities_fingerprint(cur)
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    now = dt.datetime.now(dt.timezone.utc)
    why = due(state, stamp, now, args.force)
    if not why:
        return 0
    text = report(stale_senders(cur), failing_queued(cur), why)
    if text:
        print(text)
    STATE.parent.mkdir(parents=True, exist_ok=True)
    local = now.astimezone(LONDON)
    STATE.write_text(json.dumps({"identities": stamp, "morning": local.date().isoformat() if local.hour >= 7 else state.get("morning"),
                                 "last_run": now.isoformat()}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
