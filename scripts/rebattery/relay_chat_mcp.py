#!/usr/bin/env python3
"""Relay for Alex's own Claude chats: an MCP server over stdio, with no dependencies.

Registered in Alex's Claude Code settings (/root/.claude-alex/.claude.json, user scope), so every Claude Code chat on this
machine can ask Relay who is waiting, read one email or person in full, and use Relay's look-ups (prices, call times,
marketplace, CRM), and act on his word: approve ("ok"), edit, leave out, done, snooze, send, send later and stop. Reading
tools POST to the CRM's /api/relay/internal/chat/tools/<tool>, acting tools to /api/relay/internal/chat/act/<tool>, with the
internal secret (read from its 0600 file). Sending only sends drafts Alex approved on the version they still have, through
Relay's own send and its checks, held two minutes; Alex's Claude settings ask before relay_send, relay_schedule and
relay_stop run. The desk's own server is relay_desk_mcp.py.
"""
from __future__ import annotations

import sys
from typing import Any

from relay_desk_mcp import CRM_URL, TOOLS as DESK_TOOLS, Server, _S, _schema, http_post, read_secret

SHARED = ("relay_threads", "relay_call_slots", "crm_query", "marketplace_account", "marketplace_listings", "marketplace_deal", "penny_price")
READ = {"readOnlyHint": True}
CHANGE = {"readOnlyHint": False, "destructiveHint": False}
SENDS = {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True}
_DRY = {"type": "boolean", "description": "True to try it: says what would happen and changes nothing."}
_ITEM = {"type": "string", "description": "The email's item_id, from relay_inbox or relay_person."}

ACT_TOOLS: list[dict[str, Any]] = [
    {"name": "relay_approve", "description": "Alex said \"ok\" to an email: approves the reply and the emails that go with it, exactly as they are now. "
     "Refused (with the reason) when a draft still has a gap, has no recipient, or is marked wrong; pass anyway (his reason) only when he says "
     "\"ok anyway\". Any later change drops the approval. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "anyway": {"type": "string", "description": "Only when Alex says \"ok anyway\": his words."}, "dry_run": _DRY}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_unapprove", "description": "Takes back an approval on an email.", "inputSchema": _schema({"item_id": _ITEM}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_edit", "description": "Changes a draft as Alex asks. replace {from, to} with draft_id swaps his exact words in (no AI). instruction hands "
     "his request to Relay's writer (Opus), which changes the drafts in place; the checker then reads them again and the new drafts come back. Either "
     "way the approval drops: show him the result and ask for \"ok\" again. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "draft_id": _S, "replace": {"type": "object", "properties": {"from": _S, "to": _S}},
                             "instruction": _S, "dry_run": _DRY}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_from", "description": "Changes who a draft goes from: from is alex, buy, supply or hello (or the address). Defaults to the email's "
     "reply; draft_id for another draft. Uses Relay's own switch: the sign-off changes with it (\"The ReBattery team\" for buy@ and supply@), and it "
     "is refused while a send is waiting. The approval drops: show it and ask for ok again. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "from": _S, "draft_id": _S, "dry_run": _DRY}, ["item_id", "from"]), "annotations": CHANGE},
    {"name": "relay_write", "description": "Saves the reply you wrote with Alex as Relay's reply to this email (alex_words true only when he wrote out or "
     "pasted the email himself, never for a gist you wrote up). Needs read_token from relay_email: read the thread first. Replaces the old reply "
     "(Undo keeps it). Plain text; bold and markdown are removed. from: alex, buy, supply or hello (default: as the reply is now). Same checks as "
     "Relay's writer (buyer/supplier details, prices). The approval drops: show it and ask for ok. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "read_token": _S, "body": _S, "subject": _S, "from": _S, "alex_words": {"type": "boolean"}, "dry_run": _DRY},
                           ["item_id", "read_token", "body"]), "annotations": CHANGE},
    {"name": "relay_add_email", "description": "Adds an email that goes with this one (to a supplier, partner or anyone else), written in the chat: "
     "to, to_kind (buyer, supplier or other), subject, body, on_thread (reply on their thread with Alex) and send_mode (with_reply by default). "
     "Needs read_token from relay_email. from: alex, buy, supply or hello (default: the reply's sender). Same checks as Relay's writer. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "read_token": _S, "to": _S, "to_kind": _S, "subject": _S, "body": _S, "on_thread": {"type": "boolean"}, "send_mode": _S,
                             "send_at": _S, "why": _S, "from": _S, "alex_words": {"type": "boolean"}, "dry_run": _DRY}, ["item_id", "read_token", "to", "subject", "body"]), "annotations": CHANGE},
    {"name": "relay_attach", "description": "Attaches a file to a draft, from relay_files (message_id and file). A file someone sent us that goes to "
     "anyone else is cleaned of who sent it first (names, company, contacts, test-report ids, QR codes) and the answer lists preview images of the "
     "cleaned pages: Read them and show Alex before he says ok. Word or Excel from a third party is refused. name: a neutral filename for a cleaned copy. "
     "The approval drops: ask for ok again with the file listed. Nothing is sent.",
     "inputSchema": _schema({"draft_id": _S, "message_id": _S, "file": _S, "name": _S, "dry_run": _DRY}, ["draft_id", "message_id", "file"]), "annotations": CHANGE},
    {"name": "relay_detach", "description": "Removes a file from a draft by its sha256 (from the card's files).",
     "inputSchema": _schema({"draft_id": _S, "sha256": _S}, ["draft_id", "sha256"]), "annotations": CHANGE},
    {"name": "relay_attach_stock", "description": "Builds Relay's stock list for what the email asks about (privacy-checked: no supplier details) and attaches it to a draft.",
     "inputSchema": _schema({"draft_id": _S, "dry_run": _DRY}, ["draft_id"]), "annotations": CHANGE},
    {"name": "relay_skip", "description": "Leaves out one email that goes with the reply (a supplier or partner email) by its draft_id. To leave the whole email, use relay_done.",
     "inputSchema": _schema({"draft_id": _S}, ["draft_id"]), "annotations": CHANGE},
    {"name": "relay_done", "description": "Marks an email done in Relay (Alex dealt with it, or it needs nothing).", "inputSchema": _schema({"item_id": _ITEM}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_snooze", "description": "Takes an email off the list until a time: until as 2026-12-10 (8:00 London) or 2026-12-10 14:00 (London).",
     "inputSchema": _schema({"item_id": _ITEM, "until": _S}, ["item_id", "until"]), "annotations": CHANGE},
    {"name": "relay_send", "description": "SENDS EMAIL as Alex. Only when he says \"send\". Sends every approved email (or the item_ids named), each reply "
     "with the emails that go with it, through Relay's checks; anything not approved, changed since, or marked wrong is refused and named. Each send "
     "waits two minutes before it goes: relay_stop cancels it. At most 15 emails at once. Run it with dry_run first and show Alex the list.",
     "inputSchema": _schema({"item_ids": {"type": "array", "items": _S}, "dry_run": _DRY}), "annotations": SENDS},
    {"name": "relay_schedule", "description": "SENDS EMAIL LATER as Alex: the approved email at a time (2026-12-08 09:00, London), and with unless_reply only "
     "if they haven't written by then. Same checks as relay_send.",
     "inputSchema": _schema({"item_id": _ITEM, "at": _S, "unless_reply": {"type": "boolean"}, "dry_run": _DRY}, ["item_id", "at"]), "annotations": SENDS},
    {"name": "relay_refresh_sender", "description": "\"refresh sender\": when a send was refused because the sender's details changed since the draft "
     "was written (its name or reply-to), accept the sender as it is now. The approval drops: show the card and ask for ok again. Nothing is sent.",
     "inputSchema": _schema({"item_id": _ITEM, "draft_id": _S, "dry_run": _DRY}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_settle", "description": "\"check if it went\": for an email whose send failed or is unknown after Gmail started, checks Gmail Sent. "
     "Says it went (marked sent), or puts it back as a draft to approve and send again, or asks to wait. Never sends.",
     "inputSchema": _schema({"item_id": _ITEM, "draft_id": _S}, ["item_id"]), "annotations": CHANGE},
    {"name": "relay_sent", "description": "Did it go? Each email's send state: sent (with the time), waiting (with when it goes), sending, or failed "
     "(with why, in plain words). item_ids for particular emails, else everything sent or scheduled from Relay in the last day. wait true holds "
     "until the sends of the last few minutes have gone or failed (up to about two and a half minutes): use it right after relay_send. Read only.",
     "inputSchema": _schema({"item_ids": {"type": "array", "items": _S}, "wait": {"type": "boolean"}}), "annotations": READ},
    {"name": "relay_stop", "description": "Stops every send still waiting on an email (sent from the chat in the last two minutes, or scheduled).",
     "inputSchema": _schema({"item_id": _ITEM}, ["item_id"]), "annotations": SENDS},
]
ACT_NAMES = {t["name"] for t in ACT_TOOLS}
# relay_sent reads only, but it answers from the act endpoint, beside relay_send.
ACT_ROUTE = ACT_NAMES | {"relay_sent"}

TOOLS: list[dict[str, Any]] = [
    {"name": "relay_inbox", "description": "Alex's morning list from Relay, as cards: everyone waiting on a reply, most urgent first. The top ones "
     "(default 15) come as cards: their ask and newest email, Relay's drafts in full (the reply and the emails that go with it, each with draft_id "
     "and version), a status (ready, stale: the conversation moved on since it was drafted, or no draft), a one-line summary ('2 wrong · 1 needs you'), and per draft what is wrong, "
     "what needs Alex (gaps) and what to check. Then everyone else waiting, one line each (also_waiting: never leave them out), emails that aged out while they still waited "
     "(dropped), and the people Alex is waiting on (waiting_on_them). Start here for 'what emails do I need to reply to'. Read only.",
     "inputSchema": _schema({"limit": {"type": "integer", "description": "Cards in full, default 15, at most 40."}}), "annotations": READ},
    {"name": "relay_email", "description": "One email in full by item_id (from relay_inbox or relay_person): the whole thread cleaned, Relay's drafts with "
     "versions, the stock that fits with Relay's prices, their other waiting emails, related threads with suppliers, and Alex's rules. Read it before "
     "writing any reply: its read_token is what relay_write and relay_add_email need. Read only.",
     "inputSchema": _schema({"item_id": _S}, ["item_id"]), "annotations": READ},
    {"name": "relay_person", "description": "Everything on one person or company (email address, name or company): their addresses Relay counts as one person, "
     "their emails in Relay (open first) and Alex's threads with them. Read only.",
     "inputSchema": _schema({"who": _S, "about": {**_S, "description": "Words it is about: a pack, a tag, a deal."}}, ["who"]), "annotations": READ},
    {"name": "relay_wants", "description": "Open buyer wants from the CRM's Demand page, longest waiting on us first: each with its code (W-7f3a), "
     "one-off or bulk, buyer, what they want, quantity, budget, stage, how long it has waited and the matches saved for it. Use it for "
     "'new buyer requests' in the morning list. Read only.",
     "inputSchema": _schema({"lane": {**_S, "description": "one_off, bulk or all (default all)."},
                             "limit": {"type": "integer", "description": "Wants to list, default 25, at most 60."}}), "annotations": READ},
    {"name": "relay_want", "description": "One buyer want by its code (W-7f3a): what they want, quantity, budget, stage, owner, next action and "
     "every saved match (item, where, why it fits, how much it covers, price, status). Use it when Alex names a code. Read only: the "
     "fresh check runs when the want is opened on the Demand page.",
     "inputSchema": _schema({"ref": {**_S, "description": "The want's code, like W-7f3a."}}, ["ref"]), "annotations": READ},
    *[t for t in DESK_TOOLS if t["name"] in SHARED],
    {"name": "relay_voice", "description": "Before writing or rewriting any email for Alex: how he writes, for this email. His voice guide, how he "
     "handles this kind of email, his real replies to similar emails, his last emails to this person, how he edits Claude's drafts (draft vs "
     "what he sent), his great-emails portfolio and his lessons, plus the email rules. Follow them; his own emails come first. Read only.",
     "inputSchema": _schema({"item_id": _ITEM}, ["item_id"]), "annotations": READ},
    {"name": "relay_files", "description": "The files an email's drafts can carry: on this thread, Alex's other threads with them, the threads of the people "
     "the other drafts go to (supplier test reports), and signed documents (DocuSign completed). Each with who sent it (side), when, size. Read only.",
     "inputSchema": _schema({"item_id": _ITEM}, ["item_id"]), "annotations": READ},
    *ACT_TOOLS,
]


class ChatServer(Server):
    """The desk's JSON-RPC handling, with the chat's tools and endpoint: no email at hand and no desk run."""

    tools = TOOLS

    def __init__(self, post, crm_url: str = CRM_URL):
        super().__init__("", "", False, post, crm_url)

    def call_tool(self, name: str, args: Any) -> dict:
        if name not in {t["name"] for t in self.tools}:
            return {"content": [{"type": "text", "text": f"Unknown tool {name}."}], "isError": True}
        try:
            kind = "act" if name in ACT_ROUTE else "tools"
            status, answer = self.post(f"{self.crm_url}/api/relay/internal/chat/{kind}/{name}", {"args": args if isinstance(args, dict) else {}})
        except (OSError, ValueError) as error:
            return {"content": [{"type": "text", "text": f"Couldn't reach Relay: {str(error)[:200]}"}], "isError": True}
        if status == 200 and isinstance(answer.get("text"), str):
            return {"content": [{"type": "text", "text": answer["text"]}], "isError": False}
        return {"content": [{"type": "text", "text": str(answer.get("error") or f"Relay answered {status}.")}], "isError": True}


def main() -> int:
    secret = read_secret()
    ChatServer(lambda url, body: http_post(url, body, secret)).serve()
    return 0


if __name__ == "__main__":
    sys.exit(main())
