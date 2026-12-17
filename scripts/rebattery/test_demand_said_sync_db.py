"""Migration 117 and 145: a request closed offer_reply (or not_a_fit for a broad product) writes a 'Said' (interest) want;
not_a_fit for an exact product is asked before; other archived closes write nothing.

Runs only against the disposable CRM test database (scripts/rebattery/crm-test-db.sh up), which has every migration.
"""
import json
import os
import uuid

import pytest

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")


class Session:
    """A cursor that remembers the test company."""
    def __init__(self, cursor, company):
        self._cursor, self.company = cursor, company

    def __getattr__(self, name):
        return getattr(self._cursor, name)


@pytest.fixture
def cur():
    import psycopg2
    conn = psycopg2.connect(DB)
    cursor = conn.cursor()
    company = f"said_co_{uuid.uuid4().hex[:8]}"
    cursor.execute("insert into crm_companies (id, name) values (%s, %s)", (company, "Said test buyer"))
    conn.commit()
    cursor = Session(cursor, company)
    yield cursor
    cursor.execute("delete from crm_companies where id = %s", (company,))  # cascades to its interest lines
    cursor.execute("delete from crm_bulk_listings where company_id = %s", (company,))
    conn.commit()
    conn.close()


def demand(cur, spec, reason, status="closed", observed="2026-11-10", summary="Request"):
    lid = f"said_{uuid.uuid4().hex[:10]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, closed_reason, observed_on, spec, context)
                   values (%s, 'demand', 'Test buyer', %s, %s, %s, %s, %s, %s::jsonb, '{}'::jsonb)""",
                (lid, cur.company, summary, status, reason, observed, json.dumps({"basis": "stated", **spec})))
    return lid


def lines(cur, lid):
    cur.execute("""select kind, ownership, product_key, make, model, format, kwh_min, first_seen, expires_on
                   from buyer_interest where demand_id = %s order by product_key""", (lid,))
    return cur.fetchall()


def test_a_request_closed_not_a_fit_for_an_exact_product_is_asked_before_for_18_months(cur):
    # Sapo: a marketplace sourcing request for a BMW 225xe 7.6 kWh pack, SoH above 90%. Migration 145: asked before.
    lid = demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6, "min_soh": 90, "formats": ["Packs"]}, "not_a_fit")
    [(kind, ownership, key, make, model, fmt, _kwh_min, first_seen, expires)] = lines(cur, lid)
    assert (kind, ownership, key, make, model, fmt) == ("ask", "synced", "model:bmw-225xe-7.6kwh", "BMW", "225xe", "pack")
    assert str(first_seen) == "2026-11-10"
    cur.execute("select closed_on, buyer_interest_asked_before_until(closed_on) = expires_on from buyer_interest where demand_id = %s", (lid,))
    closed_on, runs_18_months = cur.fetchone()
    assert closed_on is not None and runs_18_months


def test_a_request_closed_not_a_fit_for_a_broad_product_stays_a_said_line_for_180_days(cur):
    lid = demand(cur, {"makes": ["BMW"], "formats": ["Packs"]}, "not_a_fit")
    [(kind, ownership, _key, _make, _model, _fmt, _kwh_min, first_seen, expires)] = lines(cur, lid)
    assert (kind, ownership) == ("interest", "mastered")
    assert str(first_seen) == "2026-11-10"
    assert str(expires) == "2027-05-09"  # observed_on + 180 days


def test_a_buyer_reply_to_our_offer_writes_a_said_line_for_the_cells(cur):
    # OM Batteries: "the team has interest in the SK cells" (SK On E603 pouch cells).
    lid = demand(cur, {"cell_makers": ["SK On"], "model": "E603", "formats": ["Cells"]}, "offer_reply", observed="2026-11-12")
    [(kind, ownership, key, _make, model, fmt, *_rest)] = lines(cur, lid)
    assert (kind, ownership, key, model, fmt) == ("interest", "mastered", "cell:sk-on-e603", "E603", "cell")


def test_closes_that_are_not_interest_write_nothing(cur):
    for reason in ("not_demand", "duplicate", "supply", "recycling", "moved_to_lot"):
        lid = demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6}, reason)
        assert lines(cur, lid) == [], reason


def test_an_open_request_stays_an_ask_and_closing_it_not_a_fit_makes_it_asked_before(cur):
    lid = demand(cur, {"makes": ["Kia"], "model": "Niro", "kwh": 64}, None, status="open")
    assert [row[0] for row in lines(cur, lid)] == ["ask"]
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = %s", (lid,))
    assert [row[:3] for row in lines(cur, lid)] == [("ask", "synced", "model:kia-niro-64kwh")]
    cur.execute("update crm_bulk_listings set closed_reason = 'duplicate' where id = %s", (lid,))
    assert lines(cur, lid) == []


def test_a_second_request_for_the_same_product_merges_into_the_buyers_line(cur):
    spec = {"makes": ["BMW"], "model": "225xe", "kwh": 7.6}
    first = demand(cur, spec, "not_a_fit", observed="2026-11-01")
    second = demand(cur, spec, "offer_reply", observed="2026-11-15")
    cur.execute("select count(*), max(last_seen), max(expires_on) from buyer_interest where company_id = %s and kind = 'interest'",
                (cur.company,))
    count, last_seen, expires = cur.fetchone()
    assert (count, str(last_seen), str(expires)) == (1, "2026-11-15", "2027-05-14")
    cur.execute("select count(*) from buyer_interest_sync_errors where source_id = any(%s)", ([first, second],))
    assert cur.fetchone()[0] == 0


def test_a_closed_line_under_a_researched_request_writes_no_want_and_a_stated_one_does(cur):
    # The request's basis column decides (143), through demand_basis_is_stated; nothing reads spec.basis.
    lid = demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6}, "not_a_fit")
    assert len(lines(cur, lid)) == 1
    cur.execute("update crm_demand_requests set basis = 'researched', evidence_url = 'https://example.test/x' "
                "where id = (select request_id from crm_bulk_listings where id = %s)", (lid,))
    cur.execute("select buyer_interest_sync_demand_row(%s)", (lid,))
    assert lines(cur, lid) == []
    cur.execute("update crm_demand_requests set basis = 'stated' where id = (select request_id from crm_bulk_listings where id = %s)", (lid,))
    cur.execute("select buyer_interest_sync_demand_row(%s)", (lid,))
    assert len(lines(cur, lid)) == 1


def test_a_legacy_estimated_spec_basis_is_a_researched_request_and_the_sync_writes_no_want(cur):
    # 143's trigger reads spec.basis "estimated" through demand_basis_for_line: the request is researched, a new open
    # line under it is archived (reason research), and the sync writes no ask for it. The sync itself reads only the
    # request's basis column.
    lid = demand(cur, {"basis": "estimated", "makes": ["BMW"], "model": "225xe", "kwh": 7.6}, None, status="open")
    cur.execute("select r.basis, l.demand_status, l.demand_status_reason from crm_demand_requests r "
                "join crm_bulk_listings l on l.request_id = r.id where l.id = %s", (lid,))
    assert cur.fetchone() == ("researched", "archived", "research")
    assert lines(cur, lid) == []
    cur.execute("select buyer_interest_sync_demand_row(%s)", (lid,))
    assert lines(cur, lid) == []


def test_the_buyers_last_word_and_the_needed_by_date_come_from_the_shared_helpers(cur):
    lid = demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6, "needed_by": "2099-01-31T00:00:00Z",
                       "confirmed_on": "2026-12-01T09:00:00Z"}, None, status="open")
    cur.execute("select last_seen, expires_on from buyer_interest where demand_id = %s", (lid,))
    last_seen, expires = cur.fetchone()
    assert (str(last_seen), str(expires)) == ("2026-12-01", "2099-01-31")  # timestamps parse, as demand_date does


def standing(cur, observed):
    """An open standing line for the same BMW product (intent standing, no repeat quote needed)."""
    return demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6, "intent": "standing"}, None, status="open", observed=observed)


def standing_rows(cur):
    cur.execute("select demand_id, source_refs from buyer_interest where company_id = %s and kind = 'standing'", (cur.company,))
    return cur.fetchall()


def test_two_standing_lines_share_one_want_and_it_stays_until_the_last_one_closes(cur):
    first = standing(cur, "2026-11-01")
    second = standing(cur, "2026-11-20")
    [(owner, refs)] = standing_rows(cur)
    assert owner == first and f"crm:{second}" in refs  # the first writer owns the shared row

    # The owner closes: the second line still names the product, so the want stays and now belongs to it.
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = %s", (first,))
    [(owner, refs)] = standing_rows(cur)
    assert owner == second and f"crm:{first}" not in refs and f"crm:{second}" in refs

    # The heir closes too: nothing backs the want any more.
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = %s", (second,))
    assert standing_rows(cur) == []


def test_the_second_standing_line_closing_first_leaves_the_owners_want_alone(cur):
    first = standing(cur, "2026-11-01")
    second = standing(cur, "2026-11-20")
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'not_a_fit' where id = %s", (second,))
    [(owner, _refs)] = standing_rows(cur)
    assert owner == first


def test_an_archived_owner_hands_the_want_over_and_a_researched_heir_does_not_back_it(cur):
    first = standing(cur, "2026-11-01")
    second = standing(cur, "2026-11-20")
    # The second line becomes the buyer's research, not their words: it cannot back the want.
    cur.execute("update crm_demand_requests set basis = 'researched', evidence_url = 'https://example.test/x' "
                "where id = (select request_id from crm_bulk_listings where id = %s)", (second,))
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'duplicate' where id = %s", (first,))
    assert standing_rows(cur) == []


def test_the_last_word_function_is_what_the_sync_writes_as_last_seen(cur):
    lid = demand(cur, {"makes": ["BMW"], "model": "225xe", "kwh": 7.6, "confirmed_on": "2026-12-01T09:00:00Z"}, None,
                 status="open", observed="2026-11-01")
    cur.execute("update crm_bulk_listings set repeat_confirmed_on = '2026-12-05' where id = %s", (lid,))
    cur.execute("select demand_last_word(l)::text from crm_bulk_listings l where id = %s", (lid,))
    assert cur.fetchone()[0] == "2026-12-05"
    # demand_v shows the same date, so the screens and the sync cannot disagree
    cur.execute("select last_confirmed_on::text from demand_v where id = %s", (lid,))
    assert cur.fetchone()[0] == "2026-12-05"
    cur.execute("select last_seen::text from buyer_interest where demand_id = %s", (lid,))
    assert cur.fetchone()[0] == "2026-12-05"
