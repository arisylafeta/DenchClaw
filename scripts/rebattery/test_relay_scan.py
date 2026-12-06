"""Tests for relay_scan.py: pure classification logic, and the write path against a scratch schema.

Run: /usr/bin/python3 -m pytest scripts/rebattery/test_relay_scan.py -q
The DB test needs the local Postgres scratch database (RELAY_TEST_DB) and denchclaw for schema copies; it is
skipped when either is unreachable.
"""
import datetime as dt
import importlib.util
import json
import os
import subprocess
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location("relay_scan", Path(__file__).with_name("relay_scan.py"))
rs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rs)

UTC = dt.timezone.utc
NOW = dt.datetime(2026, 10, 27, 12, 0, tzinfo=UTC)  # a Tuesday
ALEX = "alex@rebattery.io"


def msg(direction, at, text="", frm=None, to=None, subject="Kia packs", mid=None, labels=None, **extra):
    at = at if isinstance(at, dt.datetime) else NOW - dt.timedelta(days=at)
    return {
        "id": mid or f"m{at.timestamp()}", "gmail_message_id": mid or f"g{int(at.timestamp())}", "direction": direction,
        "state": "received" if direction == "inbound" else "accepted", "purpose": None, "campaign_id": None,
        "from_email": frm or ("tom@dealer.no" if direction == "inbound" else ALEX),
        "to_emails": to or ([ALEX] if direction == "inbound" else ["tom@dealer.no"]), "cc_emails": [],
        "subject": subject, "text": text, "labels": labels or [], "at": at, **extra,
    }


def ctx(**kw):
    base = {"triage": {}, "contact_type": None, "deal_linked": False, "last_to": {}, "last_from": {}, "known": True, "existing_open": False}
    base.update(kw)
    return base


# ---------- automated sender filter ----------

@pytest.mark.parametrize("email,subject", [
    ("noreply@stripe.com", "Receipt"), ("no-reply@company.de", "Hi"), ("notifications@github.com", "PR"),
    ("MAILER-DAEMON@mx.example.com", "fail"), ("calendar-notification@google.com", "x"),
    ("anna@dealer.no", "Invitation: Call @ Tue"), ("anna@dealer.no", "Accepted: Call"),
    ("anna@dealer.no", "Automatic reply: Kia packs"), ("bob@linkedin.com", "Hello"),
    ("ana@naturgy.com", "Respuesta automática: Supply Update"), ("jan@x.nl", "Automatisch antwoord: Kia"),
    ("eva@x.pl", "Automatyczna odpowiedź: packs"), ("luc@x.fr", "Réponse automatique : packs"),
])
def test_automated_senders_filtered(email, subject):
    assert rs.is_automated(email, subject)


@pytest.mark.parametrize("email,subject", [("tom@dealer.no", "Re: Kia packs"), ("info@japoto.nl", "Kona"), ("Tom <tom@x.de>", "Accepted offer for packs")])
def test_real_senders_kept(email, subject):
    assert not rs.is_automated(email, subject)


def test_real_messages_drops_internal_campaign_drafts_and_spam():
    msgs = [
        msg("inbound", 5, "hi", frm="ari@rebattery.io"),
        msg("outbound", 4, "internal", to=["ari@rebattery.io"]),
        {**msg("outbound", 3, "campaign"), "campaign_id": "c1"},
        {**msg("outbound", 2, "draft"), "state": "draft"},
        msg("inbound", 1, "spam", labels=["SPAM"]),
        msg("inbound", 1.5, "real one"),
    ]
    kept = rs.real_messages(msgs)
    assert [m["text"] for m in kept] == ["real one"]



def test_spam_kept_when_it_replies_to_us():
    postmark = msg("inbound", 1, "Yes, still for sale", labels=["SPAM"], in_reply_to="<872149c5-9e74@mtasv.net>")
    in_thread = [msg("outbound", 3, "How many packs?"), msg("inbound", 1, "Twelve", labels=["SPAM"])]
    stranger = msg("inbound", 1, "Cheap SEO", labels=["SPAM"], in_reply_to="<abc@mail.gmail.com>")
    assert [m["text"] for m in rs.real_messages([postmark])] == ["Yes, still for sale"]
    assert [m["text"] for m in rs.real_messages(in_thread)] == ["How many packs?", "Twelve"]
    assert rs.real_messages([stranger]) == []
    assert rs.real_messages([{**postmark, "labels": ["SPAM", "TRASH"]}]) == []

# ---------- quote stripping ----------

def test_strip_quotes():
    text = "Thanks, 30 packs works.\n\nOn Mon, 3 Aug 2026 at 10:00, Alex <alex@rebattery.io> wrote:\n> Offer attached"
    assert rs.strip_quotes(text) == "Thanks, 30 packs works."
    assert rs.strip_quotes("Ja, passt.\n\nVon: Alex Polglase\nGesendet: Montag") == "Ja, passt."
    assert rs.strip_quotes("Price is EUR 60/kWh.\n> earlier") == "Price is EUR 60/kWh."


def test_clean_text_prefers_html_without_quote():
    html = '<div>Yes please send specs.</div><div class="gmail_quote">On Mon wrote: old stuff</div>'
    assert rs.clean_text(html, "fallback") == "Yes please send specs."
    assert rs.clean_text(None, "Plain reply\n\nOn Tue, Alex wrote:\n> x") == "Plain reply"


# ---------- tab classification ----------

def test_action_from_triage():
    msgs = [msg("outbound", 3, "Can you send photos?"), msg("inbound", 1, "Here they are", mid="g1")]
    r = rs.classify_thread(msgs, ctx(triage={"automated_state": "1 Action"}), NOW)
    assert r["tab"] == "action" and "triage" in r["reason"]



def test_action_from_fresh_triage_proposal():
    msgs = [msg("inbound", 1, "We have 1,000 Polarium modules for sale.", frm="ryan@broker.example", mid="g7")]
    fresh = ctx(known=False, triage={"automated_state": None, "proposed_state": "1 Action", "last_classified_message_id": "g7"})
    stale = ctx(known=False, triage={"automated_state": None, "proposed_state": "1 Action", "last_classified_message_id": "g6"})
    assert rs.classify_thread(msgs, fresh, NOW)["tab"] == "action"
    assert rs.classify_thread(msgs, stale, NOW)["tab"] == "other"


def test_reply_to_our_postmark_send_is_action():
    reply = msg("inbound", 1, "Yes, still for sale.", frm="dave@outlook.example",
                in_reply_to="<872149c5-9e74@mtasv.net>")
    assert rs.classify_thread([reply], ctx(known=False), NOW)["tab"] == "action"

def test_action_from_question_without_triage():
    msgs = [msg("outbound", 3, "Hello"), msg("inbound", 1, "What price can you offer for 20 packs?")]
    assert rs.classify_thread(msgs, ctx(), NOW)["tab"] == "action"


def test_action_skipped_when_owner_wrote_to_person_elsewhere():
    msgs = [msg("inbound", 2, "What price?")]
    r = rs.classify_thread(msgs, ctx(last_to={"tom@dealer.no": NOW - dt.timedelta(days=1)}), NOW)
    assert r["tab"] is None and r["done_reason"] == "replied"


def test_thanks_is_other():
    msgs = [msg("outbound", 3, "Sent the invoice."), msg("inbound", 1, "Thanks Alex!")]
    assert rs.classify_thread(msgs, ctx(), NOW)["tab"] == "other"


def test_fresh_triage_read_is_other():
    msgs = [msg("inbound", 1, "Can you call me?", mid="g9")]
    r = rs.classify_thread(msgs, ctx(triage={"automated_state": "5 Read", "last_classified_message_id": "g9"}), NOW)
    assert r["tab"] == "other"


def test_unsolicited_pitch_is_other():
    msgs = [msg("inbound", 1, "We offer SEO services to grow your traffic.", frm="sam@seo.example")]
    assert rs.classify_thread(msgs, ctx(known=False), NOW)["tab"] == "other"


def test_follow_after_threshold_and_not_before():
    base = [msg("inbound", 10, "Interested"), msg("outbound", dt.datetime(2026, 10, 21, 9, tzinfo=UTC), "Would you take EUR 50/kWh?")]
    # Wed 21 Oct -> Tue 27 Oct = 4 working days
    assert rs.classify_thread(base, ctx(contact_type="supplier", deal_linked=True), NOW)["tab"] == "follow"
    assert rs.classify_thread(base, ctx(contact_type="supplier"), NOW)["tab"] is None  # no deal: needs 7
    recent = [msg("inbound", 10, "Interested"), msg("outbound", dt.datetime(2026, 10, 26, 9, tzinfo=UTC), "Could you confirm?")]
    assert rs.classify_thread(recent, ctx(contact_type="buyer", deal_linked=True), NOW)["tab"] is None  # 1 working day < 4


def test_follow_needs_an_ask_and_a_conversation():
    no_ask = [msg("inbound", 10, "Hi"), msg("outbound", 8, "Sent the documents.")]
    assert rs.classify_thread(no_ask, ctx(), NOW)["tab"] is None
    one_way = [msg("outbound", 8, "Would you like to buy packs?")]
    assert rs.classify_thread(one_way, ctx(), NOW)["tab"] is None


def test_follow_thresholds():
    assert rs.follow_threshold("buyer", True) == 4
    assert rs.follow_threshold("partner", True) == 4
    assert rs.follow_threshold("buyer", False) == 7
    assert rs.follow_threshold(None, False) == 7
    assert rs.follow_threshold("admin", False) == 7


def test_two_nudges_stop_chasing():
    msgs = [msg("inbound", 20, "Interested"), msg("outbound", 18, "Price?"), msg("outbound", 12, "Any news?"), msg("outbound", 6, "Still keen?")]
    r = rs.classify_thread(msgs, ctx(), NOW)
    assert r["tab"] == "other" and "nudges" in r["reason"]
    one_nudge = msgs[:3]
    assert rs.classify_thread(one_nudge, ctx(), NOW)["tab"] == "follow"


def test_follow_max_age():
    msgs = [msg("inbound", 40, "Interested"), msg("outbound", 31, "Price?")]
    assert rs.classify_thread(msgs, ctx(), NOW)["done_reason"] == "expired"


def test_working_days():
    fri = dt.datetime(2026, 10, 23, 17, tzinfo=UTC)
    assert rs.working_days_between(fri, dt.datetime(2026, 10, 26, 9, tzinfo=UTC)) == 1
    assert rs.working_days_between(fri, NOW) == 2


# ---------- promises, deadlines, priority ----------

def test_promise_detection():
    sent = dt.datetime(2026, 10, 19, 10, tzinfo=UTC)  # Monday
    p = rs.promise_due("Thanks Tom. I'll send the quote by Friday. Best", sent)
    assert p and p[1] == dt.date(2026, 10, 23)
    assert rs.promise_due("I'll get back to you tomorrow.", sent)[1] == dt.date(2026, 10, 20)
    assert rs.promise_due("I'll check with buyers.", sent) is None  # no explicit date
    assert rs.promise_due("Here is the spec sheet.", sent) is None


def test_deadline_detection():
    sent = NOW - dt.timedelta(hours=2)
    assert rs.deadline_due("Please confirm by end of day", sent) == sent.date()
    assert rs.deadline_due("Need an answer tomorrow", sent) == sent.date() + dt.timedelta(days=1)
    assert rs.deadline_due("The board decision is on Thursday", sent) is not None
    assert rs.deadline_due("Let me know what you think", sent) is None


def test_priority_rules():
    action = {"tab": "action", "waiting_since": NOW - dt.timedelta(hours=5)}
    overdue_msgs = [msg("outbound", 9, "I'll send the quote by Friday."), msg("inbound", 1, "Any update?")]
    assert rs.compute_priority(action, overdue_msgs, ctx(), NOW)[0] == "overdue"
    urgent_msgs = [msg("inbound", 0.1, "We need your answer today please")]
    assert rs.compute_priority(action, urgent_msgs, ctx(), NOW)[0] == "urgent"
    stale = [msg("inbound", 5, "We need your answer today please")]
    assert rs.compute_priority(action, stale, ctx(), NOW)[0] == "medium"  # a passed deadline is not urgent
    plain = [msg("inbound", 0.1, "What price?")]
    assert rs.compute_priority(action, plain, ctx(contact_type="buyer"), NOW)[0] == "high"
    assert rs.compute_priority(action, plain, ctx(deal_linked=True), NOW)[0] == "high"
    assert rs.compute_priority(action, plain, ctx(contact_type="supplier"), NOW)[0] == "medium"
    late = {"tab": "action", "waiting_since": NOW - dt.timedelta(hours=50)}
    assert rs.compute_priority(late, plain, ctx(contact_type="supplier"), NOW)[0] == "high"
    assert rs.compute_priority(action, plain, ctx(contact_type="admin"), NOW)[0] == "low"
    assert rs.compute_priority({"tab": "other"}, plain, ctx(contact_type="buyer"), NOW)[0] == "low"


def test_deal_label():
    assert rs.deal_label("Kokam cells", "13,104 units") == "Kokam cells · 13,104 units"
    label = rs.deal_label("41 complete FPT eBS69 69.3 kWh NMC packs in Turin, Italy; separate stock", "200 packs")
    assert label.startswith("41 complete FPT eBS69") and "·" in label and len(label) < 70


# ---------- LLM batching (mocked) ----------

def test_summarise_parses_and_survives_failures():
    calls = []

    def model(prompt):
        calls.append(prompt)
        if len(calls) == 2:
            raise RuntimeError("boom")
        return 'Sure:\n[{"key": "t1", "headline": "Wants price for 20 Kia packs", "context": "Tom asks — price.", ' \
               '"earlier": [{"who": "Alex", "when": "21 Oct", "summary": "Asked for photos"}], "contact_type": "buyer", "priority": "high"}]'

    found, n, errors = rs.summarise([[{"key": "t1"}], [{"key": "t2"}]], model=model)
    assert n == 2 and len(errors) == 1
    assert found["t1"]["contact_type"] == "buyer" and "—" not in found["t1"]["context"]
    assert "t2" not in found
    assert '"key": "t1"' in calls[0]


def test_fallback_summary():
    msgs = [msg("outbound", 3, "Can you send photos?"), msg("inbound", 1, "Here they are " + "x" * 400)]
    s = rs.fallback_summary("Re: Kia packs", msgs)
    assert s["headline"] == "Kia packs" and len(s["context"]) == 300 and s["earlier"][0]["who"] == "Alex"


# ---------- plan_writes (user state) ----------

def row(gid="t1", tab="action", newest="m2", summarised=True, **kw):
    r = {"gmail_thread_id": gid, "tab": tab, "priority": "medium", "newest_message_id": newest, "new_message": True, "seen_known": True,
         "last_seen_message_id": newest, "summary_message_id": newest if summarised else None, "summarised": summarised, "headline": "H", "context": "C", "earlier": [],
         "last_message": {"text": "x"}, "contact_type": "buyer", "mail_thread_id": "gmail_thread_" + gid}
    r.update(kw)
    return r


def item(status="open", last_seen="m1", updated=NOW - dt.timedelta(days=1), **kw):
    i = {"id": "i1", "gmail_thread_id": "t1", "status": status, "last_seen_message_id": last_seen, "updated_at": updated,
         "snooze_until": None, "done_reason": None, "tab": "action", "priority": "medium", "note": "mine",
         "headline": "old", "context": "old", "earlier": [], "contact_type": "buyer"}
    i.update(kw)
    return i


def test_plan_insert_new():
    ops = rs.plan_writes([row()], {}, NOW, {"t1"})
    assert ops[0]["op"] == "insert" and ops[0]["values"]["status"] == "open" and "note" not in ops[0]["values"]


def test_plan_done_item_reopens_only_on_new_message():
    same = rs.plan_writes([row(newest="m1", new_message=False, seen_known=True)], {"t1": item(status="done", last_seen="m1")}, NOW, {"t1"})
    assert same == []
    newer = rs.plan_writes([row(newest="m2", new_message=True, seen_known=True)], {"t1": item(status="done", user_tab="action")}, NOW, {"t1"})
    assert newer[0]["kind"] == "reopen" and newer[0]["values"]["status"] == "open" and newer[0]["values"]["user_tab"] is None
    review_seen = rs.plan_writes([row(newest="m2", new_message=False, seen_known=True)], {"t1": item(status="review")}, NOW, {"t1"})
    assert review_seen == []


def test_plan_review_item_closes_when_alex_answered_elsewhere():
    # Relay drafted a reply; Alex answered from Gmail instead. The item is done and its drafts are set aside.
    # Alex's own send is newer than what the item saw, but not a new message from them.
    ops = rs.plan_writes([row(tab=None, done_reason="replied", newest="m3", new_message=False, newer=True)], {"t1": item(status="review")}, NOW, {"t1"})
    assert ops[0]["kind"] == "done_review" and ops[0]["values"]["status"] == "done" and ops[0]["values"]["done_reason"] == "replied"
    assert ops[0]["values"]["last_seen_message_id"] == "m3"
    # Alex answered them in one reply on another of their threads: this thread's draft is done too.
    other = rs.plan_writes([row(tab=None, done_reason="replied", reason="owner wrote to them since", newest="m1", new_message=False, newer=False)], {"t1": item(status="review")}, NOW, {"t1"})
    assert other[0]["kind"] == "done_review"
    # Nothing new since: the draft keeps waiting.
    assert rs.plan_writes([row(tab=None, done_reason="replied", newest="m1", new_message=False, newer=False)], {"t1": item(status="review")}, NOW, {"t1"}) == []


def test_plan_closed_item_with_unknown_last_seen_adopts_without_reopening():
    ops = rs.plan_writes([row(newest="m2", new_message=False, seen_known=False)], {"t1": item(status="review", last_seen=None)}, NOW, {"t1"})
    assert ops == [{"op": "update", "gmail_thread_id": "t1", "id": "i1", "kind": "adopt", "values": {"last_seen_message_id": "m2"}}]


def test_reply_synced_after_done_still_counts_as_new():
    # Tom replied at 11:55; Alex clicked Done at 12:00 without seeing it; the sync brought it in at 12:30.
    seen = msg("outbound", NOW - dt.timedelta(hours=3), mid="m1")
    reply = msg("inbound", NOW - dt.timedelta(minutes=5), "Any update?", mid="m2")
    assert rs.newer_than([seen, reply], reply, "m1") == (True, True)
    assert rs.newer_than([seen, reply], seen, "m1") == (False, True)
    assert rs.newer_than([seen, reply], reply, None) == (False, False)
    assert rs.newer_than([reply], reply, "gone") == (False, False)
    ops = rs.plan_writes([row(newest="m2", new_message=True, seen_known=True)],
                         {"t1": item(status="done", done_reason="user_done", updated=NOW + dt.timedelta(minutes=30))}, NOW, {"t1"})
    assert ops[0]["kind"] == "reopen"


def test_alex_own_send_does_not_reopen_but_a_due_chase_does():
    # A third chase sent from Relay closes the item as sent; it must not bounce back into Other.
    third = rs.plan_writes([row(tab="other", newest="m4", new_message=False, seen_known=True)],
                           {"t1": item(status="done", done_reason="sent", last_seen="m3")}, NOW, {"t1"})
    assert third == []
    due = rs.plan_writes([row(tab="follow", newest="m4", new_message=False, seen_known=True)],
                         {"t1": item(status="done", done_reason="sent", last_seen="m3")}, NOW, {"t1"})
    assert due[0]["kind"] == "reopen" and due[0]["values"]["tab"] == "follow"


def test_closed_as_replied_but_still_waiting_reopens_in_action():
    # An answer that no longer counts (a reply in another conversation) leaves the thread waiting on Alex: back to Action.
    ops = rs.plan_writes([row(tab="action", newest="m1", new_message=False, seen_known=True)],
                         {"t1": item(status="done", done_reason="replied", last_seen="m1")}, NOW, {"t1"})
    assert ops[0]["kind"] == "reopen" and ops[0]["values"]["tab"] == "action"
    assert rs.plan_writes([row(tab="action", newest="m1", new_message=False, seen_known=True)],
                          {"t1": item(status="done", done_reason="user_done", last_seen="m1")}, NOW, {"t1"}) == []


def test_dont_chase_stays_dismissed_until_they_write():
    # "Don't chase" closes a Follow up item with done_reason no_chase: a due chase never reopens it, their reply does.
    due = rs.plan_writes([row(tab="follow", newest="m4", new_message=False, seen_known=True)],
                         {"t1": item(status="done", done_reason="no_chase", last_seen="m3")}, NOW, {"t1"})
    assert due == []
    replied = rs.plan_writes([row(tab="action", newest="m5", new_message=True, seen_known=True)],
                             {"t1": item(status="done", done_reason="no_chase", last_seen="m3")}, NOW, {"t1"})
    assert replied[0]["kind"] == "reopen" and replied[0]["values"]["tab"] == "action"


def test_sender_rule_covers_subdomains():
    assert rs.sender_rule({"@acme.com": "other"}, "Bob <bob@uk.acme.com>") == "other"
    assert rs.sender_rule({"@acme.com": "other", "bob@uk.acme.com": "action"}, "bob@uk.acme.com") == "action"
    assert rs.sender_rule({"@acme.com": "other"}, "bob@notacme.com") is None


def test_older_internal_last_seen_does_not_reopen():
    # Old rows recorded any newest message; an internal note newer than the last real message is not "new".
    real = msg("inbound", NOW - dt.timedelta(hours=5), "Price?", mid="m1")
    internal = msg("inbound", NOW - dt.timedelta(hours=1), "fyi", frm="ari@rebattery.io", mid="m9")
    assert rs.newer_than([real, internal], real, "m9") == (False, True)


# ---------- the owner's choices: moved tabs and sender rules ----------

def test_moved_tab_holds_until_a_newer_message():
    first = msg("inbound", 2, "FYI our new price list", mid="m1")
    other = {"tab": "other", "reason": "unsolicited or FYI", "counterpart_email": "tom@dealer.no", "waiting_since": first["at"]}
    moved = {"status": "open", "user_tab": "action", "user_tab_seen_id": "m1", "last_seen_message_id": "m1"}
    held, clear = rs.apply_user_choices(other, first, moved, [first], {})
    assert held["tab"] == "action" and held["reason"] == "moved by you" and not clear
    expired = {"tab": None, "reason": "older than window", "done_reason": "expired", "counterpart_email": "tom@dealer.no"}
    assert rs.apply_user_choices(expired, first, moved, [first], {})[0]["tab"] == "action"
    replied = {"tab": None, "reason": "owner wrote to them since", "done_reason": "replied"}
    assert rs.apply_user_choices(replied, first, moved, [first], {}) == (replied, False)
    later = msg("inbound", 1, "Also, are you at the show?", mid="m2")
    again, clear = rs.apply_user_choices(other, later, moved, [first, later], {})
    assert again["tab"] == "other" and clear


def test_moved_tab_ignored_once_closed():
    first = msg("inbound", 2, "hi", mid="m1")
    other = {"tab": "other", "reason": "x", "counterpart_email": "tom@dealer.no"}
    assert rs.apply_user_choices(other, first, {"status": "done", "user_tab": "action"}, [first], {}) == (other, False)


def test_sender_rules_by_email_then_domain_inbound_only():
    rules = {"tom@dealer.no": "action", "@spam.example": "other"}
    inbound = msg("inbound", 1, "FYI", mid="m1")
    other = {"tab": "other", "reason": "unsolicited or FYI", "counterpart_email": "tom@dealer.no"}
    assert rs.apply_user_choices(other, inbound, None, [inbound], rules)[0] == {**other, "tab": "action", "reason": "sender rule: action"}
    pitch = msg("inbound", 1, "Can you quote?", frm="bob@spam.example", mid="m2")
    action = {"tab": "action", "reason": "inbound question or request", "counterpart_email": "bob@spam.example"}
    assert rs.apply_user_choices(action, pitch, None, [pitch], rules)[0]["tab"] == "other"
    chase = msg("outbound", 5, "Any news?", to=["bob@spam.example"], mid="m3")
    follow = {"tab": "follow", "reason": "no reply", "counterpart_email": "bob@spam.example"}
    assert rs.apply_user_choices(follow, chase, None, [chase], rules)[0]["tab"] == "follow"
    none = {"tab": None, "reason": "owner wrote to them since", "done_reason": "replied", "counterpart_email": "tom@dealer.no"}
    assert rs.apply_user_choices(none, inbound, None, [inbound], rules)[0]["tab"] is None


def test_plan_snoozed_only_content():
    ops = rs.plan_writes([row(tab="other")], {"t1": item(snooze_until=NOW + dt.timedelta(days=2))}, NOW, {"t1"})
    assert ops[0]["kind"] == "content" and "tab" not in ops[0]["values"] and "status" not in ops[0]["values"]


def test_plan_marks_replied_done():
    ops = rs.plan_writes([row(tab=None, done_reason="replied")], {"t1": item()}, NOW, {"t1"})
    assert ops[0]["kind"] == "done" and ops[0]["values"]["done_reason"] == "replied"


def test_plan_unsummarised_keeps_old_content():
    ops = rs.plan_writes([row(summarised=False, priority="high", summary_message_id=None)], {"t1": item(summary_message_id="m1")}, NOW, {"t1"})
    v = ops[0]["values"]
    assert "headline" not in v and v.get("priority") == "high"
    # last_seen moves on (so a later close knows what was seen); the summary is retried next run.
    assert v["last_seen_message_id"] == "m2" and "summary_message_id" not in v


def test_plan_clears_user_tab_on_new_message():
    ops = rs.plan_writes([row(tab="other", clear_user_tab=True)], {"t1": item(tab="action", user_tab="action")}, NOW, {"t1"})
    assert ops[0]["values"]["user_tab"] is None and ops[0]["values"]["tab"] == "other"


# ---------- DB write path against a scratch schema ----------

TEST_DB = os.environ.get("RELAY_TEST_DB", "stock_test_9e426f3f65c340ea8fbd892fd0fabf84")
SCHEMA = "relay_scan_t"
MIGRATIONS = [Path(__file__).resolve().parents[2] / f"apps/web/lib/crm-postgres/migrations/{name}" for name in ("089_relay.sql", "098_relay_sticky_fresh.sql", "099_relay_voice.sql", "100_relay_learning.sql", "136_relay_item_overdue.sql", "137_relay_people.sql")]
TABLES = ["crm_users", "mail_thread", "mail_message", "work_tasks", "crm_bulk_listings", "crm_bulk_thread_links", "crm_people", "crm_companies"]


def psql(db, sql):
    return subprocess.run(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", db], input=sql, text=True, capture_output=True)


@pytest.fixture
def scratch():
    if psql(TEST_DB, "select 1").returncode or psql("denchclaw", "select 1").returncode:
        pytest.skip("local Postgres not reachable")
    psql(TEST_DB, f"drop schema if exists {SCHEMA} cascade")
    dump = subprocess.run(["pg_dump", "-s", "-O", "-x", *sum([["-t", f"public.{t}"] for t in TABLES], []), "denchclaw"],
                          text=True, capture_output=True, check=True).stdout
    keep = []
    for line in dump.splitlines():
        if line.startswith(("SELECT pg_catalog.set_config('search_path'", "CREATE TRIGGER", "\\restrict", "\\unrestrict")):
            continue
        keep.append(line)
    ddl = "\n".join(keep).replace("public.", f"{SCHEMA}.")
    # Foreign keys to tables outside the copied set and triggers are not needed for the scan.
    import re
    ddl = re.sub(r"ALTER TABLE ONLY [^;]*?FOREIGN KEY[^;]*?REFERENCES " + SCHEMA + r"\.(?!(" + "|".join(TABLES) + r")\b)[^;]*;", "", ddl, flags=re.S)
    setup = f"create schema {SCHEMA};\nset search_path = {SCHEMA}, public;\n{ddl}\n"
    res = psql(TEST_DB, setup)
    assert res.returncode == 0, res.stderr[-2000:]
    for path in MIGRATIONS:
        migration = path.read_text().replace("grant select", "-- grant select")
        res = psql(TEST_DB, f"set search_path = {SCHEMA}, public;\n{migration}")
        assert res.returncode == 0, res.stderr[-2000:]
    yield
    psql(TEST_DB, f"drop schema if exists {SCHEMA} cascade")


def test_db_write_path(scratch, monkeypatch, tmp_path, capsys):
    owner = "7b98322f-e439-4000-97ce-cce1c36a0d2a"
    t = lambda days: (NOW_REAL - dt.timedelta(days=days)).isoformat()
    NOW_REAL = dt.datetime.now(UTC)
    # Two weekdays back at least 6 calendar days so the buyer chase is due regardless of today's weekday.
    fixtures = f"""
    set search_path = {SCHEMA}, public;
    insert into crm_users (id, email, password_hash) values ('{owner}', 'alex@rebattery.io', 'x');
    insert into mail_thread (id, gmail_thread_id, mailbox_owner_id, subject, last_message_at) values
      ('gmail_thread_a', 'a', '{owner}', 'Kia packs', '{t(1)}'),
      ('gmail_thread_f', 'f', '{owner}', 'Kokam cells', '{t(6)}'),
      ('gmail_thread_n', 'n', '{owner}', 'Newsletter', '{t(1)}');
    insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, sent_at, gmail_message_id) values
      ('ma1', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_a', 'Kia packs', 'Can you send photos?', 'alex@rebattery.io', '{{tom@dealer.no}}', 'accepted', '{t(3)}', 'ga1'),
      ('ma2', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_a', 'Re: Kia packs', E'What price can you do for 20 packs?\\n\\nOn Mon, Alex wrote:\\n> Can you send photos?', 'tom@dealer.no', '{{alex@rebattery.io}}', 'received', '{t(1)}', 'ga2'),
      ('mf1', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_f', 'Kokam cells', 'We want Kokam cells', 'buyer@cells.example', '{{alex@rebattery.io}}', 'received', '{t(9)}', 'gf1'),
      ('mf2', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_f', 'Re: Kokam cells', 'Would you take EUR 35 per cell?', 'alex@rebattery.io', '{{buyer@cells.example}}', 'accepted', '{t(6)}', 'gf2'),
      ('mn1', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_n', 'Newsletter', 'News', 'noreply@news.example', '{{alex@rebattery.io}}', 'received', '{t(1)}', 'gn1');
    insert into crm_bulk_listings (id, kind, party, summary, quantity, status, email) values ('bl1', 'demand', 'Cells buyer', 'Kokam cells', '13,104 units', 'open', 'buyer@cells.example'),
      ('bl2', 'supply', 'us', 'Kokam cells from Firstground', '85,000 cells', 'open', 'helmuth@firstground.example');
    insert into crm_bulk_thread_links (channel, thread_id, bulk_listing_id, confidence, state, labelled_by, confirmed_by)
      values ('mail', 'gmail_thread_f', 'bl2', 'high', 'confirmed', 'test', 'test'),
      -- Alex linked Tom's quote to the cells buyer's request with "Link to deal": it stays, though Tom doesn't own that deal.
             ('mail', 'gmail_thread_a', 'bl1', 'high', 'confirmed', 'relay', 'alex@rebattery.io');
    """
    res = psql(TEST_DB, fixtures)
    assert res.returncode == 0, res.stderr[-2000:]
    triage = tmp_path / "triage"
    triage.mkdir()
    (triage / "state.json").write_text(json.dumps({"threads": {"a": {"automated_state": "1 Action", "automated_stream": "Deal"}}}))
    (triage / "briefs.json").write_text(json.dumps({"a": {"contact_type": "supplier", "who": "Tom"}}))
    monkeypatch.setattr(rs, "run_model", lambda prompt: json.dumps([
        {"key": "a", "headline": "Wants a price for 20 packs", "context": "Tom asks for a price.", "earlier": [], "contact_type": "supplier", "priority": "medium", "situation": "supplier_price"},
        {"key": "f", "headline": "Waiting on Kokam answer", "context": "Alex offered EUR 35.", "earlier": [], "contact_type": "buyer", "priority": "high"},
    ]))
    dsn = f"host=/var/run/postgresql dbname={TEST_DB}"
    args = ["--apply", "--dsn", dsn, "--schema", SCHEMA, "--triage-dir", str(triage)]
    assert rs.main(args) == 0
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out["new"] == 2 and out["llm_calls"] == 1 and out["errors"] == []

    rows = subprocess.run(["psql", "-X", "-At", "-d", TEST_DB, "-c",
                           f"select gmail_thread_id, tab, priority, status, headline, deal_label, last_message->>'text', last_seen_message_id from {SCHEMA}.relay_item order by 1"],
                          text=True, capture_output=True, check=True).stdout.strip().splitlines()
    assert rows[0].split("|")[:6] == ["a", "action", "high", "open", "Wants a price for 20 packs", "Kokam cells · 13,104 units"]
    assert rows[0].split("|")[6] == "What price can you do for 20 packs?"
    assert subprocess.run(["psql", "-X", "-At", "-d", TEST_DB, "-c", f"select situation from {SCHEMA}.relay_item where gmail_thread_id = 'a'"],
                          text=True, capture_output=True, check=True).stdout.strip() == "supplier_price"
    assert rows[1].split("|")[:6] == ["f", "follow", "high", "open", "Waiting on Kokam answer", "Kokam cells · 13,104 units"]

    # Alex answers Tom inside a different, older conversation (Tom wrote there first): Tom's price question stays open.
    psql(TEST_DB, f"""set search_path = {SCHEMA}, public;
      insert into mail_thread (id, gmail_thread_id, mailbox_owner_id, subject, last_message_at) values ('gmail_thread_o', 'o', '{owner}', 'Collection', now());
      insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, sent_at, gmail_message_id) values
        ('mo1', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_o', 'Collection', 'When can you collect?', 'tom@dealer.no', '{{alex@rebattery.io}}', 'received', '{t(5)}', 'go1'),
        ('mo2', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_o', 'Re: Collection', 'Thursday works.', 'alex@rebattery.io', '{{tom@dealer.no}}', 'accepted', now(), 'go2');""")
    assert rs.main(args) == 0
    capsys.readouterr()
    assert subprocess.run(["psql", "-X", "-At", "-d", TEST_DB, "-c", f"select status, tab from {SCHEMA}.relay_item where gmail_thread_id = 'a'"],
                          text=True, capture_output=True, check=True).stdout.strip() == "open|action"

    # User sets a note; Alex replies to Tom. Next run marks it done and keeps the note.
    psql(TEST_DB, f"""set search_path = {SCHEMA}, public;
      update relay_item set note = 'call him' where gmail_thread_id = 'a';
      insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, sent_at, gmail_message_id)
      values ('ma3', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_a', 'Re: Kia packs', 'EUR 1,500 each.', 'alex@rebattery.io', '{{tom@dealer.no}}', 'accepted', now(), 'ga3');""")
    assert rs.main(args) == 0
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out["done"] == 1 and out["llm_calls"] == 0
    a = subprocess.run(["psql", "-X", "-At", "-d", TEST_DB, "-c",
                        f"select status, done_reason, note from {SCHEMA}.relay_item where gmail_thread_id = 'a'"],
                       text=True, capture_output=True, check=True).stdout.strip()
    assert a == "done|replied|call him"

    # Alex marks the Kokam chase done; a reply sent before that click reaches the CRM only afterwards. It reopens.
    q = lambda sql: subprocess.run(["psql", "-X", "-At", "-d", TEST_DB, "-c", sql], env={**os.environ, "PGOPTIONS": f"-c search_path={SCHEMA},public"},
                                   text=True, capture_output=True, check=True).stdout.strip()
    q("update relay_item set status = 'done', done_reason = 'user_done', updated_at = now() + interval '1 hour' where gmail_thread_id = 'f'")
    psql(TEST_DB, f"""set search_path = {SCHEMA}, public;
      insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, sent_at, gmail_message_id)
      values ('mf3', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_f', 'Re: Kokam cells', 'Can you do 33 per cell instead?', 'buyer@cells.example', '{{alex@rebattery.io}}', 'received', now() - interval '5 minutes', 'gf3');""")
    assert rs.main(args) == 0
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out["reopened"] == 1
    assert q("select status, tab, last_seen_message_id, summary_message_id from relay_item where gmail_thread_id = 'f'") == "open|action|mf3|mf3"

    # Alex moves a newsletter-like FYI to Action: the next scan keeps it there.
    psql(TEST_DB, f"""set search_path = {SCHEMA}, public;
      insert into mail_thread (id, gmail_thread_id, mailbox_owner_id, subject, last_message_at) values ('gmail_thread_p', 'p', '{owner}', 'Price list', now());
      insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, sent_at, gmail_message_id)
      values ('mp1', 'inbound', 'gmail', null, '{owner}', 'gmail_thread_p', 'Price list', 'Our autumn price list for modules.', 'sales@newco.example', '{{alex@rebattery.io}}', 'received', now() - interval '1 hour', 'gp1');""")
    assert rs.main(args) == 0
    capsys.readouterr()
    assert q("select tab from relay_item where gmail_thread_id = 'p'") == "other"
    q("update relay_item set tab = 'action', user_tab = 'action', user_tab_seen_id = last_seen_message_id where gmail_thread_id = 'p'")
    assert rs.main(args) == 0
    capsys.readouterr()
    assert q("select tab, user_tab from relay_item where gmail_thread_id = 'p'") == "action|action"

    # A move made while a scan was running survives that scan's write; clearing the move sets the tab outright.
    conn = rs.psycopg2.connect(dsn, options=f"-c search_path={SCHEMA},public")
    pid = q("select id from relay_item where gmail_thread_id = 'p'")
    rs.apply_ops(conn, owner, [{"op": "update", "id": pid, "kind": "update", "gmail_thread_id": "p", "values": {"tab": "other"}}])
    assert q("select tab from relay_item where gmail_thread_id = 'p'") == "action"
    rs.apply_ops(conn, owner, [{"op": "update", "id": pid, "kind": "update", "gmail_thread_id": "p", "values": {"tab": "other", **rs.CLEAR_USER_TAB}}])
    assert q("select tab, coalesce(user_tab, '-') from relay_item where gmail_thread_id = 'p'") == "other|-"

    # Relay drafted a reply (with a chase scheduled) and Alex answered from Gmail instead: done, drafts set aside, the
    # chase cancelled. The same op for Relay's own send changes nothing (the CRM settles it and keeps the chase).
    q(f"""insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, personalization)
          values ('mpd1', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_p', 'Re: Price list', 'Thanks', 'alex@rebattery.io', '{{sales@newco.example}}', 'draft', '{{"scheduled_send": {{"at": "2030-01-01T08:00:00Z"}}}}');
        update relay_item set status = 'review' where id = '{pid}';
        insert into relay_draft (item_id, role, mail_message_id, state) values ('{pid}', 'primary', 'mpd1', 'draft')""")
    done = {"op": "update", "id": pid, "kind": "done_review", "gmail_thread_id": "p", "values": {"status": "done", "done_reason": "replied", "last_seen_message_id": "mpd1"}}
    rs.apply_ops(conn, owner, [done])
    assert q(f"select status from relay_item where id = '{pid}'") == "review"
    rs.apply_ops(conn, owner, [{**done, "values": {**done["values"], "last_seen_message_id": "mp9"}}])
    assert q(f"select status, done_reason from relay_item where id = '{pid}'") == "done|replied"
    assert q(f"select state from relay_draft where item_id = '{pid}'") == "skipped"
    assert q("select personalization ? 'scheduled_send' from mail_message where id = 'mpd1'") == "f"

    # Alex sent Relay's reply from Gmail, then they wrote again: the reopen settles it as sent (not set aside), so the
    # next reply starts fresh instead of showing the one that went out.
    q(f"""insert into mail_message (id, direction, transport, purpose, mailbox_owner_id, thread_id, subject, body_text, from_email, to_emails, state, accepted_at)
          values ('mpd2', 'outbound', 'gmail', 'personal', '{owner}', 'gmail_thread_p', 'Re: Price list', 'Here you go', 'alex@rebattery.io', '{{sales@newco.example}}', 'accepted', now() - interval '1 hour');
        insert into relay_draft (item_id, role, mail_message_id, state) values ('{pid}', 'primary', 'mpd2', 'draft')""")
    rs.apply_ops(conn, owner, [{"op": "update", "id": pid, "kind": "reopen", "gmail_thread_id": "p", "values": {"status": "open", "tab": "action"}}])
    assert q(f"select state, sent_at is not null from relay_draft where mail_message_id = 'mpd2'") == "sent|t"
    conn.close()
    assert q("select errors::text from relay_scan_run") == "[]"


def _listing(id, kind, status, summary, email):
    return {"id": id, "kind": kind, "status": status, "summary": summary, "quantity": None,
            "updated_at": dt.datetime(2026, 10, 1, tzinfo=UTC), "email": email}


def test_choose_deal_links_the_buyers_own_demand_not_the_supply():
    stn = "jason@stnpower.com"
    owned = {stn: [_listing("d1", "demand", "open", "Toyota Proace 50 kWh trial pack", stn),
                   _listing("d2", "demand", "open", "52 kWh LFP Stellantis van packs", stn)]}
    owned["@stnpower.com"] = owned[stn]
    # The thread is tagged with Iveco's supply listing, which STN does not own.
    got = rs.choose_deal(stn, "buyer", {"iveco-supply"}, "Re: Stellantis 52 kWh LFP packs for the vans", owned)
    assert got["bulk_listing_id"] == "d2"


def test_choose_deal_prefers_the_tagged_own_listing_and_supply_for_suppliers():
    sup = "sven@b30.eu"
    owned = {sup: [_listing("s1", "supply", "open", "ZOE modules", sup), _listing("x", "demand", "open", "cells", sup)]}
    assert rs.choose_deal(sup, "supplier", {"s1"}, "hello", owned)["bulk_listing_id"] == "s1"


def test_choose_deal_none_when_nothing_owned_or_only_unrelated_closed():
    assert rs.choose_deal("a@b.com", "buyer", {"someone-else"}, "packs", {}) is None
    owned = {"a@b.com": [_listing("c", "demand", "closed", "Lucid Air packs", "a@b.com")]}
    assert rs.choose_deal("a@b.com", "buyer", set(), "Kona packs", owned) is None


def test_choose_deal_never_links_a_supplier_to_someone_elses_demand():
    rob = "rob@donkersvagparts.nl"
    # The thread is tagged with R3's demand (Rob's colleague is a candidate on it), but Rob owns no listing.
    assert rs.choose_deal(rob, "supplier", {"r3-demand"}, "What do you offer for 58 kW packs?", {}) is None


@pytest.mark.parametrize("text,lot", [
    ("8.44 MWh Polarium Lithium Battery Lot | 1,000 Modules | Georgia", "8.44 MWh"),
    ("a 1,000-unit lot of commercial lithium telecom batteries", "1,000-unit"),
    ("Re: 677,000 Panasonic 21700 cells", "677,000 cells"),
    ("Wir haben 1.200 kWh an Modulen", "1.200 kWh"),
    ("We have 120 packs from a fleet", "120 packs"),
    ("One 13.8kWh Outlander pack, 2 modules", None),
    ("Roughly 2-2.2 KWH", None),
    ("We have 30 packs", None),
    ("320 US2000 modules, 10 pallets", "320 modules"),
    ("Recliner with 18650 batteries", None),
    ("Re: Your Jaguar Land Rover LR166066 packs", None),
    ("R: [EXTERNAL]Fiat e500 packs", None),
    ("In 2026 Tesla packs got cheaper", None),
    ("Contact Rex 07938309456 320 US2000 modules", "320 modules"),
    ("Indicative budget: around €1,200–3,500 per battery pack", None),
    ("load and unload the 370 kg battery pack", None),
])
def test_large_lot(text, lot):
    assert (rs.large_lot(text) is not None) == (lot is not None)


def test_large_lot_is_urgent():
    msgs = [msg("inbound", 1, "a 1,000-unit lot of telecom batteries for sale", subject="Polarium lot")]
    pr, why = rs.compute_priority({"tab": "action"}, msgs, ctx(contact_type="supplier"), NOW)
    assert pr == "urgent" and "1,000" in why
    assert rs.compute_priority({"tab": "action"}, msgs, ctx(contact_type="admin"), NOW)[0] != "urgent"


def test_new_lead_is_urgent():
    msgs = [msg("inbound", 1, "Do you buy used Tesla packs? We have some.", frm="new@seller.example")]
    pr, why = rs.compute_priority({"tab": "action"}, msgs, ctx(contact_type="supplier", first_contact=True), NOW)
    assert pr == "urgent" and why == "new lead: supplier"
    assert rs.compute_priority({"tab": "action"}, msgs, ctx(contact_type="supplier", first_contact=False), NOW)[0] != "urgent"
    assert rs.compute_priority({"tab": "action"}, msgs, ctx(contact_type="logistics", first_contact=True), NOW)[0] != "urgent"
    replied = [msg("outbound", 2, "Which packs?"), msgs[0]]
    assert rs.compute_priority({"tab": "action"}, replied, ctx(contact_type="supplier", first_contact=True), NOW)[0] != "urgent"


# ---------- 14 Nov lane fixes ----------

def _jules_answer(mid="g20", **extra):
    return msg("inbound", 1, "Gateshead area, tyne and wear.", frm="lee@gmail.example", to=["supply@rebattery.io"],
               subject="Re: Your Nissan Leaf 24kWh packs", mid=mid, in_reply_to="<0a1b2c@mtasv.net>", **extra)


def test_answer_to_jules_is_other_even_when_triage_says_action():
    r = rs.classify_thread([_jules_answer()], ctx(known=False, triage={"automated_state": "1 Action"}), NOW)
    assert r["tab"] == "other" and r["reason"] == "answer to Jules"


def test_answer_to_jules_the_job_could_not_take_in_needs_alex():
    m = _jules_answer()
    r = rs.classify_thread([m], ctx(known=False, jules_needs_person={m["id"]}), NOW)
    assert r["tab"] == "action"


def test_answer_to_the_crms_own_postmark_send_is_not_jules():
    r = rs.classify_thread([_jules_answer()], ctx(known=False, our_refs={"<0a1b2c@mtasv.net>"}), NOW)
    assert r["tab"] == "action" and r["reason"] == "reply to our email"


def test_jules_needs_person_reads_the_job_notes():
    notes = {"pending": {"a": "chat"}, "unmatched": {"b": None}, "needs_human": {"c": 1}, "applied": ["d"]}
    assert rs.jules_needs_person(notes) == {"a", "b", "c"}
    assert rs.jules_needs_person({}) == set()


def test_fresh_triage_archive_is_other_and_beats_an_older_action_label():
    msgs = [msg("inbound", 1, "Could you share the attendee list? Please reply.", mid="g30")]
    archived = {"automated_state": "1 Action", "proposed_state": None, "last_classified_message_id": "g30"}
    r = rs.classify_thread(msgs, ctx(triage=archived), NOW)
    assert r["tab"] == "other" and r["reason"] == "triage: archived"
    # An archive of an earlier message says nothing about this one.
    stale = {**archived, "last_classified_message_id": "g29", "automated_state": None}
    assert rs.classify_thread(msgs, ctx(triage=stale), NOW)["tab"] == "action"


def test_tagged_deal_files_a_counterparty_email_on_the_deal():
    r3 = _listing("r3", "demand", "open", "8 Ioniq 5 77.4 kWh, 4 Zoe packs, ID.3 Pro", "fec@r3.example")
    got = rs.tagged_deal({"r3"}, {"r3": r3}, "VW ID.3 Pro battery: you can collect Monday to Friday")
    assert got["bulk_listing_id"] == "r3"
    # choose_deal still never links it: only the email is filed.
    assert rs.choose_deal("kempers@x.de", "supplier", {"r3"}, "ID.3 Pro battery", {}) is None


def test_tagged_deal_needs_the_words_to_pick_one_of_several_and_skips_closed():
    a = _listing("a", "demand", "open", "MEB packs for R3", "x@r3.example")
    b = _listing("b", "supply", "open", "Stellantis van packs", "y@s.example")
    closed = _listing("c", "demand", "closed", "Kona packs", "z@k.example")
    listings = {"a": a, "b": b, "c": closed}
    assert rs.tagged_deal({"a", "b"}, listings, "test reports for the MEB packs")["bulk_listing_id"] == "a"
    assert rs.tagged_deal({"a", "b"}, listings, "hello there") is None
    assert rs.tagged_deal({"c"}, listings, "Kona packs") is None
    assert rs.tagged_deal({"missing"}, listings, "x") is None


# ---------- model check for emails triage was unsure about ----------

def _row(mid, tab, reason, direction="inbound", priority="medium"):
    return {"newest_message_id": mid, "tab": tab, "reason": reason, "priority": priority, "counterpart_email": "x@y.example",
            "subject": "Hello", "last_message": {"direction": direction, "text": "We will send it this afternoon."}}


def test_unsure_rows_are_only_keyword_decisions_on_their_email():
    rows = [_row("a", "action", "inbound from a known contact"), _row("b", "action", "triage: 1 Action"),
            _row("c", "other", "unsolicited or FYI"), _row("d", "action", "reply to our email", direction="outbound"),
            _row("e", "follow", "needs no reply"), {**_row("f", None, "needs no reply")}]
    assert [r["newest_message_id"] for r in rs.unsure_rows(rows)] == ["a", "c"]


def test_parse_reply_checks_keeps_known_keys_with_a_yes_or_no():
    text = 'ok [{"key": "a", "reply": false, "why": "status update"}, {"key": "z", "reply": true}, {"key": "c", "reply": "maybe"}]'
    assert rs.parse_reply_checks(text, {"a", "c"}) == {"a": {"reply": False, "why": "status update"}}


def test_check_unsure_asks_once_applies_and_keeps_the_answer(tmp_path):
    path = tmp_path / "checks.json"
    asked = []

    def model(prompt):
        asked.append(prompt)
        return '[{"key": "a", "reply": false, "why": "status update"}, {"key": "c", "reply": true, "why": "offers 500 kWh of modules"}]'

    rows = [_row("a", "action", "inbound from a known contact"), _row("c", "other", "unsolicited or FYI", priority="low")]
    calls, errors = rs.check_unsure(rows, model, NOW, save=True, path=path)
    assert (calls, errors) == (1, [])
    assert [(r["tab"], r["priority"]) for r in rows] == [("other", "low"), ("action", "medium")]
    assert rows[1]["reason"] == "model check: offers 500 kWh of modules"
    again = [_row("a", "action", "inbound from a known contact")]
    assert rs.check_unsure(again, model, NOW, save=False, path=path) == (0, [])
    assert again[0]["tab"] == "other" and len(asked) == 1


def test_check_unsure_keeps_the_keyword_tab_when_the_model_fails(tmp_path):
    def broken(prompt):
        raise RuntimeError("down")
    rows = [_row("a", "action", "inbound from a known contact")]
    calls, errors = rs.check_unsure(rows, broken, NOW, save=True, path=tmp_path / "c.json")
    assert calls == 0 and errors and rows[0]["tab"] == "action"


def test_parse_reply_checks_ignores_a_note_after_the_array():
    text = '[{"key": "a", "reply": true, "why": "asks a price"}]\nNote: [b] was unclear.'
    assert rs.parse_reply_checks(text, {"a"}) == {"a": {"reply": True, "why": "asks a price"}}


# ---------- nobody may sit on a person's email ----------

def _we_wrote(days_ago=5):
    return msg("outbound", days_ago, "Thanks, where are the packs?", frm="supply@rebattery.io", to=["lee@gmail.example"],
               subject="Re: Your Nissan Leaf 24kWh packs")


def test_an_answer_left_to_jules_comes_back_after_a_day_with_nobody_replying():
    late = msg("inbound", NOW - dt.timedelta(hours=25), "Connecticut and Minnesota.", frm="lee@gmail.example",
               to=["supply@rebattery.io"], subject="Re: Your Nissan Leaf 24kWh packs", mid="g40", in_reply_to="<0a1b2c@mtasv.net>")
    r = rs.classify_thread([_we_wrote(), late], ctx(known=False), NOW)
    assert r["tab"] == "action" and r["reason"].startswith("overdue: answer to Jules")
    assert r["overdue_since"] == late["at"] + dt.timedelta(hours=24)
    fresh = {**late, "at": NOW - dt.timedelta(hours=23)}
    r = rs.classify_thread([_we_wrote(), fresh], ctx(known=False), NOW)
    assert r["tab"] == "other" and r["reason"] == "answer to Jules" and "overdue_since" not in r


def test_anything_else_set_aside_comes_back_after_two_days_but_never_without_a_conversation():
    asked = msg("inbound", NOW - dt.timedelta(hours=49), "Could you share the attendee list? Please reply.", mid="g31")
    archived = {"automated_state": "1 Action", "proposed_state": None, "last_classified_message_id": "g31"}
    r = rs.classify_thread([_we_wrote(), asked], ctx(triage=archived), NOW)
    assert r["tab"] == "action" and r["reason"].startswith("overdue: triage: archived") and r["overdue_since"]
    # 47 hours: still set aside.
    assert rs.classify_thread([_we_wrote(), {**asked, "at": NOW - dt.timedelta(hours=47)}], ctx(triage=archived), NOW)["tab"] == "other"
    # We never wrote to them: a cold email stays where triage put it.
    assert rs.classify_thread([asked], ctx(triage=archived), NOW)["tab"] == "other"


def test_plain_no_reply_needed_text_never_comes_back():
    thanks = msg("inbound", 4, "Thanks, all received.", mid="g32")
    r = rs.classify_thread([_we_wrote(6), thanks], ctx(), NOW)
    assert r["tab"] in ("other", None) and "overdue_since" not in r


def test_an_overdue_email_two_weeks_old_is_not_expired_by_the_window():
    old = msg("inbound", 14.5, "They are located in Connecticut and Minnesota.", frm="lee@gmail.example", to=["supply@rebattery.io"],
              subject="Re: Your Nissan Leaf 24kWh packs", mid="g41", in_reply_to="<0a1b2c@mtasv.net>")
    r = rs.classify_thread([_we_wrote(16), old], ctx(known=False), NOW)
    assert r["tab"] == "action" and r["reason"].startswith("overdue:")


def test_an_email_the_scan_closed_for_age_reopens_when_overdue_but_never_one_alex_closed():
    late = row(new_message=False, overdue_since=NOW - dt.timedelta(days=3))
    ops = rs.plan_writes([late], {"t1": item(status="done", done_reason="expired")}, NOW, {"t1"})
    assert ops and ops[0]["kind"] == "reopen" and ops[0]["values"]["status"] == "open"
    assert not rs.plan_writes([late], {"t1": item(status="done", done_reason="user_done")}, NOW, {"t1"})
    assert not rs.plan_writes([row(new_message=False)], {"t1": item(status="done", done_reason="expired")}, NOW, {"t1"})


def test_people_links_saved_and_a_no_is_kept(scratch):
    import psycopg2, psycopg2.extras
    import relay_people as rp
    owner = "7b98322f-e439-4000-97ce-cce1c36a0d2a"
    conn = psycopg2.connect(f"host=/var/run/postgresql dbname={TEST_DB} options=-csearch_path={SCHEMA},public")
    try:
        _people_links(conn, owner, rp)
    finally:
        conn.rollback()
        conn.close()


def _people_links(conn, owner, rp):
    import psycopg2.extras
    cur = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    cur.execute("insert into crm_users (id, email, password_hash) values (%s, 'alex@rebattery.io', 'x')", (owner,))
    said = [{"id": "m1", "from_email": "eco@example.org", "text": "This is also me, my other email is chris@example.net.\n\nChris"}]
    first = rp.link_people(cur, owner, said, apply=True)
    assert first["links"] == 2  # addresses saved
    cur.execute("select address, person_key, how from relay_person_address order by address")
    rows = cur.fetchall()
    assert [r["address"] for r in rows] == ["chris@example.net", "eco@example.org"] and rows[0]["person_key"] == rows[1]["person_key"]
    assert first["people"]["eco@example.org"] == first["people"]["chris@example.net"]
    # Alex unlinks (what the CRM's Unlink writes): the next scan finds the same words and leaves them apart.
    cur.execute("delete from relay_person_address where address = 'chris@example.net'")
    cur.execute("insert into relay_person_suggestion (owner_id, address, other_address, why, status) values (%s, 'chris@example.net', 'eco@example.org', 'unlinked', 'no')", (owner,))
    again = rp.link_people(cur, owner, said, apply=True)
    cur.execute("select address from relay_person_address")
    assert again["links"] == 0 and [r["address"] for r in cur.fetchall()] == ["eco@example.org"]


# ---------- safety net (5 Dec 2026): team and WhatsApp answers, dropped instead of expired, wider reply checks ----------

def test_an_email_the_team_answered_from_another_inbox_is_replied():
    msgs = [msg("inbound", 1, "Can we talk on Monday?", rfc_message_id="<abc@byotta.com>")]
    r = rs.classify_thread(msgs, ctx(team_answered={"<abc@byotta.com>"}), NOW)
    assert (r["tab"], r["done_reason"], r["reason"]) == (None, "replied", "the team replied to it")
    assert rs.classify_thread(msgs, ctx(team_answered={"<other@x>"}), NOW)["tab"] == "action"


def test_a_whatsapp_message_after_their_email_answers_it():
    msgs = [msg("inbound", 2, "What price for 20 packs?")]
    r = rs.classify_thread(msgs, ctx(whatsapp_out={"tom@dealer.no": NOW - dt.timedelta(days=1)}), NOW)
    assert (r["done_reason"], r["reason"]) == ("replied", "answered on WhatsApp")
    before = rs.classify_thread(msgs, ctx(whatsapp_out={"tom@dealer.no": NOW - dt.timedelta(days=3)}), NOW)
    assert before["tab"] == "action"


def test_ageing_out_drops_a_question_instead_of_expiring_it():
    asked = [msg("outbound", 40, "Can you send photos?"), msg("inbound", 35, "Please send me more information. What price can you do?")]
    assert rs.classify_thread(asked, ctx(), NOW)["done_reason"] == "dropped"
    thanks = [msg("outbound", 40, "Here you go"), msg("inbound", 35, "Thanks, got it.")]
    assert rs.classify_thread(thanks, ctx(), NOW)["done_reason"] == "expired"
    pitch = [msg("inbound", 35, "Could we book a demo of our lead generation tool?", frm="sales@vendor.example")]
    assert rs.classify_thread(pitch, ctx(known=False), NOW)["done_reason"] == "expired"


def test_triage_filed_emails_from_people_get_the_reply_check():
    def row(reason, frm="adrian@fortum.com", tab="other"):
        return {"tab": tab, "reason": reason, "counterpart_email": frm, "subject": "PO", "last_message": {"direction": "inbound"}}
    rows = [row("triage: archived"), row("triage: 5 Read"), row("triage: archived", frm="noreply@stripe.com"),
            row("answer to Jules"), row("moved by you"), row("needs no reply")]
    picked = [(r["reason"], r["counterpart_email"]) for r in rs.unsure_rows(rows)]
    assert picked == [("triage: archived", "adrian@fortum.com"), ("triage: 5 Read", "adrian@fortum.com"), ("needs no reply", "adrian@fortum.com")]


def test_a_dropped_email_stays_dropped_only_if_the_reply_check_agrees(tmp_path):
    def row(key):
        return {"gmail_thread_id": key, "tab": None, "done_reason": "dropped", "reason": "older than window", "newest_message_id": key,
                "counterpart_email": "jason@wingain.example", "subject": "Stock", "last_message": {"direction": "inbound", "text": "Please send more information"}}
    rows = [row("k1"), row("k2")]
    model = lambda prompt: json.dumps([{"key": "k1", "reply": True, "why": "asks for more information"}, {"key": "k2", "reply": False, "why": "a thanks"}])
    rs.check_unsure(rows, model, NOW, save=False, path=tmp_path / "checks.json")
    assert [(r["done_reason"], r["tab"]) for r in rows] == [("dropped", None), ("expired", None)]


# ---------- chase by a named time (Alex, 6 Dec: Andrew's "sign next week") ----------

UTC_ = dt.timezone.utc


def _at(y, mo, d, h=12):
    return dt.datetime(y, mo, d, h, tzinfo=UTC_)


def test_chase_dates_from_real_phrases():
    thu = dt.date(2026, 12, 3)
    assert rs._chase_date("next week", thu) == dt.date(2026, 12, 8)  # Tuesday, giving them the Monday
    assert rs._chase_date("by Friday", thu) == dt.date(2026, 12, 7)  # Monday after
    assert rs._chase_date("this week", thu) == dt.date(2026, 12, 7)
    assert rs._chase_date("tomorrow", thu) == dt.date(2026, 12, 7)  # due Fri, chased Mon
    assert rs._chase_date("by the 10th Dec", thu) == dt.date(2026, 12, 11)
    assert rs._chase_date("on Monday", thu) == dt.date(2026, 12, 8)


def test_andrew_comes_back_on_the_tuesday_after_sign_next_week():
    msgs = [msg("inbound", _at(2026, 12, 3, 2), "Here is how it works: my customer signs, then we sign with you.", frm="astock@gogreenraven.com"),
            msg("outbound", _at(2026, 12, 3, 14), "That process works for us. Can we sign next week? There's other interest and the seller wants to move.",
                to=["astock@gogreenraven.com"])]
    early = rs.classify_thread(msgs, ctx(), _at(2026, 12, 7, 18))
    assert early["tab"] is None and early["done_reason"] == "replied"
    due = rs.classify_thread(msgs, ctx(), _at(2026, 12, 8, 9))
    assert due["tab"] == "follow" and 'you said "Can we sign next week?" on Thu 3 Dec' in due["reason"]


def test_their_promise_counts_but_alexs_own_promise_does_not():
    theirs = [msg("inbound", _at(2026, 12, 2), "Thanks Alex. I'll come back to you on Friday with the numbers."),
              msg("outbound", _at(2026, 12, 2, 15), "Great, thanks. Speak soon.")]
    r = rs.classify_thread(theirs, ctx(), _at(2026, 12, 7, 9))
    assert r["tab"] == "follow" and r["reason"].startswith('they said "I\'ll come back to you on Friday')
    ours = [msg("inbound", _at(2026, 12, 2), "Could you send the test report?"),
            msg("outbound", _at(2026, 12, 2, 15), "Sure, I'll send it tomorrow once I have it from the seller.")]
    assert rs.classify_thread(ours, ctx(), _at(2026, 12, 7, 9))["tab"] is None  # Alex's promise is his to keep


def test_history_and_plain_statements_are_not_deadlines():
    sent = _at(2026, 12, 2)
    for text in ["When I first contacted you on 13 July, I asked for a box.", "Thanks for your time on Friday, great to catch up.",
                 "Inverters (4 pallets): being collected on Monday 7 December.", "Looking forward to speaking on Monday.",
                 "Free for a call in the next week or two?", "Could we discuss on tomorrow's call how we'd handle it?"]:
        assert rs.chase_due([msg("outbound", sent, text)], None) is None, text
    assert rs.chase_due([msg("outbound", sent, "Could we get your quote by end of day tomorrow at the latest?")], None)[0] == dt.date(2026, 12, 4)


def test_a_made_up_name_gives_way_to_the_crm_name():
    class Cur:
        def __init__(self):
            self.updates = []
        def execute(self, sql, params):
            self.updates += [params] if sql.startswith("update") else []
        def fetchall(self):
            return [{"id": "i1", "counterpart_email": "astock@gogreenraven.com", "counterpart_name": "Astock", "full_name": "Andrew Stock"},
                    {"id": "i2", "counterpart_email": "fabio.papa3@ivecogroup.com", "counterpart_name": "PAPA Fabio 3 (Iveco Group)", "full_name": "Fabio Papa"}]
    cur = Cur()
    assert rs.refresh_names(cur, "owner") == 1 and cur.updates == [("Andrew Stock", "i1")]  # his own display name stays
