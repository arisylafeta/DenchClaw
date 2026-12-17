"""CRM entry rules: who a mail thread may add to the CRM (fake messages and a fake Gmail only, nothing is sent)."""
import os
import unittest

import psycopg2
import pytest
from rebattery_mail.crm_visibility import entry_parties, entry_skip_reason, ensure_person, parse_email_addresses
from rebattery_mail.gmail_sync import sync_gmail
from rebattery_mail.tests.test_read_sync import FakeGmail, gmail


class SkipReasonTests(unittest.TestCase):
    def test_our_own_domain_is_never_added_even_when_labelled(self):
        for email in ('sean@rebattery.io', 'accounts@rebattery.io', 'x@mail.rebattery.io', 'SEAN+crm@Rebattery.io'):
            self.assertEqual(entry_skip_reason(email), 'own-domain', email)
            self.assertEqual(entry_skip_reason(email, labelled=True), 'own-domain', email)

    def test_shared_and_no_reply_inboxes_are_skipped_unless_labelled(self):
        for local in ('info', 'sales', 'support', 'noreply', 'no-reply', 'notifications', 'accounts', 'billing', 'invoices',
                      'hello', 'contact', 'office', 'team', 'news', 'parts'):
            self.assertEqual(entry_skip_reason(f'{local}@battery.test'), 'shared-inbox', local)
            self.assertIsNone(entry_skip_reason(f'{local}@battery.test', labelled=True), local)

    def test_carriers_are_skipped_unless_labelled(self):
        for email in ('track@dhl.com', 'a@express.dhl.com', 'b@ups.com', 'c@fedex.com', 'd@dpd.co.uk'):
            self.assertEqual(entry_skip_reason(email), 'carrier', email)
            self.assertIsNone(entry_skip_reason(email, labelled=True), email)

    def test_people_at_ordinary_companies_and_lookalikes_pass(self):
        for email in ('jane@battery.test', 'infos@battery.test', 'jane.info@battery.test', 'a@notdhl.com', 'a@dhl.com.evil.test',
                      'a@gmail.com'):
            self.assertIsNone(entry_skip_reason(email), email)

    def test_an_address_without_a_domain_is_refused(self):
        self.assertEqual(entry_skip_reason('not-an-address'), 'no-address')


class EntryPartiesTests(unittest.TestCase):
    sender = parse_email_addresses('Buyer <buyer@battery.test>')
    to = parse_email_addresses('Alex <alex@rebattery.io>, Other <other@battery.test>')
    cc = parse_email_addresses('Copied <copied@battery.test>')

    def emails(self, direction, labelled):
        return [e for _, e in entry_parties(direction, self.sender, self.to, self.cc, labelled)]

    def test_inbound_adds_the_sender_only(self):
        self.assertEqual(self.emails('inbound', False), ['buyer@battery.test'])

    def test_outbound_adds_the_to_recipients_only(self):
        self.assertEqual(self.emails('outbound', False), ['alex@rebattery.io', 'other@battery.test'])

    def test_cc_is_added_only_on_a_crm_labelled_thread(self):
        self.assertEqual(self.emails('inbound', True), ['buyer@battery.test', 'copied@battery.test'])
        self.assertEqual(self.emails('outbound', True), ['alex@rebattery.io', 'other@battery.test', 'copied@battery.test'])


class FakeCursor:
    def __init__(self):
        self.statements = []
    def execute(self, sql, params=None):
        self.statements.append(sql)
    def fetchone(self):
        return None


class EnsurePersonTests(unittest.TestCase):
    def add(self, email, labelled=False, people=None):
        cur, stats = FakeCursor(), {'auto_created': 0}
        result = ensure_person(cur, 'Name', email, people if people is not None else {}, set(), {}, stats, {'battery.test': 'co'}, labelled)
        return result, cur.statements, stats

    def test_skipped_addresses_touch_nothing(self):
        for email, labelled in (('sean@rebattery.io', True), ('info@battery.test', False), ('x@dhl.com', False)):
            result, statements, stats = self.add(email, labelled)
            self.assertEqual((result, statements, stats['auto_created']), ((None, False), [], 0), email)

    def test_an_ordinary_person_at_a_known_company_is_added(self):
        result, statements, stats = self.add('jane@battery.test')
        self.assertTrue(result[1])
        self.assertEqual(stats['auto_created'], 1)

    def test_a_person_already_in_the_crm_is_returned_not_re_added(self):
        result, statements, _ = self.add('info@battery.test', people={'info@battery.test': 'p1'})
        self.assertEqual((result, statements), (('p1', False), []))


@pytest.mark.usefixtures('db_after_cutover')
class SyncTests(unittest.TestCase):
    """The ensure_person loop in gmail_sync, against the disposable mail database and a fake Gmail."""

    def setUp(self):
        self.db = psycopg2.connect(os.environ.get('DENCH_MAIL_DSN', ''))
        self.addCleanup(self.db.close)
        self.addCleanup(self.db.rollback)
        with self.db.cursor() as cur:
            cur.execute("insert into crm_users(email,password_hash) values('alex@rebattery.io','synthetic-only') on conflict(email) do update set is_active=true")
            for cid, domain in (('entry-co', 'battery.test'), ('entry-dhl', 'dhl.com'), ('entry-own', 'rebattery.io')):
                cur.execute("insert into crm_companies(id,name,domain) values(%s,%s,%s) on conflict(id) do nothing", (cid, domain, domain))

    def emails(self):
        with self.db.cursor() as cur:
            cur.execute("select email from crm_people where id like 'person_email_%' order by email")
            return [r[0] for r in cur.fetchall()]

    def run_sync(self, messages, crm=(), triage=()):
        sync_gmail(self.db, 'alex@rebattery.io', apply=True, driver=FakeGmail(messages, crm=crm, triage=triage))

    def test_inbound_adds_the_sender_but_not_people_copied_in(self):
        self.run_sync({'m': gmail('m', sender='Buyer <buyer@battery.test>', to='alex@rebattery.io, other@battery.test',
                                  **{'labels': ['INBOX']})}, triage=['m'])
        self.assertEqual(self.emails(), ['buyer@battery.test'])

    def test_cc_enters_only_on_a_crm_labelled_thread(self):
        message = gmail('m', sender='Buyer <buyer@battery.test>')
        message['headers']['cc'] = 'Copied <copied@battery.test>'
        self.run_sync({'m': message}, triage=['m'])
        self.assertEqual(self.emails(), ['buyer@battery.test'])
        labelled = gmail('l', sender='Buyer2 <buyer2@battery.test>', thread_id='thread-2')
        labelled['headers']['cc'] = 'Copied2 <copied2@battery.test>'
        self.run_sync({'l': labelled}, crm=['l'])
        self.assertEqual(self.emails(), ['buyer2@battery.test', 'buyer@battery.test', 'copied2@battery.test'])

    def test_outbound_adds_to_recipients_only(self):
        message = gmail('o', sender='Alex <alex@rebattery.io>', to='Target <target@battery.test>', labels=['SENT'])
        message['headers']['cc'] = 'Copied <copied@battery.test>'
        self.run_sync({'o': message}, triage=['o'])
        self.assertEqual(self.emails(), ['target@battery.test'])

    def test_shared_inbox_and_carrier_senders_stay_out_unless_labelled(self):
        messages = {'s': gmail('s', sender='Info <info@battery.test>', thread_id='t-s'),
                    'c': gmail('c', sender='Tracking <noreply@dhl.com>', thread_id='t-c'),
                    'd': gmail('d', sender='Pickup <pickup@dhl.com>', thread_id='t-d')}
        self.run_sync(messages, triage=['s', 'c', 'd'])
        self.assertEqual(self.emails(), [])
        self.run_sync(messages, crm=['s', 'd'], triage=['s', 'c', 'd'])
        self.assertEqual(self.emails(), ['info@battery.test', 'pickup@dhl.com'])

    def test_our_own_domain_is_never_added_even_on_a_crm_thread(self):
        message = gmail('own', sender='Sean <sean@rebattery.io>', to='alex@rebattery.io')
        self.run_sync({'own': message}, crm=['own'])
        self.assertEqual(self.emails(), [])

    def test_dry_run_counts_what_the_apply_would_add(self):
        messages = {'a': gmail('a', sender='Buyer <buyer@battery.test>', thread_id='t-a'),
                    'b': gmail('b', sender='Info <info@battery.test>', thread_id='t-b')}
        result = sync_gmail(self.db, 'alex@rebattery.io', apply=False, driver=FakeGmail(messages, triage=['a', 'b']))
        self.assertEqual(result['counts']['auto_created'], 1)
