"""Prepare and preview exact outbound copy without submitting to providers."""
import html as html_lib
import json
import re
from uuid import uuid4
from .core import connection, dict_cursor, Refused, UsageError, PURPOSES
from . import policy
from .templating import render_message as _render_message
from .templating import compose, template_variables
from .digest import digest, load


# What a draft freezes about its sender; a send is refused when the identity has changed since.
_SNAPSHOT_KEYS = ('address', 'display_name', 'reply_to', 'gmail_account', 'postmark_stream')


def render_message(row, variables):
    try:
        return _render_message(row, variables)
    except Refused as exc:
        if exc.rule == 'unresolved_merge_token':
            raise Refused('literal_merge_token') from exc
        raise


def text_to_html(text):
    """Escaped HTML paragraphs for a plain-text body, so a text-only draft never ships a signature-only HTML part."""
    paragraphs = [chunk for chunk in re.split(r'\n\s*\n', text.strip()) if chunk.strip()]
    return ''.join('<div>' + html_lib.escape(chunk.strip(), quote=True).replace('\n', '<br>') + '</div><div><br></div>'
                   for chunk in paragraphs)


def gmail_html(body_html, signature_html=''):
    """Gmail's own compose markup: one dir=ltr wrapper, a div per line, blank-line divs, and the signature in gmail_signature.
    Gmail collapses unfamiliar structure (stacked <p> blocks plus a bare signature table) behind a "..." button."""
    body = re.sub(r'<p\b[^>]*>(.*?)</p>\s*', r'<div>\1</div><div><br></div>', (body_html or '').strip(), flags=re.S)
    sig = f'<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">{signature_html.strip()}</div>' if (signature_html or '').strip() else ''
    return f'<div dir="ltr">{body}{sig}</div>'


def reply_to_override(db, value, author):
    """A per-message Reply-To: a rebattery.io address whose base (without +tag) is an active Gmail-synced identity,
    so replies land in a mailbox we read. Returns the normalised address, or None when it is the identity default."""
    if not value:
        return None
    address = value.strip().lower()
    local, _, domain = address.rpartition('@')
    if not local or domain != 'rebattery.io' or not re.fullmatch(r'[a-z0-9._-]+(\+[a-z0-9._-]+)?', local):
        raise Refused('invalid_reply_to', reply_to=value)
    base = local.split('+', 1)[0] + '@' + domain
    with dict_cursor(db) as cur:
        cur.execute('select 1 from mail_identity where active and gmail_account is not null and lower(address)=%s', (base,))
        if not cur.fetchone():
            raise Refused('reply_to_mailbox_unknown', reply_to=value)
    return None if address == (author.get('reply_to') or author['address']).lower() else address


def prepare(db, identity_key, recipients, purpose='personal', template=None, variables=None,
            subject=None, body=None, html=None, thread=None, campaign=None, verification=None, transport=None, message_id=None,
            oneoff_blocks=None, allow_multiple_cta=False, cc=None, cc_thread=False, sign=False, reply_to=None):
    author, transport = policy.identity(db,identity_key,purpose,transport)
    reply_to = reply_to_override(db, reply_to, author)
    variables = variables or {}
    generated = None
    if sign and (template or oneoff_blocks is not None):
        raise Refused('sign_requires_plain_draft')
    # Plain drafts carry the identity's signature; an identity with auto_sign off signs only when the caller asks.
    signs = not template and oneoff_blocks is None and (author.get('auto_sign', True) or sign)
    if oneoff_blocks is not None:
        from .blocks import compose_blocks, oneoff_template
        if template or body is not None or html is not None:
            raise Refused('conflicting_oneoff_content')
        if not subject:
            raise Refused('missing_oneoff_subject')
        generated = compose_blocks(oneoff_blocks, identity_key, allow_multiple_cta)
        tpl = oneoff_template(generated, subject, identity_key, purpose)
        rendered = compose(tpl, variables, author, purpose, transport)
    elif template:
        with dict_cursor(db) as cur:
            cur.execute('select * from mail_template where name=%s order by version desc limit 1',(template,))
            tpl = cur.fetchone()
        if not tpl:
            raise Refused('template_not_found')
        rendered = compose(tpl, variables, author, purpose, transport)
        meta = tpl.get('meta') or {}
        if 'source_body_html' in meta:
            values = template_variables(tpl, variables)
            values.update(signature_html='', signature_text='', unsubscribe_html='', unsubscribe_text='', preview=variables.get('preview', ''))
            campaign_body = render_message({'html': meta['source_body_html'], 'text_body': meta['source_body_text']}, values)
    else:
        if subject is None or body is None:
            raise Refused('missing_variable', 'Provide a template or subject and body')
        rendered = render_message({'subject':subject,'html':html or '', 'text_body':body,'required_variables':[]},variables)
        if not rendered['html'].strip():
            rendered['html'] = text_to_html(rendered['text'])
    # The mailbox copy (BCC) is for a Gmail identity whose transactional mail leaves through Postmark (supply@), not for
    # a Postmark identity that can also send through Gmail (hello@).
    row = {'id':message_id or uuid4().hex,'direction':'outbound','state':'draft','identity_key':identity_key,
           'from_email':author['address'],'transport':transport,'purpose':purpose,'to_emails':sorted(set(e.strip().lower() for e in recipients)),
           'cc_emails':sorted(set(e.strip().lower() for e in (cc or []) if e.strip())),'bcc_emails':[author['address'].lower()] if transport == 'postmark-transactional' and author.get('gmail_account') and author.get('transactional_postmark_stream') else [],'recipient_email':recipients[0].strip().lower() if len(recipients)==1 else None,
           'subject':rendered['subject'],'body_text':rendered['text'] + ('\n\n'+author['signature_text'] if signs and author.get('signature_text') else ''),
           'body_html':(gmail_html(rendered['html'], (author.get('signature_html') or '') if signs else '') if not template and generated is None else rendered['html']),'thread_id':thread,'campaign_id':campaign,
           'personalization':{'variables':variables,'verification':verification or {},
                              'identity_snapshot':{key:author.get(key) for key in _SNAPSHOT_KEYS}},'links':[]}
    if reply_to:
        row['personalization']['reply_to'] = reply_to
    if campaign and signs:
        # The identity signature carries its own links (logo, website); campaign CTA tracking covers the body only.
        row['personalization']['body_link_scope'] = {'html': rendered['html'], 'text': rendered['text']}
    if generated is not None:
        row['personalization']['oneoff'] = {'warnings': generated['warnings'], 'variables_used': generated['variables_used']}
    if template and 'source_body_html' in (tpl.get('meta') or {}):
        row['personalization']['template_link_scope'] = campaign_body
    if not row['to_emails']:
        raise Refused('recipient_unverified')
    if thread:
        with dict_cursor(db) as cur:
            cur.execute("select * from mail_message where thread_id=%s and state in ('received','accepted') order by coalesce(sent_at,created_at) desc limit 1",(thread,))
            previous = cur.fetchone()
            if not previous:
                raise Refused('thread_not_found')
            row['in_reply_to'] = previous['rfc_message_id']
            row['rfc_references'] = ' '.join(filter(None,[previous['rfc_references'],previous['rfc_message_id']]))
            row['personalization']['reply_gmail_message_id'] = previous['gmail_message_id']
            # Guard: the person we reply to may have started a newer conversation elsewhere; say so instead of threading silently.
            cur.execute("""select thread_id, subject from mail_message where direction='inbound' and thread_id<>%s and lower(from_email)=any(%s)
                and coalesce(sent_at,created_at) > coalesce(%s,'-infinity') and coalesce(sent_at,created_at) > now() - interval '14 days'
                order by coalesce(sent_at,created_at) desc limit 1""",(thread,row['to_emails'],previous['sent_at'] or previous['created_at']))
            newer = cur.fetchone()
            if newer:
                oneoff = row['personalization'].setdefault('oneoff', {'warnings': [], 'variables_used': []})
                oneoff['warnings'] = [*oneoff.get('warnings', []), f"Newer email from this recipient in a different conversation: \"{newer['subject']}\" ({newer['thread_id']}). This reply is threaded under the older one; check it is the right conversation."]
    if cc_thread:
        if not thread:
            raise Refused('cc_thread_requires_thread')
        row['cc_emails'] = sorted(set(row['cc_emails']) | thread_participants(db,thread,author))
    row['cc_emails'] = [e for e in row['cc_emails'] if e not in row['to_emails']]
    if row['cc_emails'] and transport != 'gmail':
        raise Refused('cc_requires_gmail')
    policy.content(row)
    return row, author


def thread_participants(db, thread, author):
    """Everyone who sent or received mail in the thread, minus ReBattery's own mailboxes and the sender identity."""
    with dict_cursor(db) as cur:
        cur.execute("select address,reply_to,gmail_account from mail_identity")
        own = {str(v).strip().lower() for r in cur.fetchall() for v in r.values() if v}
        own.add(author['address'].lower())
        cur.execute("select from_email,to_emails,cc_emails from mail_message where thread_id=%s and state in ('received','accepted')",(thread,))
        found = set()
        for r in cur.fetchall():
            found.update(a for a in [r['from_email'],*(r['to_emails'] or []),*(r['cc_emails'] or [])] if a)
    return {a.strip().lower() for a in found} - own


def insert(db,row):
    columns = [k for k in row if k not in ('links','gmail_thread_id','created_at')]
    values = [json.dumps(row[k]) if k=='personalization' else row[k] for k in columns]
    with db.cursor() as cur:
        cur.execute('insert into mail_message ('+','.join(columns)+') values ('+','.join(['%s']*len(columns))+') on conflict do nothing', values)
        if cur.rowcount != 1:
            raise Refused('duplicate_idempotency_key',message_id=row['id'])
        for link in row.get('links',[]):
            cur.execute('insert into mail_message_link(id,message_id,cta_key,destination_url,listing_id) values (%s,%s,%s,%s,%s)',(uuid4().hex,row['id'],link['cta_key'],link['destination_url'],link.get('listing_id')))


def create(args):
    with connection(read_only=not args.apply) as db:
        from .blocks import read_blocks
        blocks = read_blocks(args.oneoff_blocks) if getattr(args, 'oneoff_blocks', None) is not None else None
        row, author = prepare(db,args.identity,args.to.split(','),args.purpose,args.template,json.loads(args.vars),args.subject,args.body,args.html,args.thread,args.campaign,json.loads(args.verification),args.transport,args.id,
                              oneoff_blocks=blocks, allow_multiple_cta=getattr(args, 'allow_multiple_cta', False),
                              cc=args.cc.split(',') if getattr(args,'cc',None) else None, cc_thread=getattr(args,'cc_thread',False),
                              sign=getattr(args,'sign',False), reply_to=getattr(args,'reply_to',None))
        exclusions = []
        for email in [*row['to_emails'],*row['cc_emails']]:
            try:
                policy.recipient(db,email,row['personalization']['verification'],campaign=bool(row.get('campaign_id')),purpose=row.get('purpose'))
            except Refused as exc:
                exclusions.append(exc.payload())
        if args.apply:
            insert(db,row)
    return {'message':row,'signature':{'text':author['signature_text'],'html':author['signature_html']},'recipients':row['to_emails'],'exclusions':exclusions,'sha256':digest([row]),'dry_run':not args.apply}


def preview(args):
    with connection(read_only=True) as db:
        campaign, rows = load(db,args.target)
        author,_ = policy.identity(db,rows[0]['identity_key'],rows[0]['purpose'],rows[0]['transport'])
        exclusions = []
        for row in rows:
            policy.content(row)
            for email in row['to_emails']:
                try:
                    policy.recipient(db,email,row['personalization'].get('verification',{}),campaign=bool(row.get('campaign_id')),purpose=row.get('purpose'))
                except Refused as exc:
                    exclusions.append(exc.payload())
    return {'subject_id':args.target,'messages':rows,'recipients':[e for r in rows for e in r['to_emails']], 'signature':{'text':author['signature_text'],'html':author['signature_html']},'exclusions':exclusions,'sha256':digest(rows),'dry_run':True}


def _strip_unsubscribe(text, html):
    text = re.sub(r'(?m)^Unsubscribe: \S+\n*', '', text or '')
    html = re.sub(r'\u00a0 \u25cf \u00a0<a href="[^"]*"[^>]*>Unsubscribe</a>', '', re.sub(r'<p[^>]*><a href="[^"]*"[^>]*>Unsubscribe</a></p>', '', html or ''))
    return text.replace(policy.UNSUBSCRIBE, ''), html.replace(policy.UNSUBSCRIBE, '')


_EMAIL = re.compile(r'^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$')


def _address_list(value):
    """Comma-separated addresses -> sorted unique lowercase list; an empty string clears the list."""
    found = sorted({a.strip().lower() for a in value.replace(';', ',').split(',') if a.strip()})
    if any(not _EMAIL.match(a) for a in found):
        raise Refused('invalid_recipient_address')
    return found


_SIGNATURE_DIV = '<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">'

def resign(text, html, old, new):
    """A plain draft's copy with the old identity's signature swapped for the new one's. Only an exact trailing
    signature is removed, so copy that merely mentions the sender is left alone."""
    text, html = (text or '').rstrip(), html or ''
    old_text = (old.get('signature_text') or '').strip()
    if old_text and text.endswith(old_text):
        text = text[:-len(old_text)].rstrip()
    if (new.get('signature_text') or '').strip():
        text += '\n\n' + new['signature_text']
    wrapped = html.startswith('<div dir="ltr">') and html.endswith('</div>')
    inner = html[len('<div dir="ltr">'):-len('</div>')] if wrapped else html
    old_html = (old.get('signature_html') or '').strip()
    if old_html and inner.endswith(_SIGNATURE_DIV + old_html + '</div>'):
        inner = inner[:-len(_SIGNATURE_DIV + old_html + '</div>')]
    new_html = (new.get('signature_html') or '').strip()
    return text, '<div dir="ltr">' + inner + (_SIGNATURE_DIV + new_html + '</div>' if new_html else '') + '</div>'


def change_identity(db, row, key):
    """Hand an unsent one-to-one Gmail draft to another identity of the same mailbox, signed as the new sender."""
    from . import drivers
    # Only a plain draft carries Gmail's compose wrapper; template and one-off block drafts keep the catalogue shell.
    if row.get('campaign_id') or not (row['body_html'] or '').startswith('<div dir="ltr">'):
        raise Refused('identity_fixed_on_template_draft')
    if row['transport'] != 'gmail':
        raise Refused('identity_change_requires_gmail')
    with dict_cursor(db) as cur:
        cur.execute('select * from mail_identity where key=%s', (row['identity_key'],))
        old = dict(cur.fetchone() or {})
    new, _ = policy.identity(db, key, row['purpose'], 'gmail')
    # The reply anchor is a message in the old sender's mailbox, so the draft cannot move to another mailbox.
    if (new['gmail_account'] or '').lower() != (old.get('gmail_account') or '').lower():
        raise Refused('identity_mailbox_mismatch', identity=key)
    drivers.require_send_as(new['gmail_account'], new['address'])
    text, html = resign(row['body_text'], row['body_html'], old, new)
    personalization = dict(row['personalization'] or {})
    personalization['identity_snapshot'] = {k: new.get(k) for k in _SNAPSHOT_KEYS}
    row.update(identity_key=key, from_email=new['address'], body_text=text, body_html=html, personalization=personalization)


def edit(args):
    """Change an unsent draft in place. Switching away from marketing drops the unsubscribe footer."""
    changes = {k: getattr(args, k) for k in ('purpose', 'subject', 'body', 'html', 'to', 'cc', 'bcc', 'identity') if getattr(args, k, None) is not None}
    if getattr(args, 'refresh_sender', False):
        changes['refresh_sender'] = True
    if not changes:
        raise UsageError('nothing_to_edit')
    if 'identity' in changes and ('body' in changes or 'html' in changes):
        raise UsageError('identity_change_keeps_copy', 'Change the sender and the copy in separate edits')
    if 'identity' in changes:
        # Gmail is asked before the draft row is locked, so a slow answer never holds up a save or a send of this draft.
        from . import drivers
        with connection(read_only=True) as db, dict_cursor(db) as cur:
            cur.execute('select address,gmail_account from mail_identity where key=%s and active', (changes['identity'],))
            target = cur.fetchone()
        if target and target['gmail_account']:
            drivers.require_send_as(target['gmail_account'], target['address'])
    with connection() as db:
        with dict_cursor(db) as cur:
            cur.execute("select * from mail_message where id=%s and state='draft' and idempotency_key is null for update", (args.target,))
            row = cur.fetchone()
            if not row:
                raise Refused('draft_not_editable', message_id=args.target)
            row = dict(row)
            # Copy written for one sender carries that sender's signature, so it must not land after the sender changed.
            if getattr(args, 'expect_identity', None) and args.expect_identity != row['identity_key']:
                raise Refused('draft_identity_changed', 'The sender changed while this edit was being made. Reload and try again.')
            if 'identity' in changes and changes['identity'] != row['identity_key']:
                change_identity(db, row, changes['identity'])
            elif changes.get('refresh_sender'):
                # Alex accepts the sender as it is now (its name or reply-to changed since the draft was written): the
                # snapshot the send is held to becomes today's, and the edit bumps the version, so it needs his ok again.
                current, _ = policy.identity(db, row['identity_key'], row['purpose'], row['transport'])
                personalization = dict(row['personalization'] or {})
                personalization['identity_snapshot'] = {k: current.get(k) for k in _SNAPSHOT_KEYS}
                row['personalization'] = personalization
            text, html = row['body_text'] or '', row['body_html'] or ''
            purpose = changes.get('purpose', row['purpose'])
            if purpose != row['purpose']:
                if purpose == 'marketing':
                    raise Refused('use_new_draft_for_marketing')
                policy.identity(db, row['identity_key'], purpose, row['transport'])
                if row['purpose'] == 'marketing':
                    text, html = _strip_unsubscribe(text, html)
            if 'body' in changes and 'html' not in changes and html:
                raise Refused('html_required_with_body', 'Pass --html too so both versions carry the new copy')
            text, html = changes.get('body', text), changes.get('html', html)
            row.update(purpose=purpose, subject=changes.get('subject', row['subject']), body_text=text, body_html=html)
            policy.content(row)
            if 'to' in changes:
                if row.get('campaign_id'):
                    raise Refused('recipient_fixed_on_campaign_draft')
                new_to = _address_list(changes['to'])
                if not new_to:
                    raise Refused('recipient_unverified', 'A draft needs at least one To address')
                for email in new_to:
                    policy.recipient(db, email, {}, None, campaign=False, purpose=row.get('purpose'))
                row['to_emails'], row['recipient_email'] = new_to, new_to[0]
            for key in ('cc', 'bcc'):
                if key in changes:
                    row[key + '_emails'] = _address_list(changes[key])
            row['cc_emails'] = [e for e in row['cc_emails'] if e not in row['to_emails']]
            row['bcc_emails'] = [e for e in row['bcc_emails'] if e not in row['to_emails'] and e not in row['cc_emails']]
            if (row['cc_emails'] or row['bcc_emails']) and row['transport'] != 'gmail' and ('cc' in changes or 'bcc' in changes):
                raise Refused('cc_requires_gmail')
            for email in [e for k in ('cc', 'bcc') if k in changes for e in row[k + '_emails']]:
                policy.recipient(db, email, {}, None, campaign=False, purpose=row.get('purpose'))
            cur.execute('update mail_message set identity_key=%s,from_email=%s,personalization=%s,purpose=%s,subject=%s,body_text=%s,body_html=%s,to_emails=%s,recipient_email=%s,cc_emails=%s,bcc_emails=%s,updated_at=now() where id=%s',
                        (row['identity_key'], row['from_email'], json.dumps(row['personalization']), row['purpose'], row['subject'], row['body_text'], row['body_html'], row['to_emails'], row['recipient_email'], row['cc_emails'], row['bcc_emails'], args.target))
    with connection(read_only=True) as db:
        _, rows = load(db, args.target)
    return {'message': rows[0], 'sha256': digest(rows)}


def content_flags(parser):
    parser.add_argument('--identity',required=True)
    parser.add_argument('--purpose',choices=PURPOSES,default='personal')
    parser.add_argument('--transport',choices=('gmail','postmark-broadcast','postmark-transactional'))
    parser.add_argument('--template')
    parser.add_argument('--vars',default='{}')
    parser.add_argument('--subject')
    parser.add_argument('--body')
    parser.add_argument('--html')
    parser.add_argument('--verification',default='{}',help='JSON address to ZeroBounce result mapping; only valid results are eligible')
    parser.add_argument('--reply-to',help='Reply-To for this draft or campaign: a rebattery.io address, +tag allowed (supply+dismantlers@rebattery.io); its base must be a Gmail-synced identity')


def register(subparsers):
    parser = subparsers.add_parser('draft')
    content_flags(parser)
    parser.add_argument('--oneoff-blocks', help='Semantic block JSON or @file; uses the catalogue shell and policy-owned signature')
    parser.add_argument('--allow-multiple-cta', action='store_true')
    parser.add_argument('--to',required=True)
    parser.add_argument('--id')
    parser.add_argument('--thread')
    parser.add_argument('--cc', help='Comma-separated CC addresses (gmail transport only)')
    parser.add_argument('--cc-thread', action='store_true', help='CC everyone already on --thread (senders, To and CC), except ReBattery mailboxes and the To recipients')
    parser.add_argument('--campaign')
    parser.add_argument('--sign', action='store_true', help='Add the signature of an identity that does not sign by default (supply, buy); plain drafts only')
    parser.add_argument('--apply',action='store_true')
    parser.set_defaults(handler=create)
    parser = subparsers.add_parser('edit')
    parser.add_argument('target')
    parser.add_argument('--purpose', choices=PURPOSES)
    parser.add_argument('--subject')
    parser.add_argument('--body')
    parser.add_argument('--html')
    parser.add_argument('--to', help='Replace the To list (comma-separated; at least one address)')
    parser.add_argument('--cc', help='Replace the CC list (comma-separated; empty clears it)')
    parser.add_argument('--bcc', help='Replace the BCC list (comma-separated; empty clears it)')
    parser.add_argument('--identity', help='Send as another identity of the same Gmail mailbox; the signature follows the sender')
    parser.add_argument('--expect-identity', help='Refuse the edit unless the draft still has this identity')
    parser.add_argument('--refresh-sender', action='store_true', help="Accept the sender's details as they are now (after its name or reply-to changed)")
    parser.set_defaults(handler=edit)
    parser = subparsers.add_parser('preview')
    parser.add_argument('target')
    parser.set_defaults(handler=preview)
