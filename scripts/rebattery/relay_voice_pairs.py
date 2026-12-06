#!/usr/bin/env python3
"""How Alex edits drafts: pairs of a draft written for him and what he actually sent, for his Claude chat's voice.

  relay_voice_pairs.py [--transcript PATH ...] [--out PATH] [--days 60]

Sources: drafts Claude wrote in his chats (the create_draft/update_draft calls in his Claude Code transcripts changed in
the window, "Emails - Drafting" among them) and Relay's drafts (relay_draft.original_body against sent_body). Each draft is matched to the
email he sent (same person, within 7 days, similar enough to be the same email but not identical). Writes one JSON line
per pair: {source, to, contact_type, draft, sent, sent_at}. Read-only on mail; writes only the out file. The file holds
mail text, so it lives in his private workspace.
"""
from __future__ import annotations

import argparse
import datetime as dt
import difflib
import json
import re
import sys
from pathlib import Path

import psycopg2
import psycopg2.extras

DSN = "host=/var/run/postgresql dbname=denchclaw"
TRANSCRIPT_DIR = Path("/root/.claude-alex/projects/-root--hermes")  # Alex's Claude chats on this machine ("Emails - Drafting" and the rest)
OUT = "/root/.hermes/workspace/relay/voice-pack/edits.jsonl"
OURS = ("alex@rebattery.io", "buy@rebattery.io", "supply@rebattery.io")
SIGNATURE = re.compile(r"\n\s*(Alex Polglase|FOUNDER\b|rebattery\.io\s*[●|]|https://rebattery\.io/ \|).*", re.S)
QUOTE = re.compile(r"\n(On .{5,120}wrote:|-----Original Message-----|From: .+\nSent: ).*", re.S)


def clean(text: str | None) -> str:
    t = (text or "").replace("\r", "")
    t = QUOTE.sub("", t)
    t = SIGNATURE.sub("", t)
    t = "\n".join(line for line in t.split("\n") if not line.startswith(">"))
    return re.sub(r"\n{3,}", "\n\n", t).strip()


def similarity(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, a[:1500], b[:1500]).ratio()


def claude_drafts(paths: list[str]) -> list[dict]:
    """The last version of each draft Claude wrote in these transcripts, with who it was to and when."""
    drafts: dict[str, dict] = {}
    to_by_draft: dict[str, str] = {}
    for path in paths:
        if not Path(path).exists():
            continue
        for line in open(path, encoding="utf-8"):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") != "assistant":
                continue
            for c in (e.get("message") or {}).get("content") or []:
                if not isinstance(c, dict) or c.get("type") != "tool_use" or not str(c.get("name", "")).endswith(("create_draft", "update_draft")):
                    continue
                inp = c.get("input") or {}
                body = clean(inp.get("body"))
                if not body:
                    continue
                to = ((inp.get("to") or [None])[0] or "").lower() or to_by_draft.get(inp.get("draftId", ""), "")
                if inp.get("draftId") and to:
                    to_by_draft[inp["draftId"]] = to
                key = inp.get("draftId") or f"{to}|{body[:40]}"
                drafts[key] = {"to": to, "draft": body, "at": e.get("timestamp")}
    return [d for d in drafts.values() if d["to"]]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--transcript", action="append")
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--days", type=int, default=60)
    args = ap.parse_args(argv)
    cur = psycopg2.connect(DSN, options="-c default_transaction_read_only=on").cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    since = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=args.days)
    cur.execute("""select lower(a) as to_email, body_text, coalesce(sent_at, accepted_at, created_at) as at
                     from mail_message, unnest(coalesce(to_emails, '{}')) a
                    where direction = 'outbound' and lower(from_email) = any(%s) and state in ('accepted', 'frozen') and campaign_id is null
                      and coalesce(sent_at, accepted_at, created_at) > %s""", (list(OURS), since))
    sent_by_to: dict[str, list[dict]] = {}
    for r in cur.fetchall():
        sent_by_to.setdefault(r["to_email"], []).append({"text": clean(r["body_text"]), "at": r["at"]})
    cur.execute("select lower(counterpart_email) as email, contact_type from relay_item where contact_type is not null order by updated_at")
    kinds = {r["email"]: r["contact_type"] for r in cur.fetchall()}

    pairs, seen = [], set()
    recent = [str(p) for p in TRANSCRIPT_DIR.glob("*.jsonl") if p.stat().st_mtime > since.timestamp()]
    for d in claude_drafts(args.transcript or recent):
        at = dt.datetime.fromisoformat(d["at"].replace("Z", "+00:00")) if d.get("at") else since
        best, best_s = None, 0.0
        for s in sent_by_to.get(d["to"], []):
            if not (at - dt.timedelta(hours=1) <= s["at"] <= at + dt.timedelta(days=7)):
                continue
            sim = similarity(d["draft"], s["text"])
            if sim > best_s:
                best, best_s = s, sim
        if best and 0.5 <= best_s < 0.98 and (d["to"], best["text"][:60]) not in seen:
            seen.add((d["to"], best["text"][:60]))
            pairs.append({"source": "Emails - Drafting", "to": d["to"], "contact_type": kinds.get(d["to"]), "draft": d["draft"], "sent": best["text"],
                          "sent_at": best["at"].isoformat()})
    cur.execute("""select d.original_body, d.sent_body, d.sent_at, i.counterpart_email, i.contact_type from relay_draft d join relay_item i on i.id = d.item_id
                    where d.sent_body is not null and d.original_body is not null and d.sent_at > %s""", (since,))
    for r in cur.fetchall():
        draft, sent = clean(r["original_body"]), clean(r["sent_body"])
        if draft and sent and similarity(draft, sent) < 0.98:
            pairs.append({"source": "Relay", "to": (r["counterpart_email"] or "").lower() or None, "contact_type": r["contact_type"], "draft": draft,
                          "sent": sent, "sent_at": r["sent_at"].isoformat()})
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("".join(json.dumps(p, ensure_ascii=False) + "\n" for p in sorted(pairs, key=lambda p: p["sent_at"])))
    out.chmod(0o600)
    print(json.dumps({"pairs": len(pairs), "from_chat": sum(p["source"] != "Relay" for p in pairs), "from_relay": sum(p["source"] == "Relay" for p in pairs), "out": str(out)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
