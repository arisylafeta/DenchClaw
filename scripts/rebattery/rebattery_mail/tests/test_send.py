import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timedelta,timezone
from types import SimpleNamespace as NS
from uuid import uuid4
from unittest.mock import patch
import pytest
from rebattery_mail import draft,campaign,send,policy,followup
from rebattery_mail.core import connection,dict_cursor,Refused,UnknownOutcome,run
from rebattery_mail.digest import digest,load
from rebattery_mail.drivers import GmailSendDriver,PostmarkSendDriver,stream_suppressions,sync_suppressions


class Fake:
    def __init__(self):
        self.calls=[]
        self.suppressions={}
        self.failure=None
    def preflight(self,identity,message):
        return self.suppressions
    def refresh_replies(self,identity,message):
        return None
    def send(self,identity,message):
        self.calls.append(message['id'])
        if self.failure:
            raise self.failure
        return {'provider_message_id':'fake-'+message['id']}
    def recover(self,identity,message):
        return {'provider_message_id':'fake-'+message['id']} if message['id'] in self.calls else None


@pytest.fixture(autouse=True)
def fake_execution_gate(monkeypatch):
    # Tests inject fake providers; never enable the environment's real-send gate.
    monkeypatch.setattr(send,'live_gate',lambda: None,raising=False)


@pytest.fixture
def env(db_after_cutover):
    prefix='send_'+uuid4().hex
    with connection() as db,db.cursor() as cur:
        for i in range(3):
            cur.execute("insert into crm_people(id,full_name,email,first_name) values (%s,'Synthetic',%s,'Buyer')",(prefix+str(i),prefix+str(i)+'@example.test'))
    yield prefix
    with connection() as db,db.cursor() as cur:
        cur.execute('delete from mail_approval where subject_id like %s',(prefix+'%',))
        cur.execute('delete from mail_followup where id like %s',(prefix+'%',))
        cur.execute('delete from mail_message_link where message_id in (select id from mail_message where campaign_id like %s or id like %s)',(prefix+'%',prefix+'%'))
        cur.execute('delete from mail_message where campaign_id like %s or id like %s',(prefix+'%',prefix+'%'))
        cur.execute('delete from campaigns where id like %s',(prefix+'%',))
        cur.execute('delete from mail_thread where id like %s',(prefix+'%',))
        cur.execute('delete from crm_people where id like %s',(prefix+'%',))


def one(prefix,thread=None):
    email=prefix+'0@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification={email:{'status':'valid','sub_status':'role_based'}},message_id=prefix+'message',thread=thread)
        draft.insert(db,row)
    return row


def approved(target,scope='full'):
    with connection(read_only=True) as db:
        _,rows=load(db,target)
    sha=digest(rows)
    send.approve(NS(target=target,sha256=sha,approved_by='Ari',expires_at=None,scope=scope,apply=True))
    return sha


def frozen(prefix,**content):
    args=NS(identity='alex',purpose='personal',transport=None,template=None,vars='{}',subject='Hello {{name}}',body='Synthetic',html='',verification=__import__('json').dumps({prefix+str(i)+'@example.test':{'status':'valid'} for i in range(3)}),id=prefix+'campaign',name='Synthetic',person_ids=','.join(prefix+str(i) for i in range(3)),cohort_sql=None,links='[]',personalization='{"name":"first_name"}',listing_id=None,auction_url=None,type='correspondence',apply=True)
    vars(args).update(content)
    campaign.create(args)
    campaign.freeze(NS(target=args.id,apply=True),Fake())
    return args.id,approved(args.id)


def state(target):
    with connection(read_only=True) as db:
        return load(db,target)[1][0]['state']


def test_live_cohort_select_function_cannot_write(env, tmp_path):
    """Retain live CLI's transaction-level guard, not just the SELECT prefix check."""
    import psycopg2
    sql_file = tmp_path / 'cohort.sql'
    with connection() as db, db.cursor() as cur:
        cur.execute("""create function mail_test_writable_cohort() returns text language plpgsql as $$
          begin update crm_people set first_name='Changed' where id=current_setting('mail.test_person',true);
          return 'unused'; end $$""")
    sql_file.write_text('select mail_test_writable_cohort() as person_id')
    try:
        with connection() as db:
            with pytest.raises(psycopg2.errors.ReadOnlySqlTransaction):
                campaign.cohort(db, {'person_ids': None, 'cohort_sql': str(sql_file)})
        with connection(read_only=True) as db, db.cursor() as cur:
            cur.execute('select first_name from crm_people where id=%s', (env+'0',))
            assert cur.fetchone()[0] == 'Buyer'
    finally:
        with connection() as db, db.cursor() as cur:
            cur.execute('drop function mail_test_writable_cohort()')


def test_exact_message_approval_duplicate_and_role_address(env):
    row=one(env)
    with pytest.raises(Refused,match='approval_missing'):
        send.execute(NS(target=row['id'],apply=True),Fake())
    approved(row['id'])
    fake=Fake()
    assert send.execute(NS(target=row['id'],apply=True),fake)['results'][0]['state']=='accepted'
    with pytest.raises(Refused,match='duplicate_idempotency_key'):
        send.execute(NS(target=row['id'],apply=True),fake)
    assert len(fake.calls)==1


def test_pilot_and_separate_remainder(env):
    target,sha=frozen(env)
    fake=Fake()
    result=send.launch(NS(target=target,approved_sha256=sha,max_recipients=1,apply=True),fake)
    assert result['next_gate']=='pilot_review' and len(fake.calls)==1
    with pytest.raises(Refused) as refusal:
        send.launch(NS(target=target,approved_sha256=sha,max_recipients=None,apply=True),fake)
    assert refusal.value.rule=='approval_stale'
    approved(target,scope='full')
    with connection(read_only=True) as db:
        assert send.approval_row(db,target)['recipient_count']==2
    send.launch(NS(target=target,approved_sha256=sha,max_recipients=None,apply=True),fake)
    assert len(fake.calls)==3 and len(set(fake.calls))==3


def test_unknown_exit_four_and_never_retry(env,capsys):
    row=one(env);approved(row['id'])
    fake=Fake();fake.failure=UnknownOutcome('lost_receipt')
    args=NS(target=row['id'],apply=True)
    assert run(lambda a:send.execute(a,fake),args)==4
    assert state(row['id'])=='unknown'
    with pytest.raises(Refused,match='audience_has_sending_or_unknown'):
        send.execute(args,fake)
    assert len(fake.calls)==1
    assert send.recover(NS(target=row['id'],apply=True),fake)['results'][0]['state']=='found'
    assert state(row['id'])=='accepted'


def test_accepted_write_failure(env):
    row=one(env);approved(row['id'])
    with patch.object(send,'record_acceptance',side_effect=RuntimeError('synthetic write fault')):
        with pytest.raises(UnknownOutcome,match='accepted_write_failed'):
            send.execute(NS(target=row['id'],apply=True),Fake())
    assert state(row['id'])=='unknown'
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute("select count(*) from mail_event where message_id=%s and type='accepted_write_failed'",(row['id'],))
        assert cur.fetchone()[0]==1


def test_concurrent_launch_claims_once(env):
    target,sha=frozen(env)
    entered=threading.Event();release=threading.Event()
    class Blocking(Fake):
        def send(self,identity,message):
            entered.set();assert release.wait(5)
            return super().send(identity,message)
    fake=Blocking();args=NS(target=target,approved_sha256=sha,max_recipients=1,apply=True)
    with ThreadPoolExecutor(2) as pool:
        first=pool.submit(send.launch,args,fake)
        assert entered.wait(5)
        try:
            with pytest.raises(Refused,match='audience_has_sending_or_unknown'):
                send.launch(args,fake)
        finally:
            release.set()
        first.result()
    assert len(fake.calls)==1


@pytest.mark.parametrize('status',['sending','unknown'])
def test_campaign_uncertain_blocks_every_row(env,status):
    target,sha=frozen(env)
    with connection() as db,db.cursor() as cur:
        cur.execute('update mail_message set state=%s where id=(select id from mail_message where campaign_id=%s limit 1)',(status,target))
    with pytest.raises(Refused,match='audience_has_sending_or_unknown'):
        send.launch(NS(target=target,approved_sha256=sha,max_recipients=1,apply=True),Fake())


def test_suppression_added_after_claim(env):
    row=one(env);approved(row['id'])
    class NewSuppression(Fake):
        n=0
        def preflight(self,identity,message):
            self.n+=1
            return {} if self.n==1 else {row['recipient_email']:{'SuppressionReason':'HardBounce'}}
    fake=NewSuppression()
    with pytest.raises(Refused,match='recipient_suppressed'):
        send.execute(NS(target=row['id'],apply=True),fake)
    assert not fake.calls and state(row['id'])=='failed'


@pytest.mark.parametrize('rule,change',[('approval_digest_mismatch',{'sha256':'wrong'}),('approval_count_mismatch',{'recipient_count':2}),('approval_identity_mismatch',{'identity_key':'ari'}),('approval_revoked',{'revoked_at':datetime.now(timezone.utc)}),('approval_expired',{'expires_at':datetime.now(timezone.utc)-timedelta(seconds=1)}),('approval_stale',{'approved_at':datetime.now(timezone.utc)-timedelta(days=1)})])
def test_approval_rules(rule,change):
    now=datetime.now(timezone.utc)
    row={'sha256':'exact','recipient_count':1,'identity_key':'alex','approved_at':now,**change}
    with pytest.raises(Refused,match=rule):
        policy.approval(row,'exact',1,'alex',now-timedelta(seconds=1))


@pytest.mark.parametrize('name',['',' ','agent','CLAUDE','mailvin','hermes','auto','self','Ari agent'])
def test_named_human_only(name):
    with pytest.raises(Refused):policy.human(name)


def test_wrong_digest_and_changed_recipients(env):
    target,sha=frozen(env)
    with pytest.raises(Refused,match='approval_digest_mismatch'):
        send.approve(NS(target=target,sha256='wrong',approved_by='Ari',expires_at=None,apply=True))
    with connection() as db,db.cursor() as cur:
        cur.execute('update campaigns set audience_size=4 where id=%s',(target,))
    with pytest.raises(Refused,match='approval_stale'):
        send.approve(NS(target=target,sha256=sha,approved_by='Ari',expires_at=None,apply=True))


@pytest.mark.parametrize('transport',['gmail','postmark-broadcast'])
def test_marketing_requires_unsubscribe(transport):
    with pytest.raises(Refused,match='marketing_requires_unsubscribe'):
        policy.content({'purpose':'marketing','transport':transport,'body_text':'Promotion','body_html':'Promotion'})


def test_missing_variables_literal_tokens_purpose(env):
    with connection(read_only=True) as db:
        with pytest.raises(Refused,match='missing_variable'):
            draft.prepare(db,'alex',['info@example.test'],subject='{{name}}',body='Hi')
        with pytest.raises(Refused,match='literal_merge_token'):
            draft.prepare(db,'alex',['info@example.test'],subject='Hi',body='{{ bad token }}')
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set allowed_purposes=array['personal'] where key='alex'")
        try:
            with pytest.raises(Refused,match='purpose_not_allowed_for_identity'):
                policy.identity(db,'alex','marketing')
        finally:
            cur.execute("update mail_identity set allowed_purposes=array['personal','marketing','transactional'] where key='alex'")


@pytest.mark.parametrize('kind,rule',[('optout','recipient_opted_out'),('bounce','recipient_bounced'),('suppressed','recipient_suppressed'),('invalid','recipient_unverified'),('unknown','recipient_unverified')])
def test_recipient_rules(env,kind,rule):
    row=one(env);email=row['recipient_email']
    with connection() as db,db.cursor() as cur:
        if kind=='optout':cur.execute('update crm_people set email_opted_out=true where id=%s',(env+'0',))
        if kind in ('bounce','suppressed'):cur.execute("insert into mail_event(message_id,type,source,occurred_at) values (%s,%s,'cli',now())",(row['id'],'bounced' if kind=='bounce' else kind))
    with connection(read_only=True) as db:
        with pytest.raises(Refused,match=rule):policy.recipient(db,email,{email:{'status':kind if kind in ('invalid','unknown') else 'valid'}})


def test_followup_reply_pauses(env):
    with connection() as db,db.cursor() as cur:
        cur.execute('insert into mail_thread(id) values (%s)',(env+'thread',))
    row=one(env)
    with connection() as db,db.cursor() as cur:
        cur.execute('update mail_message set thread_id=%s where id=%s',(env+'thread',row['id']))
        cur.execute("insert into mail_followup(id,message_id,thread_id,identity_key,due_at,origin) values (%s,%s,%s,'alex',now(),'commitment')",(env+'follow',row['id'],env+'thread'))
        cur.execute("insert into mail_message(id,direction,transport,thread_id,state,from_email) values (%s,'inbound','gmail',%s,'received',%s)",(env+'reply',env+'thread',row['recipient_email']))
    with pytest.raises(Refused,match='thread_has_reply'):
        followup.manage(NS(action='draft',target=env+'follow',apply=True,template=None,vars='{}',subject=None,body='Chase',html=None),Fake())
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute('select state,paused_reason from mail_followup where id=%s',(env+'follow',))
        assert cur.fetchone()==('paused','thread_has_reply')


def test_dry_run_has_no_claim_or_approval(env):
    row=one(env)
    args=NS(target=row['id'],sha256=digest([row]),approved_by='Ari',expires_at=None,apply=False)
    send.approve(args)
    with connection(read_only=True) as db:
        assert send.approval_row(db,row['id']) is None
    approved(row['id'])
    assert send.execute(NS(target=row['id'],apply=False),Fake())['dry_run']
    assert state(row['id'])=='draft'


def test_tracked_links_and_optional_auction():
    row={'body_html':'<a href="https://www.rebattery.io/stock">Stock</a>','body_text':'https://www.rebattery.io/stock'}
    campaign.validate_links(row,[{'key':'stock','url':'https://www.rebattery.io/stock'}])
    with pytest.raises(Refused,match='tracked_link_parity'):campaign.validate_links(row,[])
    with pytest.raises(Refused,match='unapproved_destination_host'):campaign.validate_links(row,[{'key':'bad','url':'https://evil.test/a'}])


def test_incomplete_suppression_fails_closed():
    for dump in ({},{'Suppressions':[{}]}):
        def client(path):
            return dump if path.endswith('/dump') else {'MessageStreamType':'Broadcasts','SubscriptionManagementConfiguration':{'UnsubscribeHandlingType':'Postmark'}}
        with pytest.raises(Exception,match='incomplete_suppression'):stream_suppressions('broadcast',client)


def test_suppression_mapping_idempotence_and_absence_never_restores(env):
    def client(path):
        if not path.endswith('/dump'):
            return {'MessageStreamType':'Broadcasts','SubscriptionManagementConfiguration':{'UnsubscribeHandlingType':'Postmark'}}
        return {'Suppressions':[{'EmailAddress':env+str(i)+'@example.test','SuppressionReason':reason,'Origin':'Recipient','CreatedAt':'2026-10-01T23:30:00-05:00'} for i,reason in enumerate(('ManualSuppression','SpamComplaint','HardBounce'))]}
    suppressions=stream_suppressions('broadcast',client)
    assert len(sync_suppressions('broadcast',suppressions,False))==3
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute('select count(*) from crm_subscriptions where person_id like %s',(env+'%',))
        assert cur.fetchone()[0]==0
    for _ in range(2):
        sync_suppressions('broadcast',suppressions,True)
    sync_suppressions('broadcast',{},True)
    with connection(read_only=True) as db,dict_cursor(db) as cur:
        cur.execute('select p.id,p.email_opted_out,s.status,s.since,s.how from crm_people p join crm_subscriptions s on s.person_id=p.id where p.id like %s order by p.id',(env+'%',))
        rows=cur.fetchall()
        assert len(rows)==3
        assert [bool(r['email_opted_out']) for r in rows]==[False,True,True]
        assert all(r['status']=='Opted out' and str(r['since'])=='2026-10-01' and 'origin=Recipient' in r['how'] for r in rows)


def test_duplicate_draft_request_is_named_refusal(env):
    row=one(env)
    with connection() as db:
        with pytest.raises(Refused,match='duplicate_idempotency_key'):
            draft.insert(db,row)


def test_a_newsletter_setting_on_the_sender_does_not_block_a_gmail_email(env):
    # 3 Dec 2026: a Postmark broadcast stream was added to alex@; every Gmail draft written before then was refused.
    row=one(env);approved(row['id'])
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set postmark_stream='broadcast' where key='alex'")
    try:
        fake=Fake()
        send.execute(NS(target=row['id'],apply=True),fake)
        assert fake.calls
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set postmark_stream=null where key='alex'")


def test_check_says_ready_or_names_the_problem_without_sending(env):
    row=one(env)
    assert send.readiness(NS(target=row['id']))=={'target':row['id'],'ready':True,'problems':[]}
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set display_name='Someone Else' where key='alex'")
    try:
        out=send.readiness(NS(target=row['id']))
        assert not out['ready'] and out['problems'][0]['refused']=='approval_identity_mismatch' and out['problems'][0]['changed']==['display_name']
        with connection() as db,db.cursor() as cur:
            cur.execute("select state from mail_message where id=%s",(row['id'],))
            assert cur.fetchone()[0]=='draft'  # nothing claimed
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set display_name='Alex' where key='alex'")


def test_refresh_sender_accepts_a_changed_sender_and_needs_a_new_ok(env):
    row=one(env)
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set display_name='Alex Polglase' where key='alex'")
    try:
        assert not send.readiness(NS(target=row['id']))['ready']
        before=row['updated_at'] if 'updated_at' in row else None
        draft.edit(NS(target=row['id'],refresh_sender=True,purpose=None,subject=None,body=None,html=None,to=None,cc=None,bcc=None,identity=None,expect_identity=None))
        assert send.readiness(NS(target=row['id']))['ready']
        with connection() as db,db.cursor() as cur:
            cur.execute("select personalization->'identity_snapshot'->>'display_name', updated_at from mail_message where id=%s",(row['id'],))
            name,updated=cur.fetchone()
        assert name=='Alex Polglase' and (before is None or updated>before)
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set display_name='Alex' where key='alex'")


def test_sender_changes_compare_only_what_the_transport_shows():
    snap={'address':'alex@rebattery.io','display_name':'Alex','reply_to':None,'gmail_account':'alex@rebattery.io','postmark_stream':None}
    now={**snap,'postmark_stream':'broadcast'}
    assert policy.sender_changes(snap,now,'gmail')==[]
    assert policy.sender_changes(snap,now,'postmark-broadcast')==['postmark_stream']
    assert policy.sender_changes(snap,{**snap,'display_name':'Alex P'},'gmail')==['display_name']
    assert policy.sender_changes({'address':'alex@rebattery.io'},now,'gmail')==[]  # a narrower snapshot is held to what it has


def test_identity_snapshot_change_blocks_before_submission(env):
    row=one(env);approved(row['id'])
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set reply_to='synthetic@example.test' where key='alex'")
    try:
        fake=Fake()
        with pytest.raises(Refused,match='approval_identity_mismatch'):
            send.execute(NS(target=row['id'],apply=True),fake)
        assert not fake.calls
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set reply_to=null where key='alex'")


def test_definite_provider_failure_is_failed(env):
    from rebattery_mail.core import ProviderError
    row=one(env);approved(row['id'])
    fake=Fake();fake.failure=ProviderError('postmark_rejected')
    with pytest.raises(ProviderError,match='postmark_rejected'):
        send.execute(NS(target=row['id'],apply=True),fake)
    assert state(row['id'])=='failed'


def test_no_send_flag_blocks_gmail_before_refresh():
    with pytest.raises(Refused,match='live_send_disabled'):
        GmailSendDriver(gmail_no_send=True).preflight({}, {})


def test_stream_type_and_missing_unsubscribe_configuration():
    def client(path):
        return {'MessageStreamType':'Transactional'}
    with pytest.raises(Refused,match='postmark_stream_type_mismatch'):
        PostmarkSendDriver(client).preflight({'postmark_stream':'custom'}, {'purpose':'marketing'})


def test_duplicate_claim_is_atomic(env):
    row=one(env)
    send.claim(row)
    with pytest.raises(Refused,match='duplicate_idempotency_key'):
        send.claim(row)


def test_freeze_dry_run_and_exclusions(env):
    import json
    target,_=frozen(env)
    with connection() as db,db.cursor() as cur:
        cur.execute('delete from mail_approval where subject_id=%s',(target,))
        cur.execute('delete from mail_message where campaign_id=%s',(target,))
        cur.execute("update campaigns set mail_state='draft',frozen_at=null where id=%s",(target,))
        cur.execute('select notes from campaigns where id=%s',(target,))
        notes=json.loads(cur.fetchone()[0])
        notes['mail_config']['verification'][env+'1@example.test']={'status':'invalid','sub_status':'mailbox_not_found'}
        notes['mail_config']['verification'][env+'2@example.test']={'status':'unknown','sub_status':'greylisted'}
        cur.execute('update campaigns set notes=%s where id=%s',(json.dumps(notes),target))
    result=campaign.freeze(NS(target=target,apply=False),Fake())
    assert len(result['messages'])==1
    assert {e['verification_status'] for e in result['exclusions']}=={'invalid','unknown'}
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute('select count(*) from mail_message where campaign_id=%s',(target,))
        assert cur.fetchone()[0]==0
        cur.execute('select mail_state from campaigns where id=%s',(target,))
        assert cur.fetchone()[0]=='draft'


def test_cohort_sql_rejects_mutation(env,tmp_path):
    path=tmp_path/'cohort.sql'
    path.write_text("delete from crm_people returning id as person_id")
    with connection(read_only=True) as db:
        with pytest.raises(Refused,match='cohort_requires_read_only_select'):
            campaign.cohort(db,{'cohort_sql':str(path)})


def test_threaded_draft_binds_rfc_headers_and_gmail_anchor(env):
    with connection() as db,db.cursor() as cur:
        cur.execute('insert into mail_thread(id,gmail_thread_id) values (%s,%s)',(env+'thread','gmail-thread'))
        cur.execute("""insert into mail_message(id,direction,transport,thread_id,state,from_email,gmail_message_id,rfc_message_id,rfc_references)
            values (%s,'inbound','gmail',%s,'received',%s,'gmail-anchor','<anchor@example.test>','<root@example.test>')""",(env+'inbound',env+'thread',env+'0@example.test'))
        row,_=draft.prepare(db,'alex',[env+'0@example.test'],subject='Re: Synthetic',body='Reply',thread=env+'thread',message_id=env+'reply-draft')
        assert row['in_reply_to']=='<anchor@example.test>'
        assert row['rfc_references']=='<root@example.test> <anchor@example.test>'
        assert row['personalization']['reply_gmail_message_id']=='gmail-anchor'
    calls=[]
    def runner(args,**kwargs):
        calls.append(args)
        return NS(returncode=0,stdout='{"id":"fake-gmail-receipt"}')
    row['gmail_thread_id']='gmail-thread'
    with patch('rebattery_mail.drivers.live_gate'):
        receipt=GmailSendDriver(runner).send({'gmail_account':'alex@rebattery.io','address':'alex@rebattery.io'},row)
    assert receipt['gmail_message_id']=='fake-gmail-receipt'
    assert calls[0][calls[0].index('--reply-to-message-id')+1]=='gmail-anchor'
    assert '--thread-id' not in calls[0]  # gog rejects both flags together; the anchor already implies the thread


def test_review_1_pilot_scope_requires_cap(env):
    target,sha=frozen(env)
    approved(target,scope='pilot')
    fake=Fake()
    with pytest.raises(Refused,match='pilot_cap_required'):
        send.launch(NS(target=target,approved_sha256=sha,max_recipients=None,apply=True),fake)
    assert fake.calls==[]


@pytest.mark.parametrize('mutation,rule',[
    ("expires_at=now()-interval '1 second'",'approval_expired'),
    ("revoked_at=now()",'approval_revoked'),
    ("sha256='tampered'",'approval_digest_mismatch'),
    ("recipient_count=9",'approval_count_mismatch'),
    ("identity_key='ari'",'approval_identity_mismatch')])
def test_review_2_revalidate_after_postclaim_preflight(env,mutation,rule):
    row=one(env);approved(row['id'])
    class ChangesApproval(Fake):
        n=0
        def preflight(self,identity,message):
            self.n+=1
            if self.n==2:
                with connection() as db,db.cursor() as cur:
                    cur.execute('update mail_approval set '+mutation+' where subject_id=%s',(row['id'],))
            return {}
    fake=ChangesApproval()
    with pytest.raises(Refused,match=rule):
        send.execute(NS(target=row['id'],apply=True),fake)
    assert fake.calls==[] and state(row['id'])=='failed'


def test_review_3_campaign_member_cannot_bypass_flow(env):
    target,_=frozen(env)
    with connection(read_only=True) as db:
        member=load(db,target)[1][0]
    with pytest.raises(Refused,match='campaign_member_requires_campaign_flow'):
        approved(member['id'])
    with pytest.raises(Refused,match='campaign_member_requires_campaign_flow'):
        send.execute(NS(target=member['id'],apply=True),Fake())


def test_review_4_link_digest_survives_database_order(env):
    row=one(env)
    links=[{'cta_key':'z','destination_url':'https://www.rebattery.io/z','listing_id':None},
           {'cta_key':'a','destination_url':'https://www.rebattery.io/a','listing_id':None}]
    row['links']=links
    with connection() as db,db.cursor() as cur:
        for link in links:
            cur.execute('insert into mail_message_link(id,message_id,cta_key,destination_url) values (%s,%s,%s,%s)',(uuid4().hex,row['id'],link['cta_key'],link['destination_url']))
    with connection(read_only=True) as db:
        assert digest([row])==digest(load(db,row['id'])[1])


def followup_for(prefix,row):
    with connection() as db,db.cursor() as cur:
        cur.execute("insert into mail_followup(id,message_id,identity_key,due_at,origin) values (%s,%s,'alex',now(),'commitment')",(prefix+'follow',row['id']))
    return NS(action='draft',target=prefix+'follow',apply=True,template=None,vars='{}',subject=None,body='Synthetic chase',html=None)


def test_review_6_followup_refresh_holds_no_row_lock(env):
    row=one(env)
    args=followup_for(env,row)
    class ReplyRefresh(Fake):
        def refresh_replies(self,identity,message):
            with connection() as db,db.cursor() as cur:
                cur.execute("set local lock_timeout='100ms'")
                cur.execute("update mail_followup set state='paused',paused_reason='thread_has_reply' where id=%s",(args.target,))
        def preflight(self,identity,message):
            self.refresh_replies(identity,message)
            return {}
    with pytest.raises(Refused,match='thread_has_reply'):
        followup.manage(args,ReplyRefresh())


@pytest.mark.parametrize('transport',['gmail','postmark-transactional'])
def test_review_7_shared_refresh_without_thread(env,transport):
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set postmark_stream='outbound' where key='alex'")
    try:
        with connection() as db:
            email=env+'0@example.test'
            row,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hi',transport=transport,verification={email:{'status':'valid'}},message_id=env+'message')
            draft.insert(db,row)
        approved(row['id'])
        class FindsReply(Fake):
            def refresh_replies(self,identity,message):
                assert message.get('thread_id') is None
                with connection() as db,db.cursor() as cur:
                    cur.execute('update mail_message set replied_at=now() where id=%s',(message['id'],))
        fake=FindsReply()
        with pytest.raises(Refused,match='thread_has_reply'):
            send.execute(NS(target=row['id'],apply=True),fake)
        assert fake.calls==[]
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set postmark_stream=null where key='alex'")


@pytest.mark.parametrize('purpose',['personal','transactional'])
def test_review_9_promotional_campaign_type_requires_marketing(env,purpose):
    args=NS(identity='supply',purpose=purpose,transport=None,template=None,vars='{}',subject='Promotion',body='Promotion',html='',verification='{}',id=env+'campaign',name='October',person_ids=env+'0',cohort_sql=None,links='[]',personalization='{}',listing_id=None,auction_url=None,type='supply_update',apply=True)
    with pytest.raises(Refused) as refusal:
        campaign.create(args)
    assert refusal.value.rule=='campaign_purpose_mismatch'


def test_review_12_html_unsubscribe_required():
    with pytest.raises(Refused,match='marketing_requires_unsubscribe'):
        policy.content({'purpose':'marketing','transport':'gmail','body_text':'Unsubscribe: mailto:remove@example.test','body_html':'<p>Promotion</p>'})


def test_review_13_gate_precedes_claim(env):
    # An approved send whose provider preflight refuses is stopped before any claim (a fake driver: tests never reach Gmail).
    row=one(env);approved(row['id'])
    class Refusing(Fake):
        def preflight(self,identity,message):
            raise Refused('provider_preflight_refused')
    fake=Refusing()
    with pytest.raises(Refused,match='provider_preflight_refused'):
        send.execute(NS(target=row['id'],apply=True),fake)
    assert not fake.calls
    with connection(read_only=True) as db:
        stored=load(db,row['id'])[1][0]
        assert stored['state']=='draft' and stored['idempotency_key'] is None


def test_review_14_provider_read_failure_releases_claim(env):
    from rebattery_mail.core import ProviderError
    row=one(env);approved(row['id'])
    class ReadFailure(Fake):
        n=0
        def preflight(self,identity,message):
            self.n+=1
            if self.n==2:raise ProviderError('synthetic_read_failure')
            return {}
    fake=ReadFailure()
    with pytest.raises(ProviderError,match='synthetic_read_failure'):
        send.execute(NS(target=row['id'],apply=True),fake)
    with connection(read_only=True) as db:
        stored=load(db,row['id'])[1][0]
        assert stored['state']=='failed'
        assert stored['personalization']['send_failure']['reason']=='preflight_error'
    assert fake.calls==[]


def test_review_15_saved_gmail_receipt_recovers_original(env):
    row=one(env);approved(row['id'])
    class AcceptedGmail(Fake):
        def send(self,identity,message):
            return {'gmail_message_id':'saved-gmail-id','provider_message_id':None}
    with patch.object(send,'record_acceptance',side_effect=RuntimeError('synthetic local write')):
        with pytest.raises(UnknownOutcome):
            send.execute(NS(target=row['id'],apply=True),AcceptedGmail())
    class Reader:
        def fetch(self,account,message_id):
            assert account=='alex@rebattery.io' and message_id=='saved-gmail-id'
            return {'message':{'id':message_id,'threadId':'recovered-thread','labelIds':['SENT']},
                    'headers':{'From':'alex@rebattery.io','To':row['recipient_email'],'Subject':'Synthetic'}}
    result=send.recover(NS(target=row['id'],apply=True),GmailSendDriver(reader=Reader()))
    assert result['results'][0]['state']=='found'
    with connection(read_only=True) as db:
        stored=load(db,row['id'])[1][0]
        assert stored['state']=='accepted' and stored['gmail_message_id']=='saved-gmail-id'


def test_review_16_recover_exact_recipient_set():
    message={'id':'synthetic','to_emails':['a@example.test','b@example.test'],'recipient_email':None}
    def client(path):
        return {'Messages':[{'MessageID':'receipt','Metadata':{'recipient_id':'synthetic'},'Recipients':['b@example.test','a@example.test']}]}
    assert PostmarkSendDriver(client).recover({'postmark_stream':'broadcast'},message)['provider_message_id']=='receipt'
    message['to_emails']=['a@example.test']
    assert PostmarkSendDriver(client).recover({'postmark_stream':'broadcast'},message) is None


def test_review_17_gmail_cannot_send_postmark_tokens():
    with pytest.raises(Refused,match='literal_merge_token'):
        policy.content({'purpose':'personal','transport':'gmail','body_text':'{{{ pm:unsubscribe }}}'})


@pytest.mark.parametrize('name',['mailvin_bot','hermes_agent','Ari_agent','claude-bot'])
def test_review_18_agent_name_separators(name):
    with pytest.raises(Refused,match='approval_invalid_approver'):policy.human(name)


def test_review_19_gmail_forwards_reply_to():
    calls=[]
    def runner(args,**kwargs):
        calls.append(args)
        return NS(returncode=0,stdout='{"id":"receipt"}')
    with patch('rebattery_mail.drivers.live_gate'):
        GmailSendDriver(runner).send({'gmail_account':'alex@rebattery.io','address':'alex@rebattery.io','reply_to':'supply@rebattery.io'},
                                    {'to_emails':['buyer@example.test'],'subject':'Synthetic','body_text':'Hi'})
    assert calls[0][calls[0].index('--reply-to')+1]=='supply@rebattery.io'


def test_review_20_supply_update_identifier_requires_supply(env):
    args=NS(identity='alex',purpose='marketing',transport=None,template=None,vars='{}',subject='Hi',body='Hi',html='',verification='{}',id='supply-update-'+env,name='October',person_ids=env+'0',cohort_sql=None,links='[]',personalization='{}',listing_id=None,auction_url=None,type='correspondence',apply=False)
    with pytest.raises(Refused,match='supply_update_identity_required'):campaign.create(args)


def test_review_21_followup_preserves_explicit_transport(env):
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set postmark_stream='broadcast' where key='alex'")
    try:
        with connection() as db:
            email=env+'0@example.test'
            row,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hi',transport='gmail',verification={email:{'status':'valid'}},message_id=env+'message')
            draft.insert(db,row)
            with db.cursor() as cur:
                cur.execute("update mail_message set state='accepted',gmail_message_id=%s,rfc_message_id=%s where id=%s",(env+'gmail','<'+env+'@example.test>',row['id']))
        result=followup.manage(followup_for(env,row),Fake())
        assert result['message']['transport']=='gmail'
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute("update mail_identity set postmark_stream=null where key='alex'")


def test_review_5_provider_metadata_does_not_change_approval_digest(env):
    row=one(env)
    approved_sha=digest([row])
    observed={**row,'thread_id':'provider-thread','rfc_message_id':'<provider@example.test>','in_reply_to':'<parent@example.test>','rfc_references':'<ancestor@example.test>','gmail_message_id':'provider-id'}
    observed['personalization']={**row['personalization'],'provider_observation':'not approved copy'}
    assert digest([observed])==approved_sha
    assert digest([{**observed,'body_text':'Changed approved body'}])!=approved_sha


@pytest.mark.parametrize('marker',[
    {'name':'Supply Update: October'},
    {'name':'SUPPLY_update October'},
    {'name':'supply-update October'},
    {'id':'supply-update'},
    {'id':'SUPPLY-UPDATE20261008'},
    {'type':'supply_update'},
])
@pytest.mark.parametrize('author',[
    {'address':'alex@rebattery.io','reply_to':'supply@rebattery.io'},
    {'address':'supply@rebattery.io','reply_to':'alex@rebattery.io'},
    {'address':'alex@rebattery.io','reply_to':None},
])
def test_supply_update_markers_independently_pin_sender_and_reply_to(marker,author):
    config={'id':'october','name':'October','type':'correspondence','purpose':'marketing',**marker}
    with pytest.raises(Refused,match='supply_update_identity_required'):
        campaign.campaign_policy(config,author)
    for reply_to in ('supply@rebattery.io',None):
        campaign.campaign_policy(config,{'address':'supply@rebattery.io','reply_to':reply_to})


def test_founder_intro_keeps_own_mailbox():
    campaign.campaign_policy({'id':'founder-intro','name':'Founder intro','type':'intro','purpose':'marketing'},
                             {'address':'alex@rebattery.io','reply_to':'alex@rebattery.io'})


def test_bounded_launch_uses_recipient_email_order_not_message_hash(env):
    target,sha=frozen(env)
    with connection(read_only=True) as db:
        rows=load(db,target)[1]
    # Deliberately reverse the loader order: neither hashed IDs nor database
    # collation should select the pilot's recipients.
    shuffled=sorted(rows,key=lambda row:row['recipient_email'],reverse=True)
    fake=Fake()
    with patch.object(send,'check',return_value=(
            {'id':target,'mail_state':'approved'},shuffled,sha)):
        result=send.launch(NS(target=target,approved_sha256=sha,max_recipients=2,apply=False),fake)
    expected=sorted(rows,key=lambda row:row['recipient_email'])[:2]
    assert result['message_ids']==[row['id'] for row in expected]
    assert not fake.calls


@pytest.mark.parametrize('apply',[False,True])
def test_suppression_only_sync_never_reads_or_changes_receipts(env,apply):
    from rebattery_mail.sync import sync_postmark_suppressions
    target,_=frozen(env)
    with connection() as db,db.cursor() as cur:
        cur.execute("""update mail_message set state='accepted',provider_message_id=id,
            delivered_at='2026-10-01T12:00:00Z',last_synced_at='2026-10-01T13:00:00Z'
            where campaign_id=%s""",(target,))
    with connection(read_only=True) as db,dict_cursor(db) as cur:
        cur.execute('select * from mail_message where campaign_id=%s order by id',(target,))
        before=[dict(row) for row in cur.fetchall()]
    calls=[]
    class Client:
        def request(self,path):
            calls.append(path)
            if path=='/message-streams/broadcast':
                return {'MessageStreamType':'Broadcasts','SubscriptionManagementConfiguration':{'UnsubscribeHandlingType':'Postmark'}}
            assert path=='/message-streams/broadcast/suppressions/dump'
            return {'Suppressions':[{'EmailAddress':env+'0@example.test','SuppressionReason':'HardBounce',
                                     'Origin':'Recipient','CreatedAt':'2026-10-01T23:30:00-05:00'}]}
    with connection(read_only=not apply) as db:
        result=sync_postmark_suppressions(db,'broadcast',apply,Client())
    assert calls==['/message-streams/broadcast','/message-streams/broadcast/suppressions/dump']
    assert result['dry_run'] is not apply
    assert result['stream']=='broadcast' and result['list']=='Supply update'
    assert result['suppressions'][0]['global_opt_out'] is True
    with connection(read_only=True) as db,dict_cursor(db) as cur:
        cur.execute('select * from mail_message where campaign_id=%s order by id',(target,))
        assert [dict(row) for row in cur.fetchall()]==before
        cur.execute("select status,since from crm_subscriptions where person_id=%s and list='Supply update'",(env+'0',))
        subscription=cur.fetchone()
        assert bool(subscription) is apply
        if apply:
            assert subscription['status']=='Opted out' and str(subscription['since'])=='2026-10-01'
        cur.execute('select email_opted_out from crm_people where id=%s',(env+'0',))
        assert bool(cur.fetchone()['email_opted_out']) is apply


@pytest.mark.parametrize('stream',['','outbound'])
def test_suppression_only_sync_requires_explicit_broadcast_stream(stream):
    from rebattery_mail.sync import sync_postmark_suppressions
    with pytest.raises(Refused,match='postmark_broadcast_stream_required'):
        sync_postmark_suppressions(None,stream)


def test_suppression_only_sync_rejects_transactional_stream_before_writes():
    from rebattery_mail.sync import sync_postmark_suppressions
    class Client:
        def request(self,path):
            assert path=='/message-streams/custom'
            return {'MessageStreamType':'Transactional'}
    with pytest.raises(Refused,match='postmark_stream_type_mismatch'):
        sync_postmark_suppressions(None,'custom',True,Client())


def test_frozen_personalization_is_escaped_bound_and_not_rerendered_at_send(env):
    with connection() as db,db.cursor() as cur:
        cur.execute('update crm_people set first_name=%s where id like %s',('<Buyer & Co>',env+'%'))
    target,sha=frozen(env,subject='{{name}}: {{stock}}',body='Hello {{name}}: {{stock}}',
                      html='<p>Hello {{name}}: {{stock}}</p>',vars='{"stock":"Modules & packs"}')
    with connection(read_only=True) as db:
        rows=load(db,target)[1]
    assert all(row['subject']=='<Buyer & Co>: Modules & packs' for row in rows)
    assert all('Hello <Buyer & Co>: Modules & packs' in row['body_text'] for row in rows)
    assert all('<p>Hello &lt;Buyer &amp; Co&gt;: Modules &amp; packs</p>' in row['body_html'] for row in rows)
    assert digest(rows)==sha
    changed=[{**rows[0],'body_html':'Changed'},*rows[1:]]
    assert digest(changed)!=sha
    with connection() as db,db.cursor() as cur:
        cur.execute("update crm_people set first_name='Changed after approval' where id like %s",(env+'%',))
    class Capture(Fake):
        sent=[]
        def send(self,identity,message):
            self.sent.append(message)
            return super().send(identity,message)
    fake=Capture()
    send.launch(NS(target=target,approved_sha256=sha,max_recipients=1,apply=True),fake)
    assert len(fake.sent)==1
    assert fake.sent[0]['subject']=='<Buyer & Co>: Modules & packs'
    assert '<p>Hello &lt;Buyer &amp; Co&gt;: Modules &amp; packs</p>' in fake.sent[0]['body_html']


def test_missing_personalization_stops_before_any_frozen_messages(env):
    with connection() as db,db.cursor() as cur:
        cur.execute('update crm_people set first_name=null where id=%s',(env+'1',))
    with pytest.raises(Refused,match='missing_variable'):
        frozen(env)
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute('select count(*) from mail_message where campaign_id=%s',(env+'campaign',))
        assert cur.fetchone()[0]==0


@pytest.mark.parametrize('dump',[{}, {'Suppressions':None}, {'Suppressions':[{}]}])
def test_suppression_only_incomplete_dump_stops_before_database_writes(dump):
    from rebattery_mail import sync
    from rebattery_mail.core import ProviderError
    class Client:
        def request(self,path):
            if path.endswith('/dump'):
                return dump
            return {'MessageStreamType':'Broadcasts','SubscriptionManagementConfiguration':{'UnsubscribeHandlingType':'Postmark'}}
    with patch('rebattery_mail.drivers.sync_suppressions') as reconcile:
        with pytest.raises(ProviderError,match='incomplete_suppression'):
            sync.sync_postmark_suppressions(None,'broadcast',True,Client())
        reconcile.assert_not_called()


def test_suppression_only_cli_defaults_to_dry_run_and_requires_stream():
    import argparse
    from rebattery_mail import sync
    parser=argparse.ArgumentParser()
    sync.register(parser.add_subparsers(dest='command',required=True))
    args=parser.parse_args(['sync','postmark-suppressions','--stream','broadcast'])
    assert args.provider=='postmark-suppressions' and args.stream=='broadcast'
    assert args.apply is False and args.handler is sync.handle
    with pytest.raises(SystemExit):
        parser.parse_args(['sync','postmark-suppressions'])


# --- one-command send, draft edit, catch-all, gog environment ---

def test_catch_all_sends_with_a_note_and_other_unverified_still_blocks(env):
    row=one(env);email=row['recipient_email']
    with connection(read_only=True) as db:
        for evidence in ({'status':'do_not_mail','sub_status':'role_based_catch_all'},{'status':'catch-all'}):
            assert policy.recipient(db,email,{email:evidence})==email
            assert 'catch-all' in policy.verification_note(evidence)
        for evidence in ({'status':'invalid'},{'status':'do_not_mail','sub_status':'disposable'},{'status':'invalid','sub_status':'not_catch_all'},{'status':'unknown','sub_status':'catch_all_check_failed'},{}):
            with pytest.raises(Refused,match='recipient_unverified'):policy.recipient(db,email,{email:evidence})
        override={'status':'unknown','override_by':'Ari'}
        assert policy.recipient(db,email,{email:override})==email
        assert 'override' in policy.verification_note(override)
    assert policy.verification_note({'status':'valid'}) is None


def test_send_without_approver_is_a_dry_run_and_with_one_sends(env):
    row=one(env)
    fake=Fake()
    dry=send.send_message(NS(target=row['id'],apply=False,approved_by=None),fake)
    assert dry['dry_run'] is True and not fake.calls
    result=send.send_message(NS(target=row['id'],apply=False,approved_by='Ari'),fake)
    assert result['results'][0]['state']=='accepted' and result['approved_by']=='Ari' and fake.calls==[row['id']]
    with pytest.raises(Refused,match='duplicate_idempotency_key'):
        send.send_message(NS(target=row['id'],apply=False,approved_by='Ari'),fake)
    assert len(fake.calls)==1


@pytest.mark.parametrize('name',['agent','mailvin'])
def test_send_refuses_agent_as_approver(env,name):
    row=one(env);fake=Fake()
    with pytest.raises(Refused,match='approval_invalid_approver'):
        send.send_message(NS(target=row['id'],apply=False,approved_by=name),fake)
    assert not fake.calls


def test_send_notes_catch_all(env):
    email=env+'0@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification={email:{'status':'do_not_mail','sub_status':'role_based_catch_all'}},message_id=env+'catchall')
        draft.insert(db,row)
    result=send.send_message(NS(target=row['id'],apply=False,approved_by='Ari'),Fake())
    assert result['results'][0]['state']=='accepted' and 'catch-all' in result['notes'][0]


def test_edit_draft_purpose_drops_unsubscribe_and_refuses_marketing_or_sent(env):
    email=env+'0@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],purpose='marketing',subject='Hi',
            body='Hello\n\nUnsubscribe: mailto:alex@rebattery.io?subject=unsubscribe',
            html='<p>Hello</p><p><a href="mailto:alex@rebattery.io?subject=unsubscribe">Unsubscribe</a></p>',verification={email:{'status':'valid'}},message_id=env+'mk')
        draft.insert(db,row)
    assert 'nsubscribe' in row['body_text'] and 'nsubscribe' in row['body_html']
    edited=draft.edit(NS(target=row['id'],purpose='personal',subject=None,body=None,html=None))['message']
    assert edited['purpose']=='personal' and 'nsubscribe' not in edited['body_text'] and 'nsubscribe' not in edited['body_html']
    assert edited['subject']=='Hi' and edited['to_emails']==[email]
    with pytest.raises(Refused) as caught:
        draft.edit(NS(target=row['id'],purpose=None,subject=None,body='New',html=None))
    assert caught.value.rule=='html_required_with_body'
    with pytest.raises(Refused,match='use_new_draft_for_marketing'):
        draft.edit(NS(target=row['id'],purpose='marketing',subject=None,body=None,html=None))
    send.send_message(NS(target=row['id'],apply=False,approved_by='Ari'),Fake())
    with pytest.raises(Refused,match='draft_not_editable'):
        draft.edit(NS(target=row['id'],purpose=None,subject='Late',body=None,html=None))


def test_edit_draft_replaces_to_and_keeps_thread_and_cc_clean(env):
    first,second,third=env+'a@example.test',env+'b@example.test',env+'c@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[first],subject='Hi',body='Hello',cc=[second],message_id=env+'to')
        draft.insert(db,row)
    edited=draft.edit(NS(target=row['id'],purpose=None,subject=None,body=None,html=None,to=second,cc=None,bcc=None))['message']
    assert edited['to_emails']==[second] and edited['cc_emails']==[] and edited['recipient_email']==second
    edited=draft.edit(NS(target=row['id'],purpose=None,subject=None,body=None,html=None,to=f'{third}; {first}',cc=None,bcc=None))['message']
    assert edited['to_emails']==sorted([first,third]) and edited['subject']=='Hi'
    with pytest.raises(Refused) as caught:
        draft.edit(NS(target=row['id'],purpose=None,subject=None,body=None,html=None,to=' ',cc=None,bcc=None))
    assert caught.value.rule=='recipient_unverified'
    with pytest.raises(Refused,match='invalid_recipient_address'):
        draft.edit(NS(target=row['id'],purpose=None,subject=None,body=None,html=None,to='not-an-address',cc=None,bcc=None))


@pytest.fixture
def senders(env,monkeypatch):
    """Alex's mailbox as live: alex@ signs every plain draft, supply@ and buy@ sign only when asked, hello@ has no signature."""
    from rebattery_mail import drivers
    with connection() as db,dict_cursor(db) as cur:
        cur.execute("select key,signature_text,signature_html,gmail_account,auto_sign from mail_identity where key in ('alex','supply','hello')")
        before=cur.fetchall()
        cur.execute("update mail_identity set signature_text='Alex Polglase\nFounder & CEO\n',signature_html='<table><tr><td>Alex</td></tr></table>' where key='alex'")
        cur.execute("update mail_identity set signature_text='Alex Polglase\nSupply\n',signature_html='<table><tr><td>Supply</td></tr></table>',auto_sign=false where key='supply'")
        cur.execute("update mail_identity set gmail_account='alex@rebattery.io' where key='hello'")
        cur.execute("""insert into mail_identity(key,address,display_name,gmail_account,signature_text,signature_html,allowed_purposes,auto_sign)
            values ('buy','buy@rebattery.io','Buy @ ReBattery','alex@rebattery.io','Alex Polglase\nSourcing\n','<table><tr><td>Sourcing</td></tr></table>',array['personal','transactional'],false)""")
    aliases={'supply@rebattery.io','hello@rebattery.io'}
    def require_send_as(account,address):
        if address not in aliases|{account}:
            raise Refused('gmail_send_as_missing',address=address,account=account)
    monkeypatch.setattr(drivers,'require_send_as',require_send_as)
    yield env
    with connection() as db,db.cursor() as cur:
        cur.execute("delete from mail_message where identity_key='buy'")
        cur.execute("delete from mail_identity where key='buy'")
        for row in before:
            cur.execute('update mail_identity set signature_text=%s,signature_html=%s,gmail_account=%s,auto_sign=%s where key=%s',
                        (row['signature_text'],row['signature_html'],row['gmail_account'],row['auto_sign'],row['key']))


SIGNATURE_DIV='<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">'


def test_identity_with_auto_sign_off_signs_only_a_plain_draft_that_asks(senders):
    from rebattery_mail.templating import compose
    email=senders+'0@example.test'
    with connection() as db:
        plain,_=draft.prepare(db,'supply',[email],subject='Hi',body='Hello',transport='gmail')
        signed,author=draft.prepare(db,'supply',[email],subject='Hi',body='Hello',transport='gmail',sign=True)
        own,_=draft.prepare(db,'alex',[email],subject='Hi',body='Hello')
        with pytest.raises(Refused,match='sign_requires_plain_draft'):
            draft.prepare(db,'supply',[email],template='any',sign=True)
    assert plain['body_text']=='Hello' and SIGNATURE_DIV not in plain['body_html']
    assert signed['body_text']=='Hello\n\nAlex Polglase\nSupply\n' and signed['body_html'].endswith(SIGNATURE_DIV+'<table><tr><td>Supply</td></tr></table></div></div>')
    assert own['body_text'].endswith('Founder & CEO\n') and SIGNATURE_DIV in own['body_html']
    # A template sent as supply@ (broadcasts, automated notices) stays unsigned; the same template as alex@ is signed.
    template={'subject':'S','html':'<p>Body</p>{{{signature_html}}}','text_body':'Body\n\n{{signature_text}}','required_variables':[]}
    assert 'Supply' not in json.dumps(compose(template,{},author,'personal','gmail'))
    assert 'Founder' in compose(template,{},{**author,'auto_sign':True,'signature_text':'Founder','signature_html':'<b>Founder</b>'},'personal','gmail')['text']


def test_edit_identity_switches_sender_signature_and_snapshot(senders):
    email=senders+'0@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],subject='Hi',body='Hello\n\nAlex Polglase mentioned it',message_id=senders+'switch')
        draft.insert(db,row)
    def switch(key):
        return draft.edit(NS(target=row['id'],identity=key))['message']
    moved=switch('supply')
    assert (moved['identity_key'],moved['from_email'])==('supply','supply@rebattery.io')
    assert moved['body_text']=='Hello\n\nAlex Polglase mentioned it\n\nAlex Polglase\nSupply\n'
    assert moved['body_html'].count(SIGNATURE_DIV)==1 and moved['body_html'].endswith(SIGNATURE_DIV+'<table><tr><td>Supply</td></tr></table></div></div>')
    assert moved['personalization']['identity_snapshot']=={'address':'supply@rebattery.io','display_name':'Supply @ ReBattery','reply_to':None,'gmail_account':'alex@rebattery.io','postmark_stream':None}
    assert moved['to_emails']==[email] and moved['transport']=='gmail'
    # hello@ has no signature: the draft goes out unsigned, and gets Alex's back when he takes it again.
    bare=switch('hello')
    assert bare['from_email']=='hello@rebattery.io' and bare['body_text']=='Hello\n\nAlex Polglase mentioned it' and SIGNATURE_DIV not in bare['body_html']
    assert bare['body_html'].startswith('<div dir="ltr"><div>Hello</div>') and bare['body_html'].endswith('</div>')
    back=switch('alex')
    assert back['body_text']==row['body_text'] and back['body_html']==row['body_html'] and back['personalization']['identity_snapshot']==row['personalization']['identity_snapshot']
    assert switch('alex')['body_text']==row['body_text']
    # Copy saved for the old sender (it carries that sender's signature) is refused once the sender has changed.
    with pytest.raises(Refused) as stale:
        draft.edit(NS(target=row['id'],expect_identity='supply',body='New\n\nAlex Polglase\nSupply\n',html='<div dir="ltr"><div>New</div></div>'))
    assert stale.value.rule=='draft_identity_changed'
    assert draft.edit(NS(target=row['id'],expect_identity='alex',subject='Hello'))['message']['subject']=='Hello'
    # A reply flagged "newer conversation elsewhere" is still a plain draft, so its sender can change.
    with connection() as db,db.cursor() as cur:
        cur.execute("""update mail_message set personalization=jsonb_set(personalization,'{oneoff}','{"warnings":["Newer email"],"variables_used":[]}') where id=%s""",(row['id'],))
    # The switched draft passes the send-time identity check.
    switch('supply')
    fake=Fake()
    assert send.send_message(NS(target=row['id'],apply=False,approved_by='Ari'),fake)['results'][0]['state']=='accepted' and fake.calls==[row['id']]


def test_edit_identity_refuses_what_gmail_cannot_send(senders):
    email=senders+'0@example.test'
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],subject='Hi',body='Hello',message_id=senders+'refuse')
        draft.insert(db,row)
        templated,_=draft.prepare(db,'alex',[email],subject='Hi',body='Hello',html='<html><body><p>Hello</p></body></html>',message_id=senders+'tpl')
        templated['body_html']='<html><body><p>Hello</p></body></html>'
        draft.insert(db,templated)
    def refusal(target,key,**more):
        with pytest.raises(Refused) as caught:
            draft.edit(NS(target=target,identity=key,**more))
        return caught.value.rule
    # buy@ is not a "Send mail as" address yet: Gmail would send the mail as alex@.
    assert refusal(row['id'],'buy')=='gmail_send_as_missing'
    assert refusal(row['id'],'ari')=='identity_mailbox_mismatch'
    assert refusal(row['id'],'support')=='identity_transport_unavailable'
    assert refusal(row['id'],'nobody')=='identity_unavailable'
    assert refusal(templated['id'],'supply')=='identity_fixed_on_template_draft'
    from rebattery_mail.core import UsageError
    with pytest.raises(UsageError,match='separate edits'):
        draft.edit(NS(target=row['id'],identity='supply',body='New',html='<div>New</div>'))
    with connection(read_only=True) as db:
        _,rows=load(db,row['id'])
    assert rows[0]['identity_key']=='alex' and rows[0]['body_text']==row['body_text']


def test_require_send_as_accepts_only_verified_aliases(monkeypatch):
    from rebattery_mail import drivers
    from rebattery_mail.core import ProviderError
    calls=[]
    listed={'sendAs':[{'sendAsEmail':'alex@rebattery.io','isPrimary':True},{'sendAsEmail':'Supply@rebattery.io','verificationStatus':'accepted'},
                      {'sendAsEmail':'buy@rebattery.io','verificationStatus':'pending'}]}
    result=NS(returncode=0,stdout=json.dumps(listed))
    def runner(args,**kwargs):
        calls.append(args)
        return result
    monkeypatch.setattr(drivers.subprocess,'run',runner)
    drivers.require_send_as('alex@rebattery.io','Alex@rebattery.io')
    assert calls==[]
    drivers.require_send_as('alex@rebattery.io','supply@rebattery.io')
    assert calls[0][:6]==['gog','--account','alex@rebattery.io','gmail','settings','sendas'] and 'send' not in calls[0]
    # A send checks before and after its claim: the second check reuses the answer.
    drivers.require_send_as('alex@rebattery.io','Supply@rebattery.io')
    assert len(calls)==1
    for address in ('buy@rebattery.io','hello@rebattery.io'):
        with pytest.raises(Refused) as caught:
            drivers.require_send_as('alex@rebattery.io',address)
        assert caught.value.rule=='gmail_send_as_missing' and address in str(caught.value)
    result=NS(returncode=1,stdout='')
    drivers._SEND_AS_VERIFIED.clear()
    with pytest.raises(ProviderError,match='gmail_auth_unavailable'):
        drivers.require_send_as('alex@rebattery.io','supply@rebattery.io')


def test_gog_env_always_carries_keyring_and_home(monkeypatch,tmp_path):
    from rebattery_mail import core
    key=tmp_path/'key';key.write_text('secret\n')
    monkeypatch.setattr(core,'GOG_KEYRING_FILE',key)
    monkeypatch.delenv('GOG_KEYRING_PASSWORD',raising=False)
    monkeypatch.setenv('HOME','/nowhere')
    env=core.gog_env()
    assert env['GOG_KEYRING_PASSWORD']=='secret' and env['HOME']=='/root'
    monkeypatch.setenv('GOG_KEYRING_PASSWORD','caller')
    assert core.gog_env()['GOG_KEYRING_PASSWORD']=='caller'


def test_gmail_send_passes_keyring_env_to_gog(monkeypatch):
    seen={}
    def runner(args,**kwargs):
        seen.update(kwargs)
        return NS(returncode=0,stdout='{"id":"receipt"}')
    monkeypatch.setenv('GOG_KEYRING_PASSWORD','from-test')
    with patch('rebattery_mail.drivers.live_gate'):
        GmailSendDriver(runner).send({'gmail_account':'alex@rebattery.io','address':'alex@rebattery.io'},{'to_emails':['b@example.test'],'subject':'S','body_text':'Hi'})
    assert seen['env']['GOG_KEYRING_PASSWORD']=='from-test'


def test_gmail_auth_failure_is_a_clean_refusal_not_unknown(env,monkeypatch):
    row=one(env)
    from rebattery_mail.core import ProviderError
    import subprocess
    monkeypatch.setattr(subprocess,'run',lambda *a,**k: NS(returncode=1,stdout='',stderr='keyring'))
    with pytest.raises(ProviderError,match='gmail_auth_unavailable'):
        GmailSendDriver().preflight({'gmail_account':'alex@rebattery.io'},row)
    assert state(row['id'])=='draft'


def test_attachment_draft_digest_and_send_flags(env,tmp_path,monkeypatch):
    from rebattery_mail import attachment
    monkeypatch.setattr(attachment,'STORE',tmp_path/'store')
    book=tmp_path/'Prices Oct 2026.xlsx'
    book.write_bytes(b'workbook-bytes')
    with connection() as db:
        plain,_=draft.prepare(db,'alex',[env+'a@example.test'],subject='Prices',body='See attached',message_id=env+'att-plain')
        draft.insert(db,plain)
    attachment.add(NS(message=plain['id'],files=[str(book)]))
    with connection(read_only=True) as db:
        row=load(db,plain['id'])[1][0]
    assert row['has_attachments'] and row['personalization']['attachments'][0]['filename']=='Prices Oct 2026.xlsx'
    import copy
    bare=copy.deepcopy(row);bare['personalization'].pop('attachments',None)
    assert digest([row])!=digest([bare])  # approval covers the attachment bytes
    calls=[]
    def runner(args,**kwargs):
        calls.append((args,kwargs))
        return NS(returncode=0,stdout='{"id":"fake-gmail-receipt"}')
    ident={'gmail_account':'alex@rebattery.io','address':'alex@rebattery.io'}
    with patch('rebattery_mail.drivers.live_gate'):
        GmailSendDriver(runner).send(ident,row)
    args=calls[0][0]
    assert args[args.index('--attach')+1]==row['personalization']['attachments'][0]['storedPath']
    assert calls[0][1]['timeout']==180
    # Tampering with the stored copy blocks the send.
    open(row['personalization']['attachments'][0]['storedPath'],'wb').write(b'changed')
    with patch('rebattery_mail.drivers.live_gate'),pytest.raises(Refused,match='attachment_changed_since_approval'):
        GmailSendDriver(runner).send(ident,row)
    assert len(calls)==1


def test_attachment_rules(env,tmp_path,monkeypatch):
    from rebattery_mail import attachment
    monkeypatch.setattr(attachment,'STORE',tmp_path/'store')
    with pytest.raises(Refused,match='attachment_file_missing'):
        attachment.prepare_outbound([str(tmp_path/'nope.xlsx')])
    big=tmp_path/'big.bin'
    big.write_bytes(b'0')
    monkeypatch.setattr(attachment,'GMAIL_LIMIT_BYTES',0)
    with pytest.raises(Refused,match='attachments_too_large'):
        attachment.prepare_outbound([str(big)])
    with pytest.raises(Refused,match='attachments_require_gmail_transport'):
        PostmarkSendDriver(lambda *a,**k:{}).preflight({'postmark_stream':'outbound'},{'purpose':'transactional','personalization':{'attachments':[{}]}})


def test_attachment_listing_download_and_filters(env,tmp_path):
    from rebattery_mail import attachment,read
    full={'message':{'payload':{'parts':[
        {'headers':[{'name':'Content-Disposition','value':'inline'}],'body':{'attachmentId':'inl'}},
        {'headers':[{'name':'Content-Disposition','value':'attachment; filename="Sheet.xlsx"'}],'body':{'attachmentId':'att'}}]}},
        'attachments':[{'filename':'logo.png','size':3,'mimeType':'image/png','attachmentId':'inl'},
                       {'filename':'Sheet.xlsx','size':4,'mimeType':'application/vnd.ms-excel','attachmentId':'att'}]}
    listed=attachment.describe(full)
    assert [(a['filename'],a['inline']) for a in listed]==[('logo.png',True),('Sheet.xlsx',False)]
    with pytest.raises(Refused,match='attachment_not_found'):
        attachment.pick(listed,'missing')
    assert attachment.pick(listed,'sheet')['attachmentId']=='att'
    class Driver:
        def fetch(self,account,message_id):
            return full
    with connection() as db,db.cursor() as cur:
        cur.execute("insert into mail_message(id,direction,transport,state,gmail_message_id,has_attachments,personalization) values (%s,'inbound','gmail','received','g-att',true,%s)",(env+'in',json.dumps({'attachments':listed})))
        cur.execute("insert into mail_message(id,direction,transport,state,has_attachments) values (%s,'inbound','gmail','received',false)",(env+'none',))
        assert read.search(db,filename='*.xlsx',limit=50)['messages'][0]['id']==env+'in'
        assert not [m for m in read.search(db,filename='*.pdf',limit=50)['messages'] if m['id']==env+'in']
        assert env+'in' in [m['id'] for m in read.search(db,has_attachment=True,limit=500)['messages']]
        assert attachment.live_attachments(db,{'has_attachments':False}) == []
    def runner(args,**kwargs):
        out=args[args.index('--out')+1]
        open(out,'wb').write(b'data')
        return NS(returncode=0,stdout='{}')
    out=tmp_path/'Sheet.xlsx'
    with patch.object(attachment,'account_for',return_value='alex@rebattery.io'):
        result=attachment.get(NS(message=env+'in',attachment='Sheet.xlsx',out=str(out)),driver=Driver(),runner=runner)
        assert result['sha256']==attachment.sha256_file(out) and result['sizeBytes']==4
        with pytest.raises(Refused,match='output_exists'):
            attachment.get(NS(message=env+'in',attachment='Sheet.xlsx',out=str(out)),driver=Driver(),runner=runner)


def test_gmail_send_passes_cc_to_gog():
    seen={}
    def runner(args,**kwargs):
        seen['args']=args
        return NS(returncode=0,stdout='{"id":"receipt"}')
    with patch('rebattery_mail.drivers.live_gate'):
        GmailSendDriver(runner).send({'gmail_account':'alex@rebattery.io','address':'alex@rebattery.io'},{'to_emails':['b@example.test'],'cc_emails':['c@example.test','d@example.test'],'subject':'S','body_text':'Hi'})
    assert seen['args'][seen['args'].index('--cc')+1]=='c@example.test,d@example.test'


def test_cc_thread_collects_participants_without_own_or_to(env):
    thread=env+'cct'
    with connection() as db,db.cursor() as cur:
        cur.execute('insert into mail_thread(id) values (%s)',(thread,))
        cur.execute("insert into mail_message(id,direction,transport,thread_id,state,from_email,to_emails,cc_emails,rfc_message_id,gmail_message_id) values (%s,'inbound','gmail',%s,'received',%s,%s,%s,'<x@e>','gx')",
                    (env+'cc1',thread,'Buyer@example.test',['alex@rebattery.io'],['third@example.test','Ari@rebattery.io']))
    with connection() as db:
        row,_=draft.prepare(db,'alex',['buyer@example.test'],subject='S',body='B',thread=thread,cc=['extra@example.test'],cc_thread=True,verification={})
    assert row['cc_emails']==['extra@example.test','third@example.test'] or set(row['cc_emails'])=={'extra@example.test','third@example.test'}
    with connection() as db:
        with pytest.raises(Refused,match='cc_thread_requires_thread'):
            draft.prepare(db,'alex',['buyer@example.test'],subject='S',body='B',cc_thread=True)


def test_transactional_mail_uses_the_transactional_stream_beside_a_broadcast_stream(env):
    with connection() as db:
        with dict_cursor(db) as cur:
            cur.execute("update mail_identity set postmark_stream='broadcast' where key='supply'")
        author,transport=policy.identity(db,'supply','transactional')
        assert transport=='postmark-transactional' and author['postmark_stream']=='outbound'
        author,transport=policy.identity(db,'supply','transactional','postmark-transactional')
        assert author['postmark_stream']=='outbound'
        assert policy.identity(db,'supply','personal')[0]['postmark_stream']=='outbound'
        assert policy.identity(db,'supply','marketing')[0]['postmark_stream']=='broadcast'
        db.rollback()


def test_verification_gates_campaigns_only(env):
    row=one(env);email=row['recipient_email']
    with connection(read_only=True) as db:
        assert policy.recipient(db,email,{email:{'status':'unknown'}},campaign=False)==email
        with pytest.raises(Refused,match='recipient_unverified'):policy.recipient(db,email,{email:{'status':'unknown'}},campaign=True)


def test_reb562_supply_transactional_goes_to_postmark_with_bcc_copy(env):
    email=env+'0@example.test'
    with connection() as db:
        author,transport=policy.identity(db,'supply','transactional')
        assert transport=='postmark-transactional' and author['postmark_stream']=='outbound'
        # Personal and marketing mail from supply stay on Gmail; alex and ari are untouched.
        assert policy.identity(db,'supply','personal')[1]=='gmail'
        assert policy.identity(db,'supply','marketing')[1]=='gmail'
        assert policy.identity(db,'alex','transactional')[1]=='gmail'
        row,_=draft.prepare(db,'supply',[email],purpose='transactional',subject='Update',body='Hello',message_id=env+'bcc')
    assert row['transport']=='postmark-transactional' and row['bcc_emails']==['supply@rebattery.io']
    with connection() as db:
        row,_=draft.prepare(db,'alex',[email],subject='Update',body='Hello',message_id=env+'gm')
    assert row['transport']=='gmail' and row['bcc_emails']==[]
    with connection() as db:
        row,_=draft.prepare(db,'hello',[email],purpose='transactional',subject='Update',body='Hello',message_id=env+'hl')
    assert row['bcc_emails']==[]


def test_reb562_postmark_payload_bcc_and_tracking(monkeypatch):
    monkeypatch.setattr('rebattery_mail.drivers.live_gate',lambda: None)
    sent=[]
    def client(path,method='GET',payload=None):
        sent.append(payload); return {'ErrorCode':0,'MessageID':'pm-1'}
    identity={'display_name':'Supply @ ReBattery','address':'supply@rebattery.io','postmark_stream':'outbound'}
    message={'id':'m1','to_emails':['a@example.test'],'bcc_emails':['supply@rebattery.io'],'subject':'S','body_html':'<p>x</p>','body_text':'x','idempotency_key':'k'}
    PostmarkSendDriver(client).send(identity,message)
    assert sent[0]['Bcc']=='supply@rebattery.io' and sent[0]['TrackOpens'] is True and sent[0]['TrackLinks']=='HtmlAndText'


def test_reb562_postmark_refuses_attachments():
    identity={'postmark_stream':'outbound'}
    message={'purpose':'transactional','transport':'postmark-transactional','personalization':{'attachments':['/tmp/x.pdf']}}
    with pytest.raises(Refused,match='attachments_require_gmail_transport'):
        PostmarkSendDriver(lambda *a,**k: pytest.fail('provider must not be called')).preflight(identity,message)


def test_reply_to_override_is_validated_digest_bound_and_reaches_the_driver(env):
    email=env+'0@example.test'
    verification={email:{'status':'valid','sub_status':'role_based'}}
    with connection() as db:
        with db.cursor() as cur:
            cur.execute("select address from mail_identity where key='alex'")
            base=cur.fetchone()[0]
        tagged=base.replace('@','+dismantlers@')
        plain,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification=verification,message_id=env+'plain')
        row,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification=verification,message_id=env+'plain',reply_to=tagged.upper())
        assert row['personalization']['reply_to']==tagged and 'reply_to' not in plain['personalization']
        assert digest([row])!=digest([plain])
        same,_=draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification=verification,message_id=env+'plain',reply_to=base)
        assert 'reply_to' not in same['personalization']  # the identity default is not an override
        for bad,rule in (('someone@example.test','invalid_reply_to'),('nobody+x@rebattery.io','reply_to_mailbox_unknown')):
            with pytest.raises(Refused) as exc:
                draft.prepare(db,'alex',[email],subject='Synthetic',body='Hello',verification=verification,reply_to=bad)
            assert exc.value.rule==rule
    seen={}
    class Recording(Fake):
        def preflight(self,identity,message):
            seen['reply_to']=identity.get('reply_to')
            return self.suppressions
    row['state']='draft'
    with connection() as db:
        draft.insert(db,row)
    with connection() as db, dict_cursor(db) as cur:
        cur.execute('select * from mail_message where id=%s',(row['id'],))
        message=cur.fetchone()
    author=send.preflight(message,Recording())
    assert seen['reply_to']==tagged and author['reply_to']==tagged


def test_refresh_replies_finds_the_mailbox_of_a_tagged_reply_to(env):
    with connection() as db, dict_cursor(db) as cur:
        cur.execute("select * from mail_identity where key='alex'")
        author=dict(cur.fetchone())
    tagged=author['address'].replace('@','+dismantlers@')
    calls=[]
    class Hook:
        def refresh_replies(self,identity,message):
            calls.append(identity['reply_to'])
    message={'id':env+'none','thread_id':env+'missing-thread','personalization':{}}
    send.refresh_replies(message,{**author,'reply_to':tagged},Hook())
    assert calls==[tagged]
    with pytest.raises(Refused):
        send.refresh_replies(message,{**author,'reply_to':'nobody+x@rebattery.io'},Hook())


def test_campaign_cc_goes_on_every_delivery_and_binds_the_digest(env):
    cc=env+'cc@example.test'
    verification={env+str(i)+'@example.test':{'status':'valid'} for i in range(3)}
    verification[cc]={'status':'valid'}
    target,sha=frozen(env,cc=cc.upper()+', ',verification=json.dumps(verification))
    with connection(read_only=True) as db:
        _,rows=load(db,target)
    assert len(rows)==3
    assert all(row['cc_emails']==[cc] for row in rows)
    assert all(row['to_emails']!=[cc] for row in rows)
    assert digest(rows)==sha
    assert digest([{**row,'cc_emails':[]} for row in rows])!=sha


def test_campaign_cc_without_verification_refuses_the_freeze(env):
    args=NS(identity='alex',purpose='personal',transport=None,template=None,vars='{}',subject='Hello',body='Synthetic',html='',verification=json.dumps({env+str(i)+'@example.test':{'status':'valid'} for i in range(3)}),id=env+'campaign',name='Synthetic',person_ids=','.join(env+str(i) for i in range(3)),cohort_sql=None,links='[]',personalization='{}',listing_id=None,auction_url=None,type='correspondence',cc=env+'cc@example.test',apply=True)
    campaign.create(args)
    with pytest.raises(Refused,match='recipient_unverified'):
        campaign.freeze(NS(target=args.id,apply=True),Fake())
    with connection(read_only=True) as db,db.cursor() as cur:
        cur.execute('select count(*) from mail_message where campaign_id=%s',(args.id,))
        assert cur.fetchone()[0]==0


def test_campaign_without_cc_is_unchanged(env):
    target,_=frozen(env)
    with connection(read_only=True) as db:
        _,rows=load(db,target)
    assert all(row['cc_emails']==[] for row in rows)


@pytest.fixture
def signature_with_link():
    with connection() as db,db.cursor() as cur:
        cur.execute("select signature_html,signature_text from mail_identity where key='alex'")
        before=cur.fetchone()
        cur.execute("""update mail_identity set signature_html='<p>Alex</p><a href="https://rebattery.io/"><img src="https://www.rebattery.io/logo.png"></a>',
            signature_text='Alex\nrebattery.io' where key='alex'""")
    yield
    with connection() as db,db.cursor() as cur:
        cur.execute("update mail_identity set signature_html=%s,signature_text=%s where key='alex'",before)


def test_signed_plain_campaign_ignores_signature_links(env,signature_with_link):
    target,_=frozen(env)
    with connection(read_only=True) as db:
        _,rows=load(db,target)
    assert all('https://rebattery.io/' in row['body_html'] for row in rows)


def test_signed_plain_campaign_still_requires_body_links_tracked(env,signature_with_link):
    with pytest.raises(Refused,match='tracked_link_parity'):
        frozen(env,body='See https://www.rebattery.io/marketplace')


# REB-748: a newsletter unsubscribe blocks newsletters only (City Lion pattern).
UNSUB_HOW='Postmark stream=broadcast; reason=ManualSuppression; origin=Recipient'


def _unsubscribe(env,email,reason='ManualSuppression',how=UNSUB_HOW,event=True):
    detail={'SuppressionReason':reason,'Origin':'Recipient','MessageStream':'broadcast'}
    with connection() as db,db.cursor() as cur:
        cur.execute("insert into mail_suppression(email,reason,source,stream,since,detail) values (%s,%s,'postmark','broadcast','2026-10-28',%s::jsonb) on conflict(email) do update set reason=excluded.reason,detail=excluded.detail",(email,reason,json.dumps(detail)))
        cur.execute("insert into crm_subscriptions(person_id,list,status,since,how) values (%s,'Supply update','Opted out','2026-10-29',%s)",(env+'0',how))
        if event:
            for kind in ('suppressed','unsubscribed'):
                cur.execute("insert into mail_event(message_id,type,source,occurred_at,detail) values (%s,%s,'postmark','2026-10-29',%s::jsonb)",(env+'message',kind,json.dumps(detail)))


@pytest.fixture
def unsub(env):
    row=one(env);email=row['recipient_email']
    _unsubscribe(env,email)
    yield env,email
    with connection() as db,db.cursor() as cur:
        cur.execute('delete from mail_event where message_id=%s',(env+'message',))
        cur.execute('delete from mail_suppression where email=%s',(email,))
        cur.execute('delete from crm_subscriptions where person_id like %s',(env+'%',))


def test_unsubscribe_blocks_marketing_allows_personal_and_still_blocks_after(unsub):
    env,email=unsub
    with connection(read_only=True) as db:
        policy.recipient(db,email,{},None,campaign=False,purpose='personal')
        policy.recipient(db,email,{},None,campaign=False,purpose='transactional')
        for purpose in ('marketing',None):
            with pytest.raises(Refused) as refusal:
                policy.recipient(db,email,{email:{'status':'valid'}},None,purpose=purpose,campaign=purpose=='marketing')
            assert refusal.value.detail['scope']=='newsletters' or purpose is None
        with pytest.raises(Refused) as refusal:
            policy.recipient(db,email,{email:{'status':'valid'}},None,purpose='marketing')
        assert refusal.value.detail['why']=='Unsubscribed from newsletters on 28 Oct: replies are allowed, newsletters are not.'
        policy.recipient(db,email,{},None,campaign=False,purpose='personal')  # still allowed, and still blocked for marketing above


def test_unsubscribe_subscription_alone_scopes_marketing(unsub):
    env,email=unsub
    with connection() as db,db.cursor() as cur:
        cur.execute('delete from mail_event where message_id=%s',(env+'message',))
        cur.execute('delete from mail_suppression where email=%s',(email,))
    with connection(read_only=True) as db:
        policy.recipient(db,email,{},None,campaign=False,purpose='personal')
        with pytest.raises(Refused) as refusal:
            policy.recipient(db,email,{email:{'status':'valid'}},None,purpose='marketing')
        assert refusal.value.detail['why'].startswith('Unsubscribed from newsletters on 29 Oct')


def test_personal_campaign_keeps_every_block(unsub):
    env,email=unsub
    with connection(read_only=True) as db:
        with pytest.raises(Refused):
            policy.recipient(db,email,{email:{'status':'valid'}},None,campaign=True,purpose='personal')


@pytest.mark.parametrize('kind',['HardBounce','SpamComplaint'])
def test_hard_suppression_still_blocks_personal(env,kind):
    row=one(env);email=row['recipient_email']
    _unsubscribe(env,email,reason=kind,how='Postmark stream=broadcast; reason=%s; origin=Recipient'%kind)
    try:
        with connection(read_only=True) as db:
            with pytest.raises(Refused) as refusal:
                policy.recipient(db,email,{},None,campaign=False,purpose='personal')
            assert refusal.value.detail['scope']=='all'
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute('delete from mail_event where message_id=%s',(env+'message',))
            cur.execute('delete from mail_suppression where email=%s',(email,))
            cur.execute('delete from crm_subscriptions where person_id like %s',(env+'%',))


@pytest.mark.parametrize('how',['Replied stop (Ari)','Ari, 28 Oct 2026'])
def test_manual_or_replied_opt_out_still_blocks_personal(env,how):
    row=one(env);email=row['recipient_email']
    with connection() as db,db.cursor() as cur:
        cur.execute("insert into crm_subscriptions(person_id,list,status,since,how) values (%s,'Supply update','Opted out','2026-10-29',%s)",(env+'0',how))
    try:
        with connection(read_only=True) as db:
            with pytest.raises(Refused,match='recipient_opted_out'):
                policy.recipient(db,email,{},None,campaign=False,purpose='personal')
    finally:
        with connection() as db,db.cursor() as cur:
            cur.execute('delete from crm_subscriptions where person_id like %s',(env+'%',))


def test_person_stop_and_bounce_block_personal(env):
    row=one(env);email=row['recipient_email']
    with connection() as db,db.cursor() as cur:
        cur.execute('update crm_people set email_opted_out=true where id=%s',(env+'0',))
    with connection(read_only=True) as db:
        with pytest.raises(Refused,match='recipient_opted_out'):
            policy.recipient(db,email,{},None,campaign=False,purpose='personal')
    with connection() as db,db.cursor() as cur:
        cur.execute('update crm_people set email_opted_out=false where id=%s',(env+'0',))
        cur.execute("insert into mail_event(message_id,type,source,occurred_at) values (%s,'bounced','cli',now())",(row['id'],))
    with connection(read_only=True) as db:
        with pytest.raises(Refused,match='recipient_bounced'):
            policy.recipient(db,email,{},None,campaign=False,purpose='personal')


def test_personal_send_does_not_resubscribe(unsub):
    env,email=unsub
    with connection(read_only=True) as db,db.cursor() as cur:
        policy.recipient(db,email,{},None,campaign=False,purpose='personal')
        cur.execute("select status from crm_subscriptions where person_id=%s",(env+'0',))
        assert cur.fetchall()==[('Opted out',)]
