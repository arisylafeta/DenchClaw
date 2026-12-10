import datetime as dt

import relay_send_health as h

NOON = dt.datetime(2026, 12, 10, 12, 0, tzinfo=dt.timezone.utc)


def test_runs_when_a_sender_changes_each_morning_or_when_asked():
    state = {"identities": "stamp-1", "morning": "2026-12-10"}
    assert h.due(state, "stamp-1", NOON, False) is None
    assert h.due(state, "stamp-2", NOON, False) == "a sender's settings changed"  # the 3 Dec kind of change
    assert h.due({"identities": "stamp-1", "morning": "2026-12-09"}, "stamp-1", NOON, False) == "morning check"
    assert h.due(state, "stamp-1", NOON, True) == "asked"


def test_reports_only_when_something_would_fail():
    assert h.report([], [], "morning check") == ""
    text = h.report([{"id": "m1", "name": "Lubomir Vojta", "sender": "alex", "changed": ["postmark_stream"]}],
                    [{"id": "m2", "name": "Ryan", "rules": ["thread_has_reply"]}], "a sender's settings changed")
    assert "1 approved or scheduled email(s) would not send now: Ryan (thread has reply)" in text
    assert "1 draft(s) from alex@ were written before its postmark stream changed" in text and "Lubomir Vojta" in text


def test_first_run_is_named_as_such_and_transactional_mail_uses_its_stream():
    assert h.due({}, "fp", NOON, False) == "first check"
    author = {"postmark_stream": "broadcast", "transactional_postmark_stream": "outbound"}
    assert h.as_sent(author, "postmark-transactional")["postmark_stream"] == "outbound"
    assert h.as_sent(author, "gmail")["postmark_stream"] == "broadcast"
