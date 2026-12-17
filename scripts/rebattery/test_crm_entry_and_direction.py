"""Migration 146: message direction on mail and WhatsApp activity rows, and Prospect to Active on the first inbound.

Runs only against the disposable CRM test database (scripts/rebattery/crm-test-db.sh up), which has every migration.
Everything rolls back.
"""
import json
import os
import re
import uuid
from pathlib import Path

import pytest

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")
MIGRATION = Path(__file__).resolve().parents[2] / "apps/web/lib/crm-postgres/migrations/146_crm_entry_and_direction.sql"


@pytest.fixture
def cur():
    import psycopg2
    conn = psycopg2.connect(DB)
    cursor = conn.cursor()
    yield cursor
    conn.rollback()
    conn.close()


def uid():
    return uuid.uuid4().hex[:8]


def company(cur, state):
    cid = f"co_{uid()}"
    cur.execute("insert into crm_companies (id, name, account_state) values (%s, 'Entry test', %s)", (cid, state))
    return cid


def person(cur, company_id, email=None):
    pid = f"pe_{uid()}"
    cur.execute("insert into crm_people (id, full_name, email, company_id) values (%s, 'Test', %s, %s)",
                (pid, email or f"{pid}@entry.test", company_id))
    return pid, email or f"{pid}@entry.test"


def mail(cur, direction="inbound", from_person=None, from_email=None):
    mid = f"mm_{uid()}"
    cur.execute("""insert into mail_message (id, direction, transport, purpose, state, from_email, from_person_id)
                   values (%s, %s, 'gmail', %s, %s, %s, %s)""",
                (mid, direction, None if direction == "inbound" else "personal",
                 "received" if direction == "inbound" else "accepted", from_email, from_person))
    return mid


def state(cur, company_id):
    cur.execute("select account_state from crm_companies where id = %s", (company_id,))
    return cur.fetchone()[0]


# Prospect to Active

def test_first_inbound_email_from_a_known_person_turns_a_prospect_active(cur):
    co = company(cur, "prospect")
    pid, _ = person(cur, co)
    mail(cur, "inbound", from_person=pid)
    assert state(cur, co) == "active"


def test_inbound_email_matches_the_sender_by_address_when_no_person_is_linked(cur):
    # Postmark inbound writes only from_email
    co = company(cur, "prospect")
    _, email = person(cur, co, "Buyer.One@entry.test")
    mail(cur, "inbound", from_email="buyer.one@entry.test")
    assert state(cur, co) == "active"


def test_our_own_outbound_email_does_not_activate(cur):
    co = company(cur, "prospect")
    pid, email = person(cur, co)
    mail(cur, "outbound", from_person=pid, from_email=email)
    assert state(cur, co) == "prospect"


def test_archived_and_active_companies_are_untouched(cur):
    archived, active = company(cur, "archived"), company(cur, "active")
    for co in (archived, active):
        pid, _ = person(cur, co)
        mail(cur, "inbound", from_person=pid)
    assert (state(cur, archived), state(cur, active)) == ("archived", "active")


def test_a_sender_filled_in_later_still_activates(cur):
    co = company(cur, "prospect")
    pid, _ = person(cur, co)
    mid = mail(cur, "inbound")
    assert state(cur, co) == "prospect"
    cur.execute("update mail_message set from_person_id = %s where id = %s", (pid, mid))
    assert state(cur, co) == "active"


def test_an_unknown_or_company_less_sender_changes_nothing(cur):
    other = company(cur, "prospect")
    person(cur, other)
    mail(cur, "inbound", from_email="nobody@nowhere.test")
    pid, _ = person(cur, None)
    mail(cur, "inbound", from_person=pid)
    assert state(cur, other) == "prospect"


def whatsapp_identity(cur, company_id=None, person_id=None):
    account = f"wa_{uid()}"
    ident = f"id_{uid()}"
    cur.execute("insert into whatsapp_account (id, account_jid) values (%s, %s)", (account, account + "@s.whatsapp.net"))
    cur.execute("insert into whatsapp_identity (id, account_id, canonical_jid) values (%s, %s, %s)", (ident, account, ident + "@s.whatsapp.net"))
    cur.execute("""insert into whatsapp_identity_link (id, account_id, identity_id, person_id, company_id, method, confidence, evidence, actor)
                   values (%s, %s, %s, %s, %s, 'manual', 'confirmed', '{}', 'test')""",
                (f"l_{uid()}", account, ident, person_id, company_id))
    thread = f"th_{uid()}"
    cur.execute("""insert into whatsapp_thread (id, account_id, canonical_chat_id, identity_id, kind, first_captured_at, last_captured_at)
                   values (%s, %s, %s, %s, 'direct', now(), now())""", (thread, account, thread, ident))
    return account, ident, thread


def whatsapp(cur, account, thread, direction, sender=None):
    wid = f"wm_{uid()}"
    cur.execute("""insert into whatsapp_message (id, account_id, thread_id, provider_message_id, sender_identity_id, direction, captured_at)
                   values (%s, %s, %s, %s, %s, %s, now())""", (wid, account, thread, wid, sender, direction))
    return wid


def test_first_inbound_whatsapp_turns_a_prospect_active_through_the_company_link(cur):
    co = company(cur, "prospect")
    account, ident, thread = whatsapp_identity(cur, company_id=co)
    whatsapp(cur, account, thread, "outbound")
    assert state(cur, co) == "prospect"
    whatsapp(cur, account, thread, "inbound")
    assert state(cur, co) == "active"


def test_whatsapp_through_a_person_link_uses_their_company(cur):
    co = company(cur, "prospect")
    pid, _ = person(cur, co)
    account, ident, thread = whatsapp_identity(cur, person_id=pid)
    whatsapp(cur, account, thread, "inbound", sender=ident)
    assert state(cur, co) == "active"


def test_whatsapp_never_moves_an_archived_company(cur):
    co = company(cur, "archived")
    account, ident, thread = whatsapp_identity(cur, company_id=co)
    whatsapp(cur, account, thread, "inbound")
    assert state(cur, co) == "archived"


def test_inbound_does_not_touch_last_confirmed_on_of_a_standing_line(cur):
    co = company(cur, "prospect")
    pid, _ = person(cur, co)
    lid = f"ln_{uid()}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context, repeat, repeat_quote, last_confirmed_on)
                   values (%s, 'demand', 'Entry test', %s, 'Packs', 'open', '{"intent":"standing","basis":"stated"}'::jsonb, '{}'::jsonb, true, 'we take 10 a month', '2026-09-01')""",
                (lid, co))
    mail(cur, "inbound", from_person=pid)
    cur.execute("select last_confirmed_on::text from crm_bulk_listings where id = %s", (lid,))
    assert cur.fetchone()[0] == "2026-09-01"


# Direction on activity rows

def listing(cur):
    co = company(cur, "active")
    lid = f"ln_{uid()}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context)
                   values (%s, 'demand', 'Entry test', %s, 'Packs', 'open', '{}'::jsonb, '{}'::jsonb)""", (lid, co))
    return lid


def activity(cur, lid, kind, ref_kind=None, ref_id=None, data=None):
    cur.execute("""insert into crm_bulk_listing_activity (bulk_listing_id, kind, title, ref_kind, ref_id, data)
                   values (%s, %s, 'Row', %s, %s, %s::jsonb) returning id""", (lid, kind, ref_kind, ref_id, json.dumps(data or {})))
    return cur.fetchone()[0]


def direction_of(cur, row_id):
    cur.execute("select direction from crm_bulk_listing_activity where id = %s", (row_id,))
    return cur.fetchone()[0]


def backfill_sql():
    text = MIGRATION.read_text()
    return re.search(r"with d as \(.*?;", text, re.S).group(0)


def test_backfill_works_out_the_direction_once_per_row():
    assert backfill_sql().count("crm_activity_direction(") == 1


def test_new_mail_row_takes_the_direction_of_its_stored_message(cur):
    lid = listing(cur)
    inbound, outbound = mail(cur, "inbound"), mail(cur, "outbound")
    assert direction_of(cur, activity(cur, lid, "mail", "email", inbound)) == "inbound"
    assert direction_of(cur, activity(cur, lid, "mail", "email", outbound)) == "outbound"


def test_stored_message_beats_a_wrong_typed_direction(cur):
    lid = listing(cur)
    outbound = mail(cur, "outbound")
    assert direction_of(cur, activity(cur, lid, "mail", "email", outbound, {"direction": "inbound", "state": "received"})) == "outbound"


def test_without_a_message_the_writers_direction_then_state_is_used(cur):
    lid = listing(cur)
    assert direction_of(cur, activity(cur, lid, "mail", data={"direction": "inbound"})) == "inbound"
    assert direction_of(cur, activity(cur, lid, "mail", data={"state": "sent"})) == "outbound"
    assert direction_of(cur, activity(cur, lid, "mail", data={"state": "draft"})) is None


def test_other_kinds_get_no_direction(cur):
    lid = listing(cur)
    assert direction_of(cur, activity(cur, lid, "note", data={"direction": "inbound"})) is None


def test_whatsapp_row_follows_its_message_by_either_reference(cur):
    lid = listing(cur)
    account, ident, thread = whatsapp_identity(cur, company_id=company(cur, "active"))
    wa_in, wa_out = whatsapp(cur, account, thread, "inbound"), whatsapp(cur, account, thread, "outbound")
    assert direction_of(cur, activity(cur, lid, "whatsapp", data={"whatsapp_message_id": wa_in})) == "inbound"
    assert direction_of(cur, activity(cur, lid, "whatsapp", data={"source_ref": f"whatsapp:message:{wa_out}"})) == "outbound"


def test_a_gmail_id_held_by_two_mailboxes_that_disagree_is_not_guessed(cur):
    lid = listing(cur)
    gid = f"g_{uid()}"
    for direction in ("inbound", "outbound"):
        mid = mail(cur, direction)
        cur.execute("update mail_message set gmail_message_id = %s where id = %s", (gid, mid))
    assert direction_of(cur, activity(cur, lid, "mail", data={"gmail_message_id": gid})) is None


def test_backfill_sets_only_what_a_stored_message_proves(cur):
    lid = listing(cur)
    cur.execute("alter table crm_bulk_listing_activity disable trigger crm_activity_set_direction")
    proven = activity(cur, lid, "mail", "email", mail(cur, "outbound"), {"direction": "inbound"})
    typed_only = activity(cur, lid, "mail", data={"direction": "inbound"})
    by_gmail_id = None
    gid = f"g_{uid()}"
    mid = mail(cur, "inbound")
    cur.execute("update mail_message set gmail_message_id = %s where id = %s", (gid, mid))
    by_gmail_id = activity(cur, lid, "mail", data={"gmail_message_id": gid})
    note = activity(cur, lid, "note")
    cur.execute("alter table crm_bulk_listing_activity enable trigger crm_activity_set_direction")
    assert [direction_of(cur, r) for r in (proven, typed_only, by_gmail_id, note)] == [None] * 4
    cur.execute(backfill_sql())
    assert [direction_of(cur, r) for r in (proven, typed_only, by_gmail_id, note)] == ["outbound", None, "inbound", None]
    cur.execute(backfill_sql())  # idempotent
    assert direction_of(cur, proven) == "outbound"
