import relay_send as rs


def test_refusal_reads_the_cli_json():
    out = 'rebattery-mail: thread_has_reply\n{\n  "refused": "thread_has_reply",\n  "message": "thread_has_reply"\n}'
    assert rs.refusal("", out)["reason"] == "thread_has_reply"
    assert rs.refusal('{"refused": "approval_digest_mismatch"}', "")["reason"] == "approval_digest_mismatch"


def test_refusal_falls_back_to_the_last_line():
    assert rs.refusal("", "Traceback...\nBoom")["detail"]["message"] == "Boom"


def test_rejects_bad_arguments():
    assert rs.main("../x y", "alex@rebattery.io") == 2
    assert rs.main("abc", "not-an-email") == 2


def _row(**kw):
    from datetime import datetime, timezone
    base = {"id": "m1", "by": "alex@rebattery.io", "at": datetime(2026, 11, 9, 8, 0, tzinfo=timezone.utc), "same_version": True, "to": "rob@x.com"}
    return {**base, **kw}


def test_due_sends_an_unchanged_draft_on_time():
    from datetime import datetime, timezone
    assert rs.decide(_row(), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc)) is None


def test_due_refuses_a_draft_edited_after_scheduling():
    from datetime import datetime, timezone
    assert rs.decide(_row(same_version=False), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc))["reason"] == "schedule_changed"


def test_due_refuses_a_long_missed_time():
    from datetime import datetime, timezone
    assert rs.decide(_row(), datetime(2026, 11, 9, 15, 0, tzinfo=timezone.utc))["reason"] == "schedule_missed"


def test_due_refuses_a_schedule_without_an_approver():
    from datetime import datetime, timezone
    assert rs.decide(_row(by=None), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc))["reason"] == "schedule_invalid"


def test_due_cancels_a_chase_they_already_answered():
    from datetime import datetime, timezone
    failure = rs.decide(_row(replied=True), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc))
    assert failure["reason"] == "they_replied_first"
    assert failure["detail"]["message"] == "Not sent: they replied first"


def test_due_sends_a_chase_nobody_answered():
    from datetime import datetime, timezone
    assert rs.decide(_row(replied=False), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc)) is None


def test_they_replied_wins_over_an_edit_after_scheduling():
    from datetime import datetime, timezone
    assert rs.decide(_row(replied=True, same_version=False), datetime(2026, 11, 9, 8, 1, tzinfo=timezone.utc))["reason"] == "they_replied_first"


class _Cur:
    def __init__(self, rows):
        self.rows, self.updates = rows, []
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False
    def execute(self, sql, params=None):
        if sql.lstrip().startswith("update"):
            self.updates.append(params)
    def fetchall(self):
        return self.rows


class _Conn:
    def __init__(self, rows):
        self.c = _Cur(rows)
    def cursor(self):
        return self.c
    def commit(self):
        pass


def test_every_failed_send_is_announced_once_by_name_and_reason(capsys):
    conn = _Conn([("m1", "Lubomir Vojta", "primary", "Re: Adr transport to cze", "draft", "approval_identity_mismatch", None),
                  ("m2", "Gintas", "follow", "Re: Renault Zoe packs", "draft", "brand_new_rule", None)])
    rs.announce_failures(conn)
    out = capsys.readouterr().out.strip().split("\n")
    assert out[0] == ('Relay couldn\'t send your reply to Lubomir Vojta ("Re: Adr transport to cze"): the sender\'s details changed since it was written. '
                      "Open your Relay chat to fix it, then say send.")
    assert "email to Gintas" in out[1] and "brand new rule" in out[1]
    assert conn.c.updates == [("m1",), ("m2",)]  # marked announced, so the next minute stays quiet


def test_late_failures_and_stand_downs_are_worded_for_what_they_are():
    assert rs.failure_line("Ryan", "primary", "Re: Polarium", "unknown", None, None) == (
        'Relay isn\'t sure your reply to Ryan ("Re: Polarium") went: Gmail didn\'t confirm. Check Gmail Sent before sending it again.')
    assert rs.failure_line("Ryan", "primary", "Re: Polarium", "failed", None, None).endswith(": Gmail refused it. Open your Relay chat to fix it, then say send.")
    assert "the recipient is on the do-not-email list" in rs.failure_line("Ryan", "primary", "x", "failed", "preflight_error", "recipient_suppressed")
    assert rs.failure_line("Rick", "follow", "Chase", "draft", "they_replied_first", None).endswith("they replied first, so it wasn't needed. Nothing to do.")


def test_only_the_per_minute_job_announces(monkeypatch):
    calls = []
    monkeypatch.setattr(rs, "announce_failures", lambda conn: calls.append(1))
    monkeypatch.setattr(rs, "claim_next", lambda conn: None)
    monkeypatch.setattr(rs.psycopg2, "connect", lambda dsn: type("C", (), {"close": lambda self: None})())
    rs.run_due()
    assert calls == []  # the runner the CRM starts after Undo
    rs.run_due(announce=True)
    assert calls == [1]
