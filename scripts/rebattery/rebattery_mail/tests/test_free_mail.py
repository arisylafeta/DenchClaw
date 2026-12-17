"""The one free-mail list: whole-domain matching, and every script that used its own copy now agrees with it."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import bulk_trade_inbox_check as check  # noqa: E402
import buyer_email_mine  # noqa: E402
import demand_lifecycle  # noqa: E402
import relay_people  # noqa: E402
import relay_scan  # noqa: E402
from rebattery_mail import free_mail  # noqa: E402
from rebattery_mail.crm_visibility import is_common_email_provider  # noqa: E402
from rebattery_mail.owner import is_free_mail_domain as owner_free  # noqa: E402,F401

CONSUMER = ('gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.co.uk', 'live.com', 'msn.com', 'yahoo.co.uk',
            'yahoo.fr', 'ymail.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'protonmail.com', 'proton.me',
            'pm.me', 'gmx.de', 'gmx.net', 'web.de', 't-online.de', 'freenet.de', 'orange.fr', 'wanadoo.fr', 'free.fr',
            'laposte.net', 'sfr.fr', 'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'sky.com', 'btinternet.com',
            'btopenworld.com', 'virginmedia.com', 'talktalk.net', 'ntlworld.com', 'blueyonder.co.uk', 'mail.ru',
            'yandex.ru', 'qq.com', '163.com', '126.com', 'seznam.cz', 'wp.pl', 'o2.pl', 'interia.pl', 'onet.pl',
            'zoho.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'ukr.net', 'i.ua')
COMPANY = ('mail.acme.com', 'web.acme.io', 'me.acme.com', 'pm.acme.com', 'live.acme.de', 'free.acme.fr', 'sky.acme.com',
           'acme.com', 'gmail.acme.com', 'yahoo.battery.example', 'gmail.com.evil.example', 'notgmail.com', 'battery.example')


class FreeMailListTests(unittest.TestCase):
    def test_common_consumer_providers_are_free_mail(self):
        for domain in CONSUMER:
            self.assertTrue(free_mail.is_free_mail_domain(domain), domain)
            self.assertTrue(is_common_email_provider(domain), domain)

    def test_company_subdomains_and_lookalikes_are_not(self):
        for domain in COMPANY:
            self.assertFalse(free_mail.is_free_mail_domain(domain), domain)
            self.assertFalse(is_common_email_provider(domain), domain)

    def test_case_trailing_dot_and_full_addresses(self):
        self.assertTrue(free_mail.is_free_mail_domain('GMAIL.COM.'))
        self.assertTrue(free_mail.is_free_mail_domain('Seller@Gmail.com'))
        self.assertFalse(free_mail.is_free_mail_domain('seller@mail.acme.com'))
        self.assertFalse(free_mail.is_free_mail_domain(''))
        self.assertFalse(free_mail.is_free_mail_domain(None))

    def test_no_domain_still_counts_as_common_for_the_mail_sync(self):
        self.assertTrue(is_common_email_provider(''))
        self.assertTrue(is_common_email_provider(None))


class EveryCopyUsesTheListTests(unittest.TestCase):
    def test_relay_scan_and_voice_study_share_the_set(self):
        self.assertIs(relay_scan.FREEMAIL, free_mail.FREE_MAIL_DOMAINS)
        self.assertIsNone(relay_scan.company_from_domain('seller@ymail.com'))
        self.assertEqual(relay_scan.company_from_domain('x@mail.acme.com'), 'Acme')

    def test_relay_people_personal(self):
        self.assertTrue(relay_people.personal('a@btopenworld.com'))
        self.assertFalse(relay_people.personal('a@mail.acme.com'))

    def test_demand_lifecycle_anon_check_reads_the_list(self):
        self.assertTrue(demand_lifecycle.is_free_mail_domain('a@sky.com'))
        self.assertFalse(demand_lifecycle.is_free_mail_domain('a@mail.acme.com'))

    def test_owner_sender_company_never_uses_a_free_mail_domain(self):
        self.assertTrue(owner_free('libero.it'))
        self.assertFalse(owner_free('me.acme.com'))

    def test_buyer_email_mine_skips_free_mail_pseudo_companies_only(self):
        class Cur:
            def execute(self, *a):
                pass

            def fetchall(self):
                body = 'we are buying battery packs, price per kWh offer, deal'
                return [{'id': 'a', 'name': 'ymail.com', 'body': body}, {'id': 'b', 'name': 'mail.acme.com', 'body': body}]
        hits = buyer_email_mine.busiest(Cur(), 'm', 5, [])
        self.assertNotIn('a', hits)

    def test_inbox_check_module_imports_the_shared_function(self):
        self.assertIs(check.is_free_mail_domain, free_mail.is_free_mail_domain)


if __name__ == '__main__':
    unittest.main()
