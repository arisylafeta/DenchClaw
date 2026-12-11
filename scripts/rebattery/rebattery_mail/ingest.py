"""Idempotent Postmark webhook and reconciliation ingestion."""
import hashlib
import json
import logging
import os
import re
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from .core import Refused
from .crm_visibility import parse_email_addresses

logger = logging.getLogger(__name__)

TYPES = {'Delivery':'delivered','Delivered':'delivered','Bounce':'bounced','Bounced':'bounced','Open':'opened','Opened':'opened','Click':'clicked','LinkClicked':'clicked','SubscriptionChange':'unsubscribed','Suppressed':'suppressed','Sent':'sent'}
TIMESTAMPS = {'sent':'sent_at','delivered':'delivered_at','bounced':'bounced_at','opened':'opened_at','clicked':'clicked_at','replied':'replied_at'}


def forward_inbound_to_backend(record: dict) -> bool:
    """Opt-in, fail-soft forwarding of a newly ingested inbound message to rebattery-backend."""
    url = os.environ.get('REBATTERY_BACKEND_MAIL_INTAKE_URL', '').strip()
    if not url:
        return False
    payload = {
        'providerThreadId': record.get('providerThreadId'),
        'mailbox': record.get('mailbox'),
        'fromAddress': record.get('fromAddress'),
        'toAddresses': list(record.get('toAddresses') or []),
        'subject': record.get('subject'),
        'bodyText': record.get('bodyText') if record.get('bodyText') is not None else '',
        'rfcMessageId': record.get('rfcMessageId'),
        'gmailMessageId': record.get('gmailMessageId'),
    }
    headers = {'Content-Type': 'application/json'}
    intake_key = os.environ.get('MAIL_INTAKE_KEY', '').strip()
    if intake_key:
        headers['Authorization'] = f'Bearer {intake_key}'
    try:
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode('utf-8'),
            headers=headers,
            method='POST',
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            status = getattr(resp, 'status', 200)
            if 200 <= status < 300:
                return True
            logger.warning('rebattery-backend mail intake returned status %s', status)
            return False
    except Exception as exc:
        logger.warning('rebattery-backend mail intake forwarding failed: %s', exc)
        return False


def _clean_email(raw) -> str:
    if not raw:
        return ''
    text = str(raw).strip()
    if not text:
        return ''
    parsed = parse_email_addresses(text)
    addr = parsed[0][1] if parsed else text
    return addr.strip().lower()


def _extract_address_list(full_entries, fallback_header) -> list[str]:
    emails: list[str] = []
    seen: set[str] = set()
    if isinstance(full_entries, list) and full_entries:
        for entry in full_entries:
            raw = entry.get('Email') if isinstance(entry, dict) else str(entry or '')
            addr = _clean_email(raw)
            if addr and addr not in seen:
                seen.add(addr)
                emails.append(addr)
    if not emails and fallback_header:
        for _, raw in parse_email_addresses(fallback_header):
            addr = raw.strip().lower()
            if addr and addr not in seen:
                seen.add(addr)
                emails.append(addr)
    return emails


def _parse_inbound_headers(raw_headers) -> dict[str, str]:
    headers: dict[str, str] = {}
    if isinstance(raw_headers, list):
        for item in raw_headers:
            if not isinstance(item, dict):
                continue
            name = str(item.get('Name') or '').strip().lower()
            if not name:
                continue
            value = str(item.get('Value') or '').strip()
            if name not in headers or not headers[name]:
                headers[name] = value
    elif isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            name = str(k or '').strip().lower()
            if name:
                headers[name] = str(v or '').strip()
    return headers


def _parse_inbound_timestamp(payload: dict, headers: dict[str, str]) -> datetime:
    for candidate in (payload.get('Date'), headers.get('date')):
        if not candidate:
            continue
        text = str(candidate).strip()
        try:
            dt = parsedate_to_datetime(text)
            if dt is not None:
                return dt.replace(tzinfo=dt.tzinfo or timezone.utc).astimezone(timezone.utc)
        except (TypeError, ValueError):
            pass
        try:
            dt = datetime.fromisoformat(text.replace('Z', '+00:00'))
            return dt.replace(tzinfo=dt.tzinfo or timezone.utc).astimezone(timezone.utc)
        except ValueError:
            pass
    return datetime.now(timezone.utc)


def ingest_postmark_inbound(db, payload: dict, apply: bool = True) -> dict:
    """Ingest a Postmark Inbound webhook JSON payload into mail_thread and mail_message."""
    from_full = payload.get('FromFull') if isinstance(payload.get('FromFull'), dict) else {}
    raw_from = from_full.get('Email') or payload.get('From')
    from_email = _clean_email(raw_from) or None

    to_emails = _extract_address_list(payload.get('ToFull'), payload.get('To'))
    cc_emails = _extract_address_list(payload.get('CcFull'), payload.get('Cc'))
    subject = payload.get('Subject')
    body_text = (payload.get('StrippedTextReply') or '').strip() or (payload.get('TextBody') or '').strip()
    body_html = payload.get('HtmlBody') or None

    headers = _parse_inbound_headers(payload.get('Headers') or [])
    rfc_message_id = (headers.get('message-id') or (payload.get('MessageID') or '').strip() or None)
    in_reply_to = headers.get('in-reply-to') or None
    references = headers.get('references') or None
    mailbox_hash = (payload.get('MailboxHash') or '').strip()
    provider_message_id = ((payload.get('MessageID') or '').strip() or rfc_message_id)
    sent_at = _parse_inbound_timestamp(payload, headers)

    seed = provider_message_id or rfc_message_id or json.dumps(payload, sort_keys=True, default=str)
    message_id = 'postmark_in_' + hashlib.sha256(seed.encode('utf-8')).hexdigest()[:32]

    with db.cursor() as cur:
        # Deduplicate by provider_message_id or rfc_message_id.
        if provider_message_id or rfc_message_id:
            cur.execute(
                '''select m.id, m.thread_id, t.gmail_thread_id
                   from mail_message m
                   left join mail_thread t on t.id = m.thread_id
                   where (%s is not null and m.provider_message_id = %s)
                      or (%s is not null and m.rfc_message_id = %s)
                   limit 1''',
                (provider_message_id, provider_message_id, rfc_message_id, rfc_message_id),
            )
            existing = cur.fetchone()
            if existing:
                existing_msg_id, existing_thread_id, existing_gmail_thread_id = existing
                return {
                    'inserted': False,
                    'deduplicated': True,
                    'message_id': existing_msg_id,
                    'thread_id': existing_thread_id,
                    'provider_thread_id': existing_gmail_thread_id or existing_thread_id,
                }

        # Thread resolution:
        # 1. Existing mail_thread matching mailbox_hash (by id or gmail_thread_id)
        thread_id = None
        provider_thread_id = None
        if mailbox_hash:
            cur.execute(
                '''select id, gmail_thread_id from mail_thread
                   where id = %s or gmail_thread_id = %s
                   limit 1''',
                (mailbox_hash, mailbox_hash),
            )
            row = cur.fetchone()
            if row:
                thread_id = row[0]
                provider_thread_id = row[1] or row[0]

        # 2. Existing mail_message matching In-Reply-To or References
        if thread_id is None:
            ref_candidates: list[str] = []
            seen_refs: set[str] = set()
            if in_reply_to:
                token = in_reply_to.strip()
                if token and token not in seen_refs:
                    seen_refs.add(token)
                    ref_candidates.append(token)
            if references:
                for token in references.split():
                    token = token.strip()
                    if token and token not in seen_refs:
                        seen_refs.add(token)
                        ref_candidates.append(token)
            if ref_candidates:
                cur.execute(
                    '''select m.thread_id, t.gmail_thread_id
                       from mail_message m
                       left join mail_thread t on t.id = m.thread_id
                       where m.rfc_message_id = any(%s::text[])
                         and m.thread_id is not null
                       order by m.sent_at desc nulls last, m.id
                       limit 1''',
                    (ref_candidates,),
                )
                row = cur.fetchone()
                if row:
                    thread_id = row[0]
                    provider_thread_id = row[1] or row[0]

        # 3. Create a new mail_thread
        if thread_id is None:
            thread_id = mailbox_hash or ('postmark_thread_' + hashlib.sha256(seed.encode('utf-8')).hexdigest()[:32])
            provider_thread_id = thread_id
            if apply:
                cur.execute(
                    '''insert into mail_thread (id, subject, rfc_root_message_id, last_message_at, message_count, crm_visible)
                       values (%s, %s, %s, %s, 0, false)
                       on conflict (id) do nothing''',
                    (thread_id, subject, rfc_message_id, sent_at),
                )

        if not apply:
            return {
                'inserted': True,
                'deduplicated': False,
                'message_id': message_id,
                'thread_id': thread_id,
                'provider_thread_id': provider_thread_id,
                'forwarded': False,
            }

        preview = re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', body_text)).strip()[:500]
        personalization = {'provider_headers': headers}
        if mailbox_hash:
            personalization['postmark_mailbox_hash'] = mailbox_hash
        if payload.get('OriginalRecipient'):
            personalization['original_recipient'] = payload.get('OriginalRecipient')
        has_attachments = bool(payload.get('Attachments'))

        cur.execute(
            '''insert into mail_message (
                   id, direction, transport, purpose, thread_id,
                   subject, body_text, body_html, body_preview,
                   from_email, to_emails, cc_emails,
                   personalization, has_attachments, state,
                   provider_message_id, rfc_message_id, in_reply_to, rfc_references,
                   sent_at, last_synced_at
               ) values (
                   %s, 'inbound', 'postmark-transactional', NULL, %s,
                   %s, %s, %s, %s,
                   %s, %s, %s,
                   %s::jsonb, %s, 'received',
                   %s, %s, %s, %s,
                   %s, now()
               )''',
            (
                message_id,
                thread_id,
                subject,
                body_text,
                body_html,
                preview,
                from_email,
                to_emails,
                cc_emails,
                json.dumps(personalization),
                has_attachments,
                provider_message_id,
                rfc_message_id,
                in_reply_to,
                references,
                sent_at,
            ),
        )
        cur.execute(
            '''update mail_thread
               set last_message_at = greatest(coalesce(last_message_at, %s), %s),
                   message_count = message_count + 1,
                   subject = coalesce(subject, %s),
                   updated_at = now()
               where id = %s''',
            (sent_at, sent_at, subject, thread_id),
        )

    mailbox = (payload.get('OriginalRecipient') or (to_emails[0] if to_emails else None) or None)
    forwarded = forward_inbound_to_backend({
        'providerThreadId': provider_thread_id,
        'mailbox': mailbox,
        'fromAddress': from_email,
        'toAddresses': to_emails,
        'subject': subject,
        'bodyText': body_text,
        'rfcMessageId': rfc_message_id,
        'gmailMessageId': None,
    })
    return {
        'inserted': True,
        'deduplicated': False,
        'message_id': message_id,
        'thread_id': thread_id,
        'provider_thread_id': provider_thread_id,
        'forwarded': forwarded,
    }


def ingest_postmark_event(db, payload, apply=True):
    kind = TYPES.get(payload.get('RecordType') or payload.get('Type'))
    if not kind:
        raise Refused('unsupported_postmark_event', event_type=payload.get('RecordType') or payload.get('Type'))
    # A reactivation never restores consent and is not an unsubscribe event.
    if kind == 'unsubscribed' and payload.get('SuppressSending') is False:
        return {'inserted':False,'ignored':'reactivation'}
    at = next((payload[k] for k in ('DeliveredAt','BouncedAt','ReceivedAt','ChangedAt','OccurredAt','CreatedAt') if payload.get(k)), None)
    if not at:
        raise Refused('postmark_event_missing_timestamp')
    try:
        parsed_at = datetime.fromisoformat(str(at).replace('Z','+00:00'))
        canonical_at = parsed_at.replace(tzinfo=parsed_at.tzinfo or timezone.utc).astimezone(timezone.utc).isoformat()
    except ValueError as exc:
        raise Refused('postmark_event_invalid_timestamp') from exc
    provider_id = payload.get('MessageID')
    email = (payload.get('Recipient') or payload.get('EmailAddress') or '').strip().lower()
    with db.cursor() as cur:
        if provider_id:
            cur.execute('select id from mail_message where provider_message_id=%s',(provider_id,))
        elif kind in ('suppressed','unsubscribed') and email:
            cur.execute('select id from mail_message where lower(recipient_email)=%s or %s=any(to_emails) order by id',(email,email))
        else:
            raise Refused('postmark_event_missing_message_id')
        messages = cur.fetchall()
        inserted = 0
        event_ids = []
        for (message_id,) in messages:
            # Canonical keys unify webhook and outbound-details representations.
            details = payload.get('Details') or {}
            url = payload.get('OriginalLink') or payload.get('Link') or details.get('Link')
            event_identity = [message_id,kind,canonical_at,url]
            event_id = payload.get('provider_event_id') or hashlib.sha256(json.dumps(event_identity,sort_keys=True).encode()).hexdigest()
            if not apply:
                cur.execute("select 1 from mail_event where source='postmark' and provider_event_id=%s",(event_id,))
                if not cur.fetchone():
                    event_ids.append(event_id)
                    inserted += 1
                continue
            cur.execute('''insert into mail_event(message_id,type,source,provider_event_id,occurred_at,detail) values(%s,%s,'postmark',%s,%s,%s::jsonb) on conflict do nothing returning id''',(message_id,kind,event_id,at,json.dumps(payload,default=str)))
            fresh = cur.fetchone()
            if not fresh:
                continue
            inserted += 1
            event_ids.append(event_id)
            if kind in TIMESTAMPS:
                column = TIMESTAMPS[kind]
                cur.execute(f'update mail_message set {column}=least({column},%s::timestamptz),last_synced_at=now(),updated_at=now() where id=%s',(at,message_id))
            if kind=='clicked' and url:
                cur.execute('update mail_message_link set first_clicked_at=least(first_clicked_at,%s::timestamptz) where message_id=%s and destination_url=%s',(at,message_id,url))
        if apply and kind in ('suppressed','unsubscribed','bounced') and email:
            reason = payload.get('SuppressionReason') or payload.get('Type') or 'ManualSuppression'
            # Soft bounces are evidence, not permanent suppressions.
            suppress = kind in ('suppressed','unsubscribed') or payload.get('Inactive') is True or reason in ('HardBounce','SpamComplaint')
            if suppress:
                from .suppression import record_suppression
                record_suppression(db,email,reason,'postmark',payload.get('MessageStream'),canonical_at,payload)
                how = 'Postmark stream={}; reason={}; origin={}'.format(payload.get('MessageStream',''),reason,payload.get('Origin',''))
                cur.execute('''insert into crm_subscriptions(person_id,list,status,since,how) select id,'Supply update','Opted out',%s::timestamptz::date,%s from crm_people where lower(trim(email))=%s on conflict(person_id,list) do update set status='Opted out',since=excluded.since,how=excluded.how where (crm_subscriptions.status,crm_subscriptions.since,crm_subscriptions.how) is distinct from (excluded.status,excluded.since,excluded.how)''',(at,how,email))
                if reason in ('HardBounce','SpamComplaint'):
                    cur.execute('update crm_people set email_opted_out=true where lower(trim(email))=%s and not coalesce(email_opted_out,false)',(email,))
    return {'inserted':bool(inserted),'event_count':inserted,'provider_message_id':provider_id,'event_ids':event_ids}
