"""Migration 149 (the D tier from deals and demand lines) and scripts/rebattery/outreach_tier_preview.py.

Runs only against the disposable CRM test database (scripts/rebattery/crm-test-db.sh up), which has every migration.
Each test rolls back. Companies are made in the test, so the database being empty of real ones does not matter.
"""
import datetime
import json
import os
import uuid

import pytest

import outreach_tier_preview as preview

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")


@pytest.fixture
def conn():
    import psycopg2
    connection = psycopg2.connect(DB)
    yield connection
    connection.rollback()
    connection.close()


@pytest.fixture
def cur(conn):
    return conn.cursor()


def uid(prefix):
    return f"{prefix}_{uuid.uuid4().hex[:8]}"


def company(cur, contact=True, location=True, tier=None, manual=False, **columns):
    cid = uid("tier_co")
    cols = {"id": cid, "name": f"Tier test {cid}", "country": "DE" if location else None, "outreach_tier": tier,
            "outreach_tier_manual": manual, **columns}
    cur.execute(f"insert into crm_companies ({', '.join(cols)}) values ({', '.join(['%s'] * len(cols))})", list(cols.values()))
    if contact:
        cur.execute("insert into crm_people (id, company_id, email) values (%s, %s, %s)", (uid("tier_p"), cid, f"{cid}@example.com"))
    return cid


def request(cur, owner, basis="stated"):
    """A request header with the basis set on it (crm_demand_requests.basis, not the line's spec)."""
    rid = None
    extra = {"researched": ("evidence_url", "https://example.com/page"), "inferred": ("evidence_quote", "they run a fleet")}.get(basis)
    cols = ["ref", "company_id", "channel", "basis"] + ([extra[0]] if extra else [])
    vals = [uid("W-T"), owner, "research" if basis == "researched" else "email", basis] + ([extra[1]] if extra else [])
    cur.execute(f"insert into crm_demand_requests ({', '.join(cols)}) values ({', '.join(['%s'] * len(cols))}) returning id", vals)
    return cur.fetchone()[0]


def listing(cur, owner, kind="demand", demand_status="open", reason=None, standing=False, closed_reason=None, request_id=None):
    lid = uid("tier_l")
    status = "open" if demand_status == "open" or kind == "supply" else "closed"
    closed = closed_reason or (reason if status == "closed" else None)
    spec = {"intent": "standing", "basis": "stated"} if standing else {"intent": "request"}
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, closed_reason, spec, context, demand_status,
                     demand_status_reason, request_id) values (%s, %s, 'Tier test', %s, 'Toyota Proace 50 kWh packs', %s, %s, %s::jsonb, '{}'::jsonb, %s, %s, %s)""",
                (lid, kind, owner, status, closed, json.dumps(spec), demand_status if kind == "demand" else None,
                 reason if demand_status in ("not_filled", "archived") else None, request_id))
    return lid


def offer(cur, on_listing, stage, company_id=None, counterpart=None):
    oid = uid("tier_o")
    cur.execute("insert into crm_bulk_offers (id, bulk_listing_id, counterpart_id, company_id, role, name, stage) "
                "values (%s, %s, %s, %s, 'counterparty', 'Deal', 'negotiating')", (oid, on_listing, counterpart, company_id))
    cur.execute("update crm_bulk_offers set stage = %s where id = %s", (stage, oid))


def evidence(cur, cid):
    cur.execute("select evidence_tier, evidence_reason from crm_outreach_tier_evidence_v where company_id = %s", (cid,))
    return cur.fetchone()


def tier_of(cur, cid):
    return evidence(cur, cid)[0]


# D1: a paid or complete deal on either side -------------------------------------------------------------------------

@pytest.mark.parametrize("stage", ["paid", "complete"])
def test_a_paid_or_complete_deal_on_the_buyers_demand_line_is_d1(cur, stage):
    buyer = company(cur)
    line = listing(cur, buyer, demand_status="open")
    offer(cur, line, stage, company_id=buyer)
    assert evidence(cur, buyer) == ("D1", "Paid deal on record (1)")


def test_a_paid_deal_on_a_supply_listing_makes_both_sides_d1(cur):
    supplier, buyer = company(cur), company(cur)
    lot = listing(cur, supplier, kind="supply")
    offer(cur, lot, "paid", company_id=buyer)
    assert tier_of(cur, supplier) == "D1"
    assert tier_of(cur, buyer) == "D1"


def test_a_deal_paired_with_a_demand_line_counts_for_the_line_owner(cur):
    # the offer hangs on someone else's supply lot and points at the buyer's line (STN Power Systems in the live CRM)
    supplier, buyer, other = company(cur), company(cur), company(cur)
    lot = listing(cur, supplier, kind="supply")
    line = listing(cur, buyer)
    offer(cur, lot, "complete", company_id=other, counterpart=line)
    assert [tier_of(cur, c) for c in (supplier, buyer, other)] == ["D1", "D1", "D1"]


def test_the_customer_flag_alone_is_not_d1(cur):
    flagged = company(cur, customer=True)
    assert tier_of(cur, flagged) is None


def test_the_buyer_stage_customer_alone_is_not_d1(cur):
    assert tier_of(cur, company(cur, buyer_stage="Customer")) is None


def test_deals_short_of_payment_are_not_d1(cur):
    for stage in ("candidate", "offered", "negotiating", "contract_out", "declined", "lost"):
        buyer = company(cur)
        offer(cur, listing(cur, buyer), stage, company_id=buyer)
        assert tier_of(cur, buyer) != "D1", stage


def test_a_role_other_than_counterparty_is_not_a_deal(cur):
    buyer = company(cur)
    line = listing(cur, buyer)
    cur.execute("insert into crm_bulk_offers (id, bulk_listing_id, company_id, role, name, stage) values (%s, %s, %s, 'contact', 'C', 'paid')",
                (uid("tier_o"), line, buyer))
    assert tier_of(cur, buyer) != "D1"


def test_several_paid_deals_are_counted_once_each(cur):
    buyer, other = company(cur), company(cur)
    line = listing(cur, buyer)
    offer(cur, line, "paid", company_id=buyer)
    offer(cur, line, "complete", company_id=other)
    assert evidence(cur, buyer) == ("D1", "Paid deal on record (2)")


def test_a_marketplace_paid_deal_note_is_d1_until_a_person_unticks_customer(cur):
    marked = company(cur, notes="23 Nov 2026: marked Customer from a paid marketplace deal.")
    unticked = company(cur, notes="23 Nov 2026: marked Customer from a paid marketplace deal. 23 Nov 2026: Customer unticked (Alex): "
                                  "marketplace sellers and recyclers are suppliers to us, not customers.")
    assert evidence(cur, marked) == ("D1", "Paid marketplace deal (customer note)")
    assert tier_of(cur, unticked) is None


def test_excluded_and_archived_companies_get_no_evidence_tier_unless_they_paid(cur):
    for columns in ({"relationship_stage": "Excluded"}, {"buyer_workstream_status": "Excluded"}, {"account_state": "archived"}):
        quiet = company(cur, key_account=True, **columns)
        assert tier_of(cur, quiet) is None, columns
        paid = company(cur, **columns)
        offer(cur, listing(cur, paid), "paid", company_id=paid)
        assert tier_of(cur, paid) == "D1", columns


# D2 and D3: lines, signed deals, key account ------------------------------------------------------------------------

def test_a_signed_or_invoiced_deal_is_d2_with_contact_and_location_else_d3(cur):
    for stage in ("signed", "invoiced"):
        full, bare = company(cur), company(cur, contact=False, location=False)
        for c in (full, bare):
            offer(cur, listing(cur, c), stage, company_id=c)
        assert tier_of(cur, full) == "D2"
        assert evidence(cur, full)[1].startswith("Signed deal, not yet paid (1)")
        assert tier_of(cur, bare) == "D3"


def test_a_company_with_only_a_standing_line_is_d2(cur):
    buyer = company(cur)
    listing(cur, buyer, standing=True)
    assert evidence(cur, buyer) == ("D2", "Standing demand (1)")


def test_a_repeat_line_counts_as_standing(cur):
    buyer = company(cur)
    line = listing(cur, buyer)
    cur.execute("update crm_bulk_listings set repeat = true, repeat_quote = 'we take 10 a month' where id = %s", (line,))
    assert tier_of(cur, buyer) == "D2"


def test_a_standing_line_without_a_location_is_only_d3(cur):
    buyer = company(cur, location=False)
    listing(cur, buyer, standing=True)
    assert tier_of(cur, buyer) == "D3"


def test_an_ordinary_open_line_is_d3_and_needs_a_contact(cur):
    contactable, unreachable = company(cur), company(cur, contact=False)
    listing(cur, contactable)
    listing(cur, unreachable)
    assert evidence(cur, contactable) == ("D3", "Asked us 1 time, 1 product")
    assert tier_of(cur, unreachable) is None


def test_a_not_filled_line_still_shows_they_asked_but_an_archived_one_does_not(cur):
    asked, research = company(cur), company(cur)
    listing(cur, asked, demand_status="not_filled", reason="lapsed", closed_reason="expired")
    listing(cur, research, demand_status="archived", reason="research", closed_reason="research_profile")
    assert tier_of(cur, asked) == "D3"
    assert tier_of(cur, research) is None


def test_a_line_closed_as_bought_with_no_deal_is_d2_and_says_so(cur):
    buyer = company(cur)
    listing(cur, buyer, demand_status="filled", closed_reason="bought_from_us")
    assert evidence(cur, buyer) == ("D2", "Line closed as bought from us, no deal on record")


def test_an_archived_duplicate_that_kept_bought_from_us_is_not_a_fill(cur):
    buyer = company(cur)
    listing(cur, buyer, demand_status="archived", reason="duplicate", closed_reason="bought_from_us")
    assert tier_of(cur, buyer) is None


def test_the_reason_counts_requests_and_products_not_lines(cur):
    one, two = company(cur), company(cur)
    request_id = request(cur, one)
    for _ in range(3):
        listing(cur, one, request_id=request_id)
    for _ in range(2):
        listing(cur, two)
    assert evidence(cur, one) == ("D3", "Asked us 1 time, 3 products")
    assert evidence(cur, two) == ("D3", "Asked us 2 times, 2 products")


# Only stated demand counts (principle 3) -----------------------------------------------------------------------------

@pytest.mark.parametrize("basis", ["researched", "inferred"])
def test_a_researched_or_inferred_request_raises_no_tier(cur, basis):
    # lines are made open on purpose (the insert trigger would archive them): a later update can reopen one
    for kind in ("ordinary", "standing", "repeat", "bought", "closed_not_filled"):
        buyer = company(cur)
        rid = request(cur, buyer, basis)
        if kind == "bought":
            listing(cur, buyer, demand_status="filled", closed_reason="bought_from_us", request_id=rid)
        elif kind == "closed_not_filled":
            listing(cur, buyer, demand_status="not_filled", reason="lapsed", closed_reason="expired", request_id=rid)
        else:
            line = listing(cur, buyer, standing=(kind == "standing"), request_id=rid)
            if kind == "repeat":
                cur.execute("update crm_bulk_listings set repeat = true, repeat_quote = 'monthly' where id = %s", (line,))
        assert tier_of(cur, buyer) is None, (basis, kind)


def test_a_stated_line_beside_a_researched_one_counts_only_the_stated_one(cur):
    buyer = company(cur)
    listing(cur, buyer, standing=True, request_id=request(cur, buyer, "researched"))
    assert tier_of(cur, buyer) is None
    listing(cur, buyer, request_id=request(cur, buyer, "stated"))
    assert evidence(cur, buyer) == ("D3", "Asked us 1 time, 1 product")


def test_the_standing_rule_is_the_one_in_143(cur):
    cur.execute("select pg_get_viewdef('crm_outreach_tier_evidence_v'::regclass)")
    assert "demand_is_standing" in cur.fetchone()[0]


def test_a_key_account_is_d2_with_contact_and_location_else_d3(cur):
    assert tier_of(cur, company(cur, key_account=True)) == "D2"
    assert tier_of(cur, company(cur, key_account=True, contact=False)) == "D3"


def test_a_prospect_with_no_evidence_gets_none_and_a_paid_prospect_is_d1(cur):
    prospect = company(cur, account_state="prospect")
    assert tier_of(cur, prospect) is None
    paid = company(cur, account_state="prospect")
    offer(cur, listing(cur, paid), "paid", company_id=paid)
    assert tier_of(cur, paid) == "D1"


# The preview: stored tier + evidence ---------------------------------------------------------------------------------

def run_preview(conn, source="view"):
    _, rows = preview.fetch(conn, source)
    return {r["name"].removeprefix("Tier test "): r for r in rows}


def test_a_hand_set_tier_is_kept_whatever_the_evidence(cur, conn):
    held = company(cur, tier="D1", manual=True)               # no deal, set by hand: stays D1
    pinned = company(cur, tier="D4", manual=True)              # paid deal, set by hand: stays D4
    offer(cur, listing(cur, pinned), "paid", company_id=pinned)
    rows = run_preview(conn)
    assert (rows[held]["old_tier"], rows[held]["new_tier"], rows[held]["manual"]) == ("D1", "D1", True)
    assert (rows[pinned]["new_tier"], rows[pinned]["manual"]) == ("D4", True)
    assert rows[pinned]["new_reason"] == "Kept: tier set by hand"


def test_a_paid_deal_lifts_any_stored_tier_to_d1(cur, conn):
    buyer = company(cur, tier="D3")
    offer(cur, listing(cur, buyer), "complete", company_id=buyer)
    assert run_preview(conn)[buyer]["new_tier"] == "D1"


def test_the_better_of_the_ladder_and_the_evidence_wins(cur, conn):
    lifted = company(cur, tier="D4", key_account=True)         # ladder D4, key account proves D2
    kept = company(cur, tier="D2")
    listing(cur, kept)                                         # an ordinary line proves only D3
    ignored = company(cur, tier="D4", contact=False)
    listing(cur, ignored)                                      # no contact: no evidence, stays D4
    rows = run_preview(conn)
    assert (rows[lifted]["new_tier"], rows[lifted]["new_reason"]) == ("D2", "Key account")
    assert rows[kept]["new_tier"] == "D2"
    assert rows[ignored]["new_tier"] == "D4"


def test_a_d1_with_no_deal_drops_to_the_ladder_estimated_from_last_heard(cur, conn):
    # last_heard_from_on lives on the live CRM only; adding it here is rolled back with the test
    cur.execute("alter table crm_companies add column if not exists last_heard_from_on date")
    recent = company(cur, tier="D1", last_heard_from_on=datetime.date.today() - datetime.timedelta(days=30))
    stale = company(cur, tier="D1", last_heard_from_on=datetime.date.today() - datetime.timedelta(days=900))
    never = company(cur, tier="D1")
    no_location = company(cur, tier="D1", location=False)
    nothing = company(cur, tier="D1", contact=False, location=False)
    excluded = company(cur, tier="D1", relationship_stage="Excluded")
    rows = run_preview(conn)
    assert [rows[c]["new_tier"] for c in (recent, stale, never, no_location, nothing, excluded)] == ["D2", "D3", "D4", "D5", "D5", "D5"]
    assert rows[recent]["base_basis"] == "estimated"
    assert "No paid deal on record" in rows[recent]["new_reason"]


def test_a_d1_with_a_paid_deal_stays_d1_and_a_company_outside_the_pool_is_marked_so(cur, conn):
    kept = company(cur, tier="D1")
    offer(cur, listing(cur, kept), "paid", company_id=kept)
    outside = company(cur)                                     # no stored tier at all
    offer(cur, listing(cur, outside), "paid", company_id=outside)
    rows = run_preview(conn)
    assert (rows[kept]["old_tier"], rows[kept]["new_tier"]) == ("D1", "D1")
    assert (rows[outside]["old_tier"], rows[outside]["new_tier"]) == ("", "D1")
    assert rows[outside]["new_reason"].startswith("Not in the tier pool today")


def test_the_file_and_the_view_give_the_same_rows(cur, conn):
    a = company(cur, tier="D1")
    b = company(cur, tier="D3", key_account=True)
    offer(cur, listing(cur, b), "signed", company_id=b)
    from_view, from_file = run_preview(conn, "view"), run_preview(conn, "file")
    assert from_view == from_file
    assert a in from_view and b in from_view


def test_the_preview_session_cannot_write(conn):
    import psycopg2
    conn.rollback()
    conn.set_session(readonly=True, autocommit=False)
    preview.fetch(conn, "file")
    with pytest.raises(psycopg2.errors.ReadOnlySqlTransaction):
        conn.cursor().execute("update crm_companies set name = name")
    conn.rollback()
    conn.set_session(readonly=False)


# Applying the migration moves nobody ---------------------------------------------------------------------------------

def test_the_migration_leaves_the_refresh_function_and_stored_tiers_alone(cur):
    cur.execute("select pg_get_functiondef('crm_refresh_buyer_outreach_tiers'::regproc)")
    definition = cur.fetchone()[0]
    assert "crm_outreach_tier_evidence_v" not in definition
