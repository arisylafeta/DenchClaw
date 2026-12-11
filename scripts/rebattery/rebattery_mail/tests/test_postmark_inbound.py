"""Unit tests for Postmark inbound ingestion, backend forwarding, and inbound webhook auth."""
from __future__ import annotations

import base64
import json
import urllib.request
from contextlib import contextmanager

import pytest

from rebattery_mail.inbound_server import verify_postmark_token
from rebattery_mail.ingest import forward_inbound_to_backend, ingest_postmark_inbound


class FakeMailCursor:
    """Minimal in-memory SQL cursor matching mail_thread and mail_message queries in ingest_postmark_inbound."""

    def __init__(self, store: FakeMailDB):
        self.store = store
        self._result = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, query: str, params=()):
        q = ' '.join(query.lower().split())
        self._result = None

        if q.startswith('select m.id, m.thread_id, t.gmail_thread_id from mail_message m'):
            provider_id, _, rfc_id, _ = params
            for msg in self.store.messages.values():
                if (provider_id is not None and msg.get('provider_message_id') == provider_id) or (
                    rfc_id is not None and msg.get('rfc_message_id') == rfc_id
                ):
                    thread = self.store.threads.get(msg.get('thread_id')) or {}
                    self._result = (msg['id'], msg.get('thread_id'), thread.get('gmail_thread_id'))
                    return
            return

        if q.startswith('select id, gmail_thread_id from mail_thread where id = %s or gmail_thread_id = %s'):
            hash_a, hash_b = params
            for thread in self.store.threads.values():
                if thread['id'] == hash_a or thread.get('gmail_thread_id') == hash_b:
                    self._result = (thread['id'], thread.get('gmail_thread_id'))
                    return
            return

        if q.startswith('select m.thread_id, t.gmail_thread_id from mail_message m'):
            ref_candidates = set(params[0] or [])
            matches = [
                msg
                for msg in self.store.messages.values()
                if msg.get('rfc_message_id') in ref_candidates and msg.get('thread_id') is not None
            ]
            if matches:
                msg = matches[0]
                thread = self.store.threads.get(msg['thread_id']) or {}
                self._result = (msg['thread_id'], thread.get('gmail_thread_id'))
            return

        if q.startswith('insert into mail_thread'):
            thread_id, subject, rfc_root_message_id, last_message_at = params
            if thread_id not in self.store.threads:
                self.store.threads[thread_id] = {
                    'id': thread_id,
                    'subject': subject,
                    'gmail_thread_id': None,
                    'rfc_root_message_id': rfc_root_message_id,
                    'last_message_at': last_message_at,
                    'message_count': 0,
                    'crm_visible': False,
                }
            return

        if q.startswith('insert into mail_message'):
            (
                msg_id,
                thread_id,
                subject,
                body_text,
                body_html,
                body_preview,
                from_email,
                to_emails,
                cc_emails,
                personalization_json,
                has_attachments,
                provider_message_id,
                rfc_message_id,
                in_reply_to,
                rfc_references,
                sent_at,
            ) = params
            assert msg_id not in self.store.messages, f'duplicate message id {msg_id}'
            self.store.messages[msg_id] = {
                'id': msg_id,
                'direction': 'inbound',
                'transport': 'postmark-transactional',
                'purpose': None,
                'thread_id': thread_id,
                'subject': subject,
                'body_text': body_text,
                'body_html': body_html,
                'body_preview': body_preview,
                'from_email': from_email,
                'to_emails': list(to_emails),
                'cc_emails': list(cc_emails),
                'personalization': json.loads(personalization_json),
                'has_attachments': has_attachments,
                'state': 'received',
                'provider_message_id': provider_message_id,
                'rfc_message_id': rfc_message_id,
                'in_reply_to': in_reply_to,
                'rfc_references': rfc_references,
                'sent_at': sent_at,
            }
            return

        if q.startswith('update mail_thread set last_message_at'):
            sent_at, _, subject, thread_id = params
            thread = self.store.threads[thread_id]
            if thread.get('last_message_at') is None or sent_at > thread['last_message_at']:
                thread['last_message_at'] = sent_at
            thread['message_count'] = int(thread.get('message_count', 0)) + 1
            if thread.get('subject') is None:
                thread['subject'] = subject
            return

        raise AssertionError(f'Unexpected SQL in FakeMailCursor: {query}')

    def fetchone(self):
        return self._result


class FakeMailDB:
    def __init__(self):
        self.threads: dict[str, dict] = {}
        self.messages: dict[str, dict] = {}

    def cursor(self):
        return FakeMailCursor(self)


def _sample_payload(**overrides) -> dict:
    base = {
        'From': 'Buyer Name <buyer@example.com>',
        'FromFull': {'Email': 'buyer@example.com', 'Name': 'Buyer Name'},
        'To': 'reply+thr-123@inbound.rebattery.io',
        'ToFull': [{'Email': 'reply+thr-123@inbound.rebattery.io', 'Name': ''}],
        'OriginalRecipient': 'reply+thr-123@inbound.rebattery.io',
        'MailboxHash': 'thr-123',
        'Subject': 'Re: 2022 Tesla Model 3 Battery',
        'MessageID': 'pm-msg-001',
        'Date': 'Tue, 09 Dec 2026 17:00:00 +0000',
        'TextBody': 'Yes, we are interested!\n\nOn Tue, ReBattery wrote:\n> Original quote...',
        'StrippedTextReply': 'Yes, we are interested!',
        'HtmlBody': '<p>Yes, we are interested!</p>',
        'Headers': [
            {'Name': 'Message-ID', 'Value': '<rfc-001@buyer.example.com>'},
            {'Name': 'In-Reply-To', 'Value': '<rfc-orig@rebattery.io>'},
            {'Name': 'References', 'Value': '<rfc-root@rebattery.io> <rfc-orig@rebattery.io>'},
        ],
    }
    base.update(overrides)
    return base


def test_prefers_stripped_text_reply_over_text_body(monkeypatch):
    monkeypatch.delenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', raising=False)
    db = FakeMailDB()

    res = ingest_postmark_inbound(db, _sample_payload(), apply=True)
    assert res['inserted'] is True
    assert res['deduplicated'] is False
    assert res['forwarded'] is False

    stored = db.messages[res['message_id']]
    assert stored['body_text'] == 'Yes, we are interested!'
    assert stored['from_email'] == 'buyer@example.com'
    assert stored['to_emails'] == ['reply+thr-123@inbound.rebattery.io']
    assert stored['direction'] == 'inbound'
    assert stored['state'] == 'received'
    assert stored['transport'] == 'postmark-transactional'

    # Falls back to TextBody when StrippedTextReply is blank.
    res2 = ingest_postmark_inbound(
        db,
        _sample_payload(
            MessageID='pm-msg-002',
            StrippedTextReply='   ',
            TextBody='Fallback body text',
            Headers=[{'Name': 'Message-ID', 'Value': '<rfc-002@buyer.example.com>'}],
        ),
        apply=True,
    )
    assert db.messages[res2['message_id']]['body_text'] == 'Fallback body text'


def test_thread_resolution_via_mailbox_hash(monkeypatch):
    monkeypatch.delenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', raising=False)
    db = FakeMailDB()
    db.threads['thread_existing_pk'] = {
        'id': 'thread_existing_pk',
        'subject': 'Battery Quote',
        'gmail_thread_id': 'req-thread-abc',
        'message_count': 1,
        'last_message_at': None,
    }

    res = ingest_postmark_inbound(
        db,
        _sample_payload(MailboxHash='req-thread-abc', Headers=[{'Name': 'Message-ID', 'Value': '<rfc-hash@buyer.example.com>'}]),
        apply=True,
    )
    assert res['inserted'] is True
    assert res['thread_id'] == 'thread_existing_pk'
    assert res['provider_thread_id'] == 'req-thread-abc'
    assert db.threads['thread_existing_pk']['message_count'] == 2


def test_thread_resolution_via_in_reply_to(monkeypatch):
    monkeypatch.delenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', raising=False)
    db = FakeMailDB()
    db.threads['thread_orig'] = {
        'id': 'thread_orig',
        'subject': 'Original Outreach',
        'gmail_thread_id': 'gmail-thr-999',
        'message_count': 1,
        'last_message_at': None,
    }
    db.messages['msg_outbound_1'] = {
        'id': 'msg_outbound_1',
        'thread_id': 'thread_orig',
        'rfc_message_id': '<rfc-orig@rebattery.io>',
        'provider_message_id': 'pm-out-1',
    }

    res = ingest_postmark_inbound(
        db,
        _sample_payload(
            MailboxHash='',
            To='supply@rebattery.io',
            ToFull=[{'Email': 'supply@rebattery.io'}],
            OriginalRecipient='supply@rebattery.io',
        ),
        apply=True,
    )
    assert res['inserted'] is True
    assert res['thread_id'] == 'thread_orig'
    assert res['provider_thread_id'] == 'gmail-thr-999'
    assert db.threads['thread_orig']['message_count'] == 2


def test_deduplication_on_repeat_delivery(monkeypatch):
    monkeypatch.delenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', raising=False)
    db = FakeMailDB()
    payload = _sample_payload()

    first = ingest_postmark_inbound(db, payload, apply=True)
    second = ingest_postmark_inbound(db, payload, apply=True)

    assert first['inserted'] is True
    assert first['deduplicated'] is False
    assert second['inserted'] is False
    assert second['deduplicated'] is True
    assert second['thread_id'] == first['thread_id']
    assert second['provider_thread_id'] == first['provider_thread_id']
    assert len(db.messages) == 1
    assert db.threads[first['thread_id']]['message_count'] == 1


def test_forwarding_to_backend_with_mocked_urlopen(monkeypatch):
    monkeypatch.setenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', 'http://127.0.0.1:4100/v1/intake/mail')
    monkeypatch.setenv('MAIL_INTAKE_KEY', 'secret-intake-key')

    captured = []

    class FakeResp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    def fake_urlopen(req, timeout=None):
        captured.append({
            'url': req.full_url,
            'method': req.get_method(),
            'headers': dict(req.header_items()),
            'body': json.loads(req.data.decode('utf-8')),
            'timeout': timeout,
        })
        return FakeResp()

    monkeypatch.setattr(urllib.request, 'urlopen', fake_urlopen)

    db = FakeMailDB()
    res = ingest_postmark_inbound(db, _sample_payload(), apply=True)

    assert res['inserted'] is True
    assert res['forwarded'] is True
    assert len(captured) == 1
    call = captured[0]
    assert call['url'] == 'http://127.0.0.1:4100/v1/intake/mail'
    assert call['method'] == 'POST'
    assert call['timeout'] == 3
    assert call['headers'].get('Authorization') == 'Bearer secret-intake-key'
    assert call['headers'].get('Content-type') == 'application/json'
    assert call['body'] == {
        'providerThreadId': 'thr-123',
        'mailbox': 'reply+thr-123@inbound.rebattery.io',
        'fromAddress': 'buyer@example.com',
        'toAddresses': ['reply+thr-123@inbound.rebattery.io'],
        'subject': 'Re: 2022 Tesla Model 3 Battery',
        'bodyText': 'Yes, we are interested!',
        'rfcMessageId': '<rfc-001@buyer.example.com>',
        'gmailMessageId': None,
    }


def test_forwarding_is_fail_soft_on_network_error(monkeypatch):
    monkeypatch.setenv('REBATTERY_BACKEND_MAIL_INTAKE_URL', 'http://127.0.0.1:4100/v1/intake/mail')

    def failing_urlopen(req, timeout=None):
        raise OSError('connection refused')

    monkeypatch.setattr(urllib.request, 'urlopen', failing_urlopen)

    assert forward_inbound_to_backend({'providerThreadId': 't1', 'fromAddress': 'a@b.com', 'toAddresses': ['c@d.com'], 'bodyText': 'hi'}) is False


def test_verify_postmark_token_variants(monkeypatch):
    monkeypatch.delenv('POSTMARK_INBOUND_TOKEN', raising=False)
    assert verify_postmark_token('/mail/postmark-inbound', {}) is True

    monkeypatch.setenv('POSTMARK_INBOUND_TOKEN', 'tok-xyz')
    assert verify_postmark_token('/mail/postmark-inbound', {}) is False
    assert verify_postmark_token('/mail/postmark-inbound?token=tok-xyz', {}) is True
    assert verify_postmark_token('/mail/postmark-inbound', {'X-Postmark-Webhook-Token': 'tok-xyz'}) is True
    basic = base64.b64encode(b'postmark:tok-xyz').decode('ascii')
    assert verify_postmark_token('/mail/postmark-inbound', {'Authorization': f'Basic {basic}'}) is True
    wrong_basic = base64.b64encode(b'postmark:wrong').decode('ascii')
    assert verify_postmark_token('/mail/postmark-inbound', {'Authorization': f'Basic {wrong_basic}'}) is False
