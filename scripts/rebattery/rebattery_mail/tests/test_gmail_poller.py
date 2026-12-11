"""Unit tests for gmail_poller and GmailSendDriver gmail_thread_id propagation."""

from __future__ import annotations

import json
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace

from rebattery_mail.drivers import GmailSendDriver
from rebattery_mail.gmail_poller import poll_once, resolve_accounts


class _FakeCursor:
    def __init__(self, rows):
        self._rows = rows
        self.executed = []

    def execute(self, sql, params=None):
        self.executed.append((sql, params))

    def fetchall(self):
        return list(self._rows)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class _FakeDb:
    def __init__(self, rows=()):
        self.cursor_obj = _FakeCursor(rows)

    def cursor(self):
        return self.cursor_obj


def test_resolve_accounts_prefers_explicit_over_env_and_db():
    db_called = False

    @contextmanager
    def fail_conn():
        nonlocal db_called
        db_called = True
        yield _FakeDb()

    accounts = resolve_accounts(
        " buy@rebattery.io , supply@rebattery.io, BUY@rebattery.io ",
        env={"REBATTERY_MAIL_POLL_ACCOUNTS": "other@rebattery.io"},
        conn_factory=fail_conn,
    )
    assert accounts == ["buy@rebattery.io", "supply@rebattery.io"]
    assert not db_called


def test_resolve_accounts_uses_env_when_explicit_absent():
    accounts = resolve_accounts(
        None,
        env={"REBATTERY_MAIL_POLL_ACCOUNTS": "ari@rebattery.io, supply@rebattery.io"},
    )
    assert accounts == ["ari@rebattery.io", "supply@rebattery.io"]


def test_resolve_accounts_falls_back_to_db():
    fake_db = _FakeDb([("ari@rebattery.io",), ("supply@rebattery.io",)])

    @contextmanager
    def fake_conn():
        yield fake_db

    accounts = resolve_accounts(None, env={}, conn_factory=fake_conn)
    assert accounts == ["ari@rebattery.io", "supply@rebattery.io"]
    assert len(fake_db.cursor_obj.executed) == 1
    assert "mail_identity" in fake_db.cursor_obj.executed[0][0]


def test_poll_once_calls_sync_gmail_and_isolates_per_account_errors():
    calls = []
    logged = []

    @contextmanager
    def fake_conn():
        yield _FakeDb()

    def fake_sync(db, account, *, since, apply, skip_known):
        calls.append((account, since, apply, skip_known))
        if account == "bad@rebattery.io":
            raise RuntimeError("gog transient timeout")
        if account == "quiet@rebattery.io":
            return {"account": account, "dry_run": False, "counts": {"found": 3, "fetched": 0}}
        return {"account": account, "dry_run": False, "counts": {"found": 4, "fetched": 2, "imported": 2}}

    fixed_now = datetime(2026, 12, 10, 16, 0, 0, tzinfo=timezone.utc)
    results = poll_once(
        ["quiet@rebattery.io", "bad@rebattery.io", "active@rebattery.io"],
        lookback_days=2,
        sync_fn=fake_sync,
        conn_factory=fake_conn,
        now_fn=lambda: fixed_now,
        always_log=False,
        log_fn=logged.append,
    )

    assert calls == [
        ("quiet@rebattery.io", "2026/12/08", True, True),
        ("bad@rebattery.io", "2026/12/08", True, True),
        ("active@rebattery.io", "2026/12/08", True, True),
    ]
    assert [r["ok"] for r in results] == [True, False, True]
    # Quiet account (fetched=0) is suppressed when always_log=False; error + active are logged
    assert [r["account"] for r in logged] == ["bad@rebattery.io", "active@rebattery.io"]
    assert logged[0]["event"] == "gmail_poll_error"
    assert logged[0]["error"] == "RuntimeError"
    assert logged[1]["event"] == "gmail_poll"
    assert logged[1]["counts"]["fetched"] == 2


def test_gmail_send_driver_propagates_gmail_thread_id_when_present():
    def runner(args, **kwargs):
        return SimpleNamespace(
            returncode=0,
            stdout=json.dumps({"id": "msg-123", "threadId": "thr-456"}),
            stderr="",
        )

    driver = GmailSendDriver(runner=runner)
    receipt = driver.send(
        {"gmail_account": "buy@rebattery.io", "address": "buy@rebattery.io"},
        {"to_emails": ["buyer@example.com"], "subject": "Quote", "body_text": "Hello"},
    )
    assert receipt == {
        "gmail_message_id": "msg-123",
        "gmail_thread_id": "thr-456",
        "provider_message_id": None,
    }


def test_gmail_send_driver_omits_gmail_thread_id_when_absent():
    def runner(args, **kwargs):
        return SimpleNamespace(
            returncode=0,
            stdout=json.dumps({"id": "msg-789"}),
            stderr="",
        )

    driver = GmailSendDriver(runner=runner)
    receipt = driver.send(
        {"gmail_account": "buy@rebattery.io", "address": "buy@rebattery.io"},
        {"to_emails": ["buyer@example.com"], "subject": "Quote", "body_text": "Hello"},
    )
    assert receipt == {
        "gmail_message_id": "msg-789",
        "provider_message_id": None,
    }
    assert "gmail_thread_id" not in receipt
