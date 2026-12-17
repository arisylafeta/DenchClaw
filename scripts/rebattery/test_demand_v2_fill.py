"""Migration 144: a paid deal fills its demand line; a part fill or a repeat line stays open.

Runs only against the disposable CRM test database (scripts/rebattery/crm-test-db.sh up), which has every migration.
"""
import json
import os
import uuid

import pytest

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")


@pytest.fixture
def cur():
    import psycopg2
    conn = psycopg2.connect(DB)
    cursor = conn.cursor()
    cursor.execute("insert into crm_companies (id, name) values (%s, 'Fill test buyer')", (f"fill_co_{uuid.uuid4().hex[:6]}",))
    yield cursor
    conn.rollback()
    conn.close()


def line(cur, qty_max=None, repeat=False):
    cur.execute("select id from crm_companies where name = 'Fill test buyer' order by created_at desc limit 1")
    company = cur.fetchone()[0]
    lid = f"fill_{uuid.uuid4().hex[:8]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context, qty_max, qty_min,
                     qty_unit, qty_source, repeat, repeat_quote)
                   values (%s, 'demand', 'Fill test buyer', %s, 'Toyota Proace 50 kWh packs', 'open',
                     '{"intent": "request"}'::jsonb, '{}'::jsonb, %s, %s, %s, %s, %s, %s)""",
                (lid, company, qty_max, qty_max, "packs" if qty_max else None, "buyer" if qty_max else None, repeat,
                 "we take 10 a month" if repeat else None))
    return lid


def deal(cur, lid, stage, quantity=None):
    oid = f"fill_o_{uuid.uuid4().hex[:8]}"
    terms = {"quantity": str(quantity)} if quantity is not None else {}
    cur.execute("""insert into crm_bulk_offers (id, bulk_listing_id, role, name, stage, terms)
                   values (%s, %s, 'counterparty', 'Deal', 'negotiating', %s::jsonb)""", (oid, lid, json.dumps(terms)))
    cur.execute("update crm_bulk_offers set stage = %s where id = %s", (stage, oid))
    return oid


def state(cur, lid):
    cur.execute("select status, closed_reason, demand_status from crm_bulk_listings where id = %s", (lid,))
    return cur.fetchone()


def test_a_paid_deal_fills_a_line_with_no_quantity_and_closes_it_as_bought(cur):
    lid = line(cur)
    deal(cur, lid, "paid")
    assert state(cur, lid) == ("closed", "bought_from_us", "filled")


def test_a_part_fill_stays_open_until_the_quantity_is_paid(cur):
    lid = line(cur, qty_max=18)
    deal(cur, lid, "paid", 6)
    assert state(cur, lid) == ("open", None, "open")
    cur.execute("select filled_qty, remaining_qty from demand_v where id = %s", (lid,))
    assert cur.fetchone() == (6, 12)
    deal(cur, lid, "complete", 12)
    assert state(cur, lid) == ("closed", "bought_from_us", "filled")


def test_a_deal_with_no_quantity_does_not_close_a_line_that_asked_for_one(cur):
    lid = line(cur, qty_max=18)
    deal(cur, lid, "paid")
    assert state(cur, lid) == ("open", None, "open")


def test_a_repeat_line_stays_open_and_counts_the_deal_as_the_buyers_word(cur):
    lid = line(cur, qty_max=10, repeat=True)
    cur.execute("update crm_bulk_listings set last_confirmed_on = '2026-01-01' where id = %s", (lid,))
    deal(cur, lid, "paid", 10)
    assert state(cur, lid) == ("open", None, "open")
    cur.execute("select last_confirmed_on = current_date from crm_bulk_listings where id = %s", (lid,))
    assert cur.fetchone()[0] is True


def test_an_offer_short_of_paid_changes_nothing(cur):
    lid = line(cur)
    deal(cur, lid, "invoiced")
    assert state(cur, lid) == ("open", None, "open")


def test_an_offer_put_back_to_paid_from_lost_is_no_new_payment(cur):
    lid = line(cur)
    oid = deal(cur, lid, "lost")
    cur.execute("update crm_bulk_offers set stage = 'paid' where id = %s", (oid,))
    assert state(cur, lid) == ("open", None, "open")
