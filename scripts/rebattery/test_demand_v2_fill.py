"""Migration 144: a paid deal fills its demand line; a part fill or a standing line stays open.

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


def line(cur, qty_max=None, repeat=False, intent="request", unit_kwh=None):
    cur.execute("select id from crm_companies where name = 'Fill test buyer' order by created_at desc limit 1")
    company = cur.fetchone()[0]
    lid = f"fill_{uuid.uuid4().hex[:8]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context, qty_max, qty_min,
                     qty_unit, qty_source, repeat, repeat_quote, unit_kwh)
                   values (%s, 'demand', 'Fill test buyer', %s, 'Toyota Proace 50 kWh packs', 'open',
                     %s::jsonb, '{}'::jsonb, %s, %s, %s, %s, %s, %s, %s)""",
                (lid, company, json.dumps({"intent": intent, "basis": "stated"} if intent == "standing" else {"intent": intent}), qty_max, qty_max, "packs" if qty_max else None,
                 "buyer" if qty_max else None, repeat, "we take 10 a month" if repeat else None, unit_kwh))
    return lid


def deal(cur, lid, stage, quantity=None, unit="pack", counterpart=None):
    oid = f"fill_o_{uuid.uuid4().hex[:8]}"
    terms = {"quantity": str(quantity), "unit": unit} if quantity is not None else {}
    cur.execute("""insert into crm_bulk_offers (id, bulk_listing_id, counterpart_id, role, name, stage, terms)
                   values (%s, %s, %s, 'counterparty', 'Deal', 'negotiating', %s::jsonb)""",
                (oid, lid, counterpart, json.dumps(terms)))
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


def test_a_standing_ask_not_yet_reviewed_for_repeat_stays_open(cur):
    lid = line(cur, intent="standing")
    deal(cur, lid, "paid")
    assert state(cur, lid) == ("open", None, "open")
    cur.execute("select standing from demand_v where id = %s", (lid,))
    assert cur.fetchone()[0] is True


def test_a_deal_counted_in_kwh_fills_a_packs_line_only_through_the_pack_size(cur):
    lid = line(cur, qty_max=20)
    deal(cur, lid, "paid", 300, unit="kWh")  # about 5 packs, but the line has no pack size: it cannot be told
    assert state(cur, lid) == ("open", None, "open")
    cur.execute("select filled_qty from demand_v where id = %s", (lid,))
    assert cur.fetchone()[0] is None
    sized = line(cur, qty_max=20, unit_kwh=60)
    deal(cur, sized, "paid", 300, unit="kWh")
    assert state(cur, sized) == ("open", None, "open")
    deal(cur, sized, "paid", 900, unit="kWh")
    assert state(cur, sized) == ("closed", "bought_from_us", "filled")


def test_a_deal_on_the_supply_side_that_names_the_line_as_counterpart_fills_it(cur):
    lid = line(cur, qty_max=4)
    sid = f"fill_s_{uuid.uuid4().hex[:8]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, summary, status, spec, context)
                   values (%s, 'supply', 'Fill test seller', 'Proace packs', 'open', '{}'::jsonb, '{}'::jsonb)""", (sid,))
    deal(cur, sid, "paid", 4, counterpart=lid)
    assert state(cur, lid) == ("closed", "bought_from_us", "filled")


def test_paid_then_complete_counts_the_deal_once(cur):
    lid = line(cur, qty_max=18)
    oid = deal(cur, lid, "paid", 6)
    cur.execute("update crm_bulk_offers set stage = 'complete' where id = %s", (oid,))
    assert state(cur, lid) == ("open", None, "open")
    cur.execute("select filled_qty, deals_paid from demand_v where id = %s", (lid,))
    assert cur.fetchone() == (6, 1)


# Expiry job: only a request whose question went unanswered 21 days closes, as Not filled (no reply) ------------------

@pytest.fixture
def dict_cur():
    import psycopg2
    import psycopg2.extras
    conn = psycopg2.connect(DB)
    cursor = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    cursor.execute("insert into crm_companies (id, name) values ('exp_co', 'Expiry test buyer')")
    yield cursor
    conn.rollback()
    conn.close()


def asked_line(cur, status="qualifying", asked=None, confirmed=None, intent="request", repeat=False):
    lid = f"exp_{uuid.uuid4().hex[:8]}"
    spec = {"intent": intent}
    if intent == "standing":
        spec["basis"] = "stated"
    if asked:
        spec["qualify_asked_on"] = asked
    if confirmed:
        spec["confirmed_on"] = confirmed
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context, repeat, repeat_quote)
                   values (%s, 'demand', 'Expiry test buyer', 'exp_co', 'Toyota Proace 50 kWh packs', %s, %s::jsonb, '{}'::jsonb, %s, %s)""",
                (lid, status, json.dumps(spec), repeat, "we take 10 a month" if repeat else None))
    return lid


def outcome(cur, lid):
    cur.execute("select status, closed_reason, demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,))
    return tuple(cur.fetchone().values())


def test_expiry_closes_an_unanswered_request_as_not_filled_no_reply_and_leaves_the_rest(dict_cur):
    import datetime as dt
    from demand_lifecycle import expire_demand
    cur = dict_cur
    unanswered = asked_line(cur, asked="2026-11-26")                       # 21 days ago
    recent = asked_line(cur, asked="2026-11-27")                           # 20 days ago
    answered = asked_line(cur, asked="2026-11-01", confirmed="2026-11-20")  # the buyer replied after the question
    not_sent = asked_line(cur)                                              # qualifying, question never sent
    plain_open = asked_line(cur, status="open")
    standing = asked_line(cur, asked="2026-10-01", intent="standing")
    repeat = asked_line(cur, asked="2026-10-01", repeat=True)
    changes = expire_demand(cur, dt.date(2026, 12, 17))
    assert outcome(cur, unanswered) == ("closed", "expired", "not_filled", "no_reply")
    assert outcome(cur, recent) == ("qualifying", None, "open", None)
    assert outcome(cur, answered) == ("qualifying", None, "open", None)
    assert outcome(cur, not_sent) == ("qualifying", None, "open", None)
    assert outcome(cur, plain_open) == ("open", None, "open", None)
    assert outcome(cur, standing) == ("qualifying", None, "open", None)
    assert outcome(cur, repeat) == ("qualifying", None, "open", None)
    mine = {c["id"]: c["action"] for c in changes if c["id"] in {unanswered, recent, answered, not_sent, plain_open, standing, repeat}}
    assert mine == {unanswered: "expired", not_sent: "question_not_sent"}


def test_a_line_the_backfill_has_not_reached_is_not_filled_by_a_paid_deal(cur):
    # why 144 needs the backfill applied: demand_status is still null, so the trigger leaves the line alone
    lid = line(cur)
    cur.execute("update crm_bulk_listings set demand_status = null where id = %s", (lid,))
    deal(cur, lid, "paid")
    assert state(cur, lid) == ("open", None, None)


def test_144_refuses_to_run_before_the_backfill(cur):
    import re
    import psycopg2
    from pathlib import Path
    sql = next(Path(__file__).resolve().parents[2].glob("apps/web/lib/crm-postgres/migrations/144_*.sql")).read_text()
    guard = re.search(r"\ndo \$\$.*?end \$\$;", sql, re.S).group(0)
    cur.execute("select count(*) from crm_bulk_listings where kind = 'demand' and demand_status is null")
    before = cur.fetchone()[0]
    cur.execute(guard)  # every row has a status: nothing to say
    lid = line(cur)
    cur.execute("update crm_bulk_listings set demand_status = null where id = %s", (lid,))
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.Error) as err:
        cur.execute(guard)
    cur.execute("rollback to savepoint s")
    assert f"run demand_v2_backfill.py --apply before 144: {before + 1} demand rows have no demand_status" in str(err.value)
