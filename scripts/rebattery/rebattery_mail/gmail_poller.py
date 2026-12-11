"""Continuous Gmail poller that syncs inbound mail into denchclaw and forwards replies to rebattery-backend."""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
from datetime import datetime, timedelta, timezone

from .core import connection
from .gmail_sync import sync_gmail

DEFAULT_INTERVAL_SECONDS = 30.0
DEFAULT_LOOKBACK_DAYS = 2


def _parse_accounts_csv(raw: str | None) -> list[str]:
    if not raw:
        return []
    seen: set[str] = set()
    accounts: list[str] = []
    for part in raw.split(","):
        cleaned = part.strip()
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            accounts.append(cleaned)
    return accounts


def resolve_accounts(
    explicit: str | None = None,
    *,
    env: dict[str, str] | None = None,
    conn_factory=None,
) -> list[str]:
    """Resolve Gmail accounts from CLI flag, REBATTERY_MAIL_POLL_ACCOUNTS env, or mail_identity table."""
    source_env = os.environ if env is None else env
    configured = explicit if explicit is not None and explicit.strip() else source_env.get("REBATTERY_MAIL_POLL_ACCOUNTS")
    parsed = _parse_accounts_csv(configured)
    if parsed:
        return parsed

    factory = conn_factory or (lambda: connection(read_only=True))
    with factory() as db, db.cursor() as cur:
        cur.execute(
            "select distinct trim(gmail_account) from mail_identity "
            "where active and coalesce(trim(gmail_account), '') <> '' order by 1"
        )
        return [row[0] for row in cur.fetchall() if row and row[0]]


def _default_log(record: dict) -> None:
    stream = sys.stderr if not record.get("ok", True) else sys.stdout
    print(json.dumps(record, separators=(",", ":"), sort_keys=True), file=stream, flush=True)


def poll_once(
    accounts: list[str],
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
    *,
    sync_fn=None,
    conn_factory=None,
    now_fn=None,
    always_log: bool = False,
    log_fn=None,
) -> list[dict]:
    """Run one Gmail sync pass across all accounts, isolating errors per account."""
    sync_callable = sync_fn or sync_gmail
    factory = conn_factory or connection
    now = (now_fn or (lambda: datetime.now(timezone.utc)))()
    log = log_fn or _default_log
    since = (now - timedelta(days=lookback_days)).strftime("%Y/%m/%d")

    results: list[dict] = []
    for account in accounts:
        try:
            with factory() as db:
                sync_result = sync_callable(db, account, since=since, apply=True, skip_known=True)
            counts = sync_result.get("counts") if isinstance(sync_result, dict) else {}
            counts = counts or {}
            fetched = int(counts.get("fetched") or 0)
            record = {
                "event": "gmail_poll",
                "account": account,
                "since": since,
                "ok": True,
                "counts": counts,
            }
            if always_log or fetched > 0:
                log(record)
            results.append(record)
        except Exception as exc:  # noqa: BLE001 — isolate per-account transient failures
            record = {
                "event": "gmail_poll_error",
                "account": account,
                "since": since,
                "ok": False,
                "error": type(exc).__name__,
                "message": str(exc),
            }
            log(record)
            results.append(record)
    return results


def _default_interval() -> float:
    raw = os.environ.get("REBATTERY_MAIL_POLL_INTERVAL_SECONDS")
    if raw is None or not raw.strip():
        return DEFAULT_INTERVAL_SECONDS
    try:
        value = float(raw)
        return value if value > 0 else DEFAULT_INTERVAL_SECONDS
    except ValueError:
        return DEFAULT_INTERVAL_SECONDS


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m rebattery_mail.gmail_poller",
        description="Continuously poll Gmail accounts via sync_gmail and forward inbound replies.",
    )
    parser.add_argument("--once", action="store_true", help="Run a single poll pass and exit.")
    parser.add_argument(
        "--interval",
        type=float,
        default=_default_interval(),
        help="Seconds between poll passes (default: REBATTERY_MAIL_POLL_INTERVAL_SECONDS or 30).",
    )
    parser.add_argument(
        "--lookback-days",
        type=int,
        default=DEFAULT_LOOKBACK_DAYS,
        help="Days of Gmail history to query with after:YYYY/MM/DD (default: 2).",
    )
    parser.add_argument(
        "--accounts",
        default=None,
        help="Comma-separated Gmail accounts to poll (default: REBATTERY_MAIL_POLL_ACCOUNTS or active mail_identity rows).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.interval <= 0:
        raise SystemExit("--interval must be positive")
    if args.lookback_days < 0:
        raise SystemExit("--lookback-days must be non-negative")

    stop_event = threading.Event()

    def _handle_signal(signum, _frame):
        stop_event.set()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    if args.once:
        accounts = resolve_accounts(args.accounts)
        results = poll_once(accounts, lookback_days=args.lookback_days, always_log=True)
        return 0 if all(r.get("ok") for r in results) else 1

    while not stop_event.is_set():
        try:
            accounts = resolve_accounts(args.accounts)
            poll_once(accounts, lookback_days=args.lookback_days, always_log=False)
        except Exception as exc:  # noqa: BLE001 — keep daemon alive across transient DB hiccups
            _default_log(
                {
                    "event": "gmail_poll_tick_error",
                    "ok": False,
                    "error": type(exc).__name__,
                    "message": str(exc),
                }
            )
        stop_event.wait(args.interval)
    return 0


if __name__ == "__main__":
    sys.exit(main())
