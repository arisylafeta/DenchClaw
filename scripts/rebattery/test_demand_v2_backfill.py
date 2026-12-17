"""Demand v2 (migration 143 and demand_v2_backfill.py): requests and lines, v2 status, size, personas.

The rule tests run anywhere. The database tests run only against the disposable CRM test database
(scripts/rebattery/crm-test-db.sh up), which loads every migration, 143 included.
"""
import json
import os
import uuid

import pytest

import demand_v2_backfill as bf

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")


# Rules --------------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("1 pack", (1, 1, "packs", "one")),
    ("100-200 packs, one combined lot", (100, 200, "packs", "range")),
    ("More than 10 units", (10, None, "packs", "range")),
    ("up to 50 modules", (None, 50, "modules", "range")),
    ("677,430 cells, one-off, 54 pallets", (677430, 677430, "cells", "one")),
    ("1 MWh", (1, 1, "MWh", "one")),
    ("Monthly: 50 LFP EV packs after a 2-pack pilot", (None, None, "packs", "several")),
    ("92-102 packs across 5 lines", (None, None, "packs", "several")),
    ("not stated", (None, None, None, "missing")),
    ("several packs", (None, None, None, "missing")),
    ("5 MWh of second-life car batteries", (5, 5, "MWh", "one")),
    ("200 battery modules", (200, 200, "modules", "one")),
    ("two Kona 64 kWh packs", (None, None, "kWh", "capacity")),
    ("around 10 MW / 20 MWh", (None, None, None, "no_unit")),
    ("< 0.5 MWh", (None, 0.5, "MWh", "range")),
])
def test_quantity_reads_one_ask_and_leaves_the_rest_for_a_person(text, expected):
    assert bf.parse_quantity(text) == expected


def test_items_take_the_lines_format():
    assert bf.parse_quantity("10,000 pcs typical", ["Cells"]) == (10000, 10000, "cells", "one")
    assert bf.parse_quantity("10,000 pcs typical") == (10000, 10000, "packs", "one")


def test_kwh_reads_thousands_and_decimal_commas():
    assert bf.text_kwh("Tesla Megapack 2,503 kWh (TG121316003550)") == 2503
    assert bf.text_kwh("VAG modules, 6,35 kWh") == 6.35
    assert bf.text_kwh("Leaf 40 kWh and Zoe 41 kWh") is None  # two figures: no single unit
    assert bf.text_kwh("VW MEB packs, 55, 62 and 82 kWh") is None


def company(category=None, segment=None, activities=(), specialisms=(), dossier=None):
    return dict(buyer_category=category, segment=segment, specialisms=list(specialisms), buyer_dossier=dossier,
                buyer_profile={"activities": list(activities)})


def test_persona_clean_from_category_and_segment():
    assert bf.persona_for(company("EV Converter", "EV conversion"))[:2] == ("ev_conversion", "clean")
    assert bf.persona_for(company("Repurposer", "Pack builder"))[:2] == ("pack_builder", "clean")


def test_persona_tie_broken_by_activities_else_left_for_a_person():
    assert bf.persona_for(company("BESS Integrator", activities=["integrates_storage", "trades_used_batteries"]))[1] == "ambiguous"
    assert bf.persona_for(company("BESS Integrator", dossier='buyer_type: "integrator"'))[1] == "ambiguous"
    assert bf.persona_for(company("Repurposer", activities=[{"value": "builds_packs_from_cells"}]))[:2] == ("pack_builder", "tie_broken")
    assert bf.persona_for(company("EV Converter", "Trader / broker"))[:2] == (None, "conflict")


def test_recyclers_and_dismantlers_get_no_persona():
    assert bf.persona_for(company(None, "Salvage / dismantler"))[:2] == (None, "not_a_buyer")
    assert bf.persona_for(company("Recycler", "Recycler"))[:2] == (None, "not_a_buyer")
    assert bf.persona_for(company("Other / Adjacent", "Industrial / marine"))[:2] == ("other", "other")
    assert bf.persona_for(company())[:2] == (None, "none")


def test_catalogue_has_a_row_per_model_and_per_nominal_kwh():
    ids = {r["id"] for r in bf.catalogue_rows()}
    assert "pack:nissan-leaf" in ids
    assert "pack:nissan-leaf-40kwh" in ids
    assert "pack:hyundai-kona-64kwh" in ids


# Database -----------------------------------------------------------------------------------------------------------

@pytest.fixture
def cur():
    import psycopg2
    conn = psycopg2.connect(DB)
    cursor = conn.cursor()
    yield cursor
    conn.rollback()
    conn.close()


def new_company(cur, **fields):
    cid = f"v2_co_{uuid.uuid4().hex[:8]}"
    cols = ["id", "name"] + list(fields)
    cur.execute(f"insert into crm_companies ({', '.join(cols)}) values ({', '.join(['%s'] * len(cols))})",
                [cid, "V2 test buyer"] + list(fields.values()))
    return cid


def new_demand(cur, company_id, summary="Tesla Model S 90 kWh battery pack", quantity="1 pack", status="open",
               reason=None, spec=None, context=None, source_kind="email", source_label="Email", source_id=None,
               source_url=None, source_quote=None):
    lid = f"v2_{uuid.uuid4().hex[:10]}"
    spec = {"intent": "request", **(spec or {})}
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, quantity, status, closed_reason,
                     observed_on, source_kind, source_label, source_id, source_url, source_quote, spec, context)
                   values (%s, 'demand', 'V2 test buyer', %s, %s, %s, %s, %s, '2026-12-01', %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb)""",
                (lid, company_id, summary, quantity, status, reason, source_kind, source_label, source_id, source_url,
                 source_quote, json.dumps(spec), json.dumps(context or {})))
    return lid


def one(cur, sql, args=()):
    cur.execute(sql, args)
    return cur.fetchone()


@needs_db
def test_a_new_demand_row_becomes_line_one_of_its_own_request(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, context={"owner": "Sean"}, source_kind="import", source_label="Sourcing request")
    ref, request_ref, line_no, status, owner, channel, asked = one(cur, """
        select l.ref, r.ref, l.line_no, l.demand_status, r.owner, r.channel, r.asked_on::text
        from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s""", (lid,))
    assert ref.startswith("W-") and request_ref == ref and line_no == 1
    assert (status, owner, channel, asked) == ("open", "Sean", "website_form", "2026-12-01")


@needs_db
def test_v2_status_follows_the_legacy_close_unless_set_directly(cur):
    co = new_company(cur)
    lid = new_demand(cur, co)
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'expired' where id = %s", (lid,))
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,)) == ("not_filled", "lapsed")
    cur.execute("""update crm_bulk_listings set status = 'closed', closed_reason = 'other', demand_status = 'not_filled',
                     demand_status_reason = 'price_gap' where id = %s""", (lid,))
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,)) == ("not_filled", "price_gap")
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'research_profile' where id = %s", (lid,))
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,)) == ("archived", "research")


@needs_db
def test_repeat_needs_the_buyers_words(cur):
    import psycopg2
    co = new_company(cur)
    lid = new_demand(cur, co)
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation):
        cur.execute("update crm_bulk_listings set repeat = true where id = %s", (lid,))
    cur.execute("rollback to savepoint s")
    cur.execute("update crm_bulk_listings set repeat = true, repeat_quote = 'we take 10 a month' where id = %s", (lid,))


@needs_db
def test_sean_can_own_a_company_and_module_is_a_price_unit(cur):
    co = new_company(cur, buyer_owner="Sean")
    lid = new_demand(cur, co, summary="LG E78 modules", spec={"makes": ["LG"], "formats": ["Modules"], "max_price": 900,
                                                              "price_currency": "EUR", "price_unit": "module", "price_terms": "delivered"})
    # the buyer's want carries the module price too, rather than failing its sync
    cur.execute("select count(*) from buyer_interest_sync_errors where source_id = %s", (lid,))
    assert cur.fetchone()[0] == 0
    cur.execute("select price_unit from buyer_interest where demand_id = %s", (lid,))
    assert {r[0] for r in cur.fetchall()} == {"module"}


@needs_db
def test_size_counts_bulk_at_400_kwh_or_eur_20k_and_small_pack_asks(cur):
    co = new_company(cur)
    big = new_demand(cur, co, summary="Tesla Model S 100 kWh", quantity="16 packs")
    one_pack = new_demand(cur, co, summary="Tesla Model S battery pack", quantity="1 pack")
    priced = new_demand(cur, co, summary="NMC cells", quantity="10,000 cells",
                        spec={"formats": ["Cells"], "max_price": 20, "price_currency": "USD", "price_unit": "cell"})
    floor = new_demand(cur, co, summary="Prismatic cells", quantity="500kWh minimum, our floor (Alex 20 Nov)",
                       spec={"formats": ["Cells"]})
    report = {}
    ids = bf.load_catalogue(cur, report)
    bf.backfill_lines(cur, ids, report)
    cur.execute("select id, size, est_kwh, est_value_eur from demand_v where id in (%s, %s, %s, %s)", (big, one_pack, priced, floor))
    got = {r[0]: r[1:] for r in cur.fetchall()}
    assert got[big][0] == "bulk" and got[big][1] == 1600
    assert got[one_pack][0] == "small"
    assert got[priced][0] == "bulk" and got[priced][2] == 172000  # 10,000 cells at USD 20
    assert got[floor][0] == "unknown"  # our own floor does not size the buyer's ask


@needs_db
def test_backfill_keeps_legacy_fields_and_wants_and_puts_every_row_in_one_place(cur):
    co = new_company(cur, buyer_category="EV Converter", segment="EV conversion")
    open_line = new_demand(cur, co)
    research = new_demand(cur, co, status="closed", reason="research_profile", source_kind="research", source_label="Research",
                          spec={"intent": "standing", "basis": "stated"}, source_url="https://example.com/news")
    keeper = new_demand(cur, co, summary="Hyundai Kona 64 kWh pack")
    dupe = new_demand(cur, co, summary="Hyundai Kona 64 kWh pack", status="closed", reason="duplicate", context={"duplicate_of": keeper})
    # rows written before migration 143 have no request and no v2 status
    cur.execute("""update crm_bulk_listings set request_id = null, line_no = null, demand_status = null,
                     demand_status_reason = null where id in (%s, %s, %s, %s)""", (open_line, research, keeper, dupe))
    cur.execute("delete from crm_demand_requests where made_from_listing_id in (%s, %s, %s, %s)", (open_line, research, keeper, dupe))
    def own():
        cur.execute("select id, product_key, kind, expires_on from buyer_interest where company_id = %s order by id", (co,))
        wants = cur.fetchall()
        cur.execute("select id, status, closed_reason, spec, context, summary from crm_bulk_listings where company_id = %s order by id", (co,))
        return wants, cur.fetchall()
    before = own()
    report = {}
    ids = bf.load_catalogue(cur, report)
    bf.backfill_lines(cur, ids, report)
    bf.backfill_companies(cur, report)
    assert own() == before  # the buyer's wants and the legacy demand fields are untouched
    cur.execute("""select id, demand_status, demand_status_reason, duplicate_of, request_id is not null, catalogue_id
                   from crm_bulk_listings where id in (%s, %s, %s, %s)""", (open_line, research, keeper, dupe))
    got = {r[0]: r[1:] for r in cur.fetchall()}
    assert got[open_line] == ("open", None, None, True, "pack:tesla-models-90kwh")
    assert got[research][:2] == ("archived", "research")
    assert got[dupe][:3] == ("archived", "duplicate", keeper)
    assert got[keeper][4] == "pack:hyundai-kona-64kwh"
    assert one(cur, "select persona, persona_source from crm_companies where id = %s", (co,)) == ("ev_conversion", "migrated")


@needs_db
def test_a_reviewed_split_turns_one_row_into_lines_of_one_request(cur):
    co = new_company(cur)
    parent = new_demand(cur, co, summary="Leaf 40 kWh and Zoe ZE40 packs", quantity="4 Leaf, 6 Zoe",
                        source_id=f"gmail:{uuid.uuid4().hex}")
    request = one(cur, "select request_id from crm_bulk_listings where id = %s", (parent,))[0]
    report = {}
    bf.load_catalogue(cur, report)
    bf.apply_decisions(cur, {"splits": [{"line": parent, "batch_rule": "batches of 2", "lines": [
        {"summary": "Nissan Leaf 40 kWh pack", "makes": ["Nissan"], "models": ["Leaf"], "kwh": 40, "qty_min": 4, "qty_max": 4,
         "qty_unit": "packs", "qty_source": "buyer", "catalogue_id": "pack:nissan-leaf-40kwh"},
        {"summary": "Renault Zoe ZE40 pack", "makes": ["Renault"], "models": ["Zoe"], "qty_min": 6, "qty_max": 6,
         "qty_unit": "packs", "qty_source": "buyer"},
    ]}]}, report)
    cur.execute("select line_no, summary, spec->'models', qty_min from crm_bulk_listings where request_id = %s order by line_no", (request,))
    assert cur.fetchall() == [(1, "Nissan Leaf 40 kWh pack", ["Leaf"], 4), (2, "Renault Zoe ZE40 pack", ["Zoe"], 6)]
    assert one(cur, "select batch_rule from crm_demand_requests where id = %s", (request,)) == ("batches of 2",)


@needs_db
def test_a_decision_still_marked_todo_is_refused(cur):
    co = new_company(cur)
    lid = new_demand(cur, co)
    with pytest.raises(SystemExit):
        bf.apply_decisions(cur, {"repeat": [{"line": lid, "quote": "", "confirmed_by": "", "confirmed_on": "", "_todo": "monthly"}]}, {})


@needs_db
def test_writing_an_existing_line_again_makes_no_request_and_reopening_a_duplicate_drops_its_pointer(cur):
    co = new_company(cur)
    keeper = new_demand(cur, co)
    dupe = new_demand(cur, co, status="closed", reason="duplicate", context={"duplicate_of": keeper})
    cur.execute("update crm_bulk_listings set duplicate_of = %s where id = %s", (keeper, dupe))
    cur.execute("select count(*) from crm_demand_requests")
    before = cur.fetchone()[0]
    # crm_bulk_demand writes this way: the row exists, so nothing is inserted and no request is made
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context)
                   values (%s, 'demand', 'V2 test buyer', %s, 'again', 'open', '{"intent": "request"}', '{}')
                   on conflict (id) do nothing""", (keeper, co))
    cur.execute("select count(*) from crm_demand_requests")
    assert cur.fetchone()[0] == before
    cur.execute("update crm_bulk_listings set status = 'open', closed_reason = null where id = %s", (dupe,))
    assert one(cur, "select demand_status, duplicate_of from crm_bulk_listings where id = %s", (dupe,)) == ("open", None)


@needs_db
def test_a_rerun_keeps_a_status_a_person_set(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, status="closed", reason="other")
    cur.execute("""update crm_bulk_listings set demand_status = 'not_filled', demand_status_reason = 'price_gap' where id = %s""", (lid,))
    report = {}
    bf.backfill_lines(cur, bf.load_catalogue(cur, report), report)
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,)) == ("not_filled", "price_gap")


@needs_db
@pytest.mark.parametrize("terms, line_unit, unit_kwh, kwh_unit, expected", [
    ({"quantity": "5", "unit": "pack"}, "packs", None, None, 5),
    ({"quantity": "300", "unit": "kWh"}, "packs", None, None, None),       # kWh paid, packs asked, no pack size: unknown
    ({"quantity": "300", "unit": "kWh"}, "packs", 60, "packs", 5),
    ({"quantity": "10", "unit": "packs"}, "kWh", 50, "packs", 500),
    ({"quantity": "10", "unit": "module"}, "kWh", 50, "packs", None),     # modules are not the packs the kWh is for
    ({"quantity": "2", "unit": "MWh"}, "kWh", None, None, 2000),
    ({"quantity": "10", "unit": "pack"}, "modules", None, None, None),
    ({"quantity": "5", "unit": "batch"}, "packs", None, None, None),
    ({"unit": "pack"}, "packs", None, None, None),
])
def test_a_paid_quantity_counts_only_in_the_lines_unit(cur, terms, line_unit, unit_kwh, kwh_unit, expected):
    cur.execute("select demand_offer_qty(%s::jsonb, %s, %s, %s)", (json.dumps(terms), line_unit, unit_kwh, kwh_unit))
    got = cur.fetchone()[0]
    assert (float(got) if got is not None else None) == expected


# Source and basis: where each request came from, stated or researched -----------------------------------------------

def request_of(cur, lid):
    return one(cur, """select r.basis, r.channel, r.evidence_url, l.demand_status, l.demand_status_reason, l.status
                       from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s""", (lid,))


@needs_db
def test_basis_defaults_from_the_channel_and_a_new_research_line_is_not_work(cur):
    co = new_company(cur)
    said = new_demand(cur, co)
    found = new_demand(cur, co, source_kind="research", source_label="Their website", source_url="https://shop.example.com/about")
    assert request_of(cur, said) == ("stated", "email", None, "open", None, "open")
    # researched demand is archived (research) so it never reaches a work list; its legacy status is left alone
    assert request_of(cur, found) == ("researched", "research", "https://shop.example.com/about", "archived", "research", "open")
    # and it stays archived when the legacy status moves
    cur.execute("update crm_bulk_listings set status = 'qualifying' where id = %s", (found,))
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (found,)) == ("archived", "research")


@needs_db
def test_a_closed_research_row_keeps_its_real_outcome(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, source_kind="research", source_url="https://example.com/x", status="closed", reason="bought_from_us")
    assert request_of(cur, lid)[3:5] == ("filled", None)


@needs_db
def test_new_researched_and_inferred_requests_must_carry_their_evidence(cur):
    import psycopg2
    co = new_company(cur)
    for sql, args in [
        ("insert into crm_demand_requests (ref, company_id, channel) values (%s, %s, 'research')", ("W-t001", co)),
        ("insert into crm_demand_requests (ref, company_id, channel, basis) values (%s, %s, 'email', 'researched')", ("W-t002", co)),
        ("insert into crm_demand_requests (ref, company_id, channel, basis) values (%s, %s, 'manual', 'inferred')", ("W-t003", co)),
        ("insert into crm_demand_requests (ref, company_id, channel, basis, evidence_url) values (%s, %s, 'research', 'researched', '  ')", ("W-t004", co)),
    ]:
        cur.execute("savepoint s")
        with pytest.raises(psycopg2.errors.CheckViolation):
            cur.execute(sql, args)
        cur.execute("rollback to savepoint s")
    # a request made for a line is not blocked (see the no-evidence test below): the line is archived instead
    new_demand(cur, co, source_kind="research")
    cur.execute("""insert into crm_demand_requests (ref, company_id, channel, basis, evidence_url, evidence_checked_on)
                   values ('W-t005', %s, 'research', 'researched', 'https://example.com/a', '2026-12-10')""", (co,))
    cur.execute("insert into crm_demand_requests (ref, company_id, basis, evidence_quote) values ('W-t006', %s, 'inferred', 'buys Leaf packs, so likely Zoe too')", (co,))
    cur.execute("insert into crm_demand_requests (ref, company_id, channel) values ('W-t007', %s, 'email')", (co,))
    assert one(cur, "select basis from crm_demand_requests where ref = 'W-t007'") == ("stated",)
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation):
        cur.execute("insert into crm_demand_requests (ref, basis) values ('W-t008', 'guess')")
    cur.execute("rollback to savepoint s")


@needs_db
def test_a_legacy_research_request_without_a_link_can_still_be_edited(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, source_kind="research", source_url="https://example.com/a")
    cur.execute("update crm_demand_requests set evidence_url = null where id = (select request_id from crm_bulk_listings where id = %s)", (lid,))
    cur.execute("update crm_demand_requests set owner = 'Sean', evidence_checked_on = '2026-12-01' where id = (select request_id from crm_bulk_listings where id = %s)", (lid,))
    assert one(cur, "select owner from crm_demand_requests where id = (select request_id from crm_bulk_listings where id = %s)", (lid,)) == ("Sean",)


@needs_db
def test_a_line_added_to_an_existing_researched_request_is_archived(cur):
    co = new_company(cur)
    cur.execute("""insert into crm_demand_requests (ref, company_id, channel, basis, evidence_url)
                   values ('W-t010', %s, 'research', 'researched', 'https://example.com/a') returning id""", (co,))
    request = cur.fetchone()[0]
    lid = f"v2_{uuid.uuid4().hex[:10]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, request_id, line_no)
                   values (%s, 'demand', 'x', %s, 'Leaf packs', 'open', '{}', %s, 1)""", (lid, co, request))
    assert one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,)) == ("archived", "research")


@pytest.mark.parametrize("basis, channel, detail, url, expected", [
    ("stated", "email", "Gmail · aag@r3robotics.ai", None, "Email: aag@r3robotics.ai"),
    ("stated", "email", "Alex's email", None, "Email"),
    ("stated", "website_form", "Sourcing request", None, "Website form"),
    ("stated", "call", "Granola call, 3 Dec 2026", None, "Call: Granola call, 3 Dec 2026"),
    ("stated", "call", "Call (added automatically)", None, "Call"),
    ("stated", "whatsapp", "WhatsApp 30 Oct 2026", None, "WhatsApp"),
    ("stated", "marketplace", "Marketplace chat · a@b.com", None, "Marketplace: a@b.com"),
    ("researched", "research", None, "https://www.Shop.Example.com/news/1?x=2", "Researched: shop.example.com"),
    ("researched", "research", None, "example.org/a", "Researched: example.org"),
    ("researched", "research", None, None, "Researched: no source"),
    ("inferred", "manual", None, None, "Inferred"),
    ("stated", None, None, None, "Stated, source not recorded"),
    (None, None, None, None, "Source not recorded"),
])
@needs_db
def test_the_source_label_reads_the_same_everywhere(cur, basis, channel, detail, url, expected):
    assert one(cur, "select demand_source_label(%s, %s, %s, %s)", (basis, channel, detail, url)) == (expected,)


@needs_db
def test_demand_v_shows_each_lines_source_and_evidence(cur):
    co = new_company(cur)
    said = new_demand(cur, co, source_label="Gmail · aag@r3robotics.ai", source_url="https://mail.example/t/1", source_quote="we need 5 packs")
    found = new_demand(cur, co, source_kind="research", source_label="Site", source_url="https://www.r3.example/shop")
    cur.execute("update crm_demand_requests set evidence_checked_on = '2026-12-02' where id = (select request_id from crm_bulk_listings where id = %s)", (found,))
    cur.execute("""select id, basis, channel, channel_detail, evidence_url, evidence_quote, evidence_checked_on::text, source
                   from demand_v where id in (%s, %s)""", (said, found))
    got = {r[0]: r[1:] for r in cur.fetchall()}
    assert got[said] == ("stated", "email", "Gmail · aag@r3robotics.ai", "https://mail.example/t/1", "we need 5 packs", None, "Email: aag@r3robotics.ai")
    assert got[found] == ("researched", "research", "Site", "https://www.r3.example/shop", None, "2026-12-02", "Researched: r3.example")


@needs_db
def test_migration_locks_every_table_it_alters_first_and_in_one_order():
    import re
    from pathlib import Path
    sql = next(p for p in Path(__file__).resolve().parents[2].glob("apps/web/lib/crm-postgres/migrations/143_*.sql")).read_text()
    code = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
    body = code.split("begin;", 1)[1]
    lock = re.search(r"lock table ([^;]+) in access exclusive mode;", body)
    assert lock and body.index(lock.group(0)) < body.index("alter table") and body.index(lock.group(0)) < body.index("create table")
    locked = [t.strip() for t in lock.group(1).split(",")]
    assert locked == sorted(locked)
    touched = set(re.findall(r"alter table (?:if exists )?(\w+)", body)) | set(re.findall(r"create trigger \w+ \w+ [\w ]+ on (\w+)", body))
    created_here = set(re.findall(r"create table if not exists (\w+)", body))
    assert touched - created_here <= set(locked), touched - created_here - set(locked)


# Shared rules: kWh of one unit, standing, dates ----------------------------------------------------------------------

@needs_db
@pytest.mark.parametrize("unit, fmt, cat_kwh, unit_kwh, spec, expected", [
    ("packs", "pack", 64, None, {}, (64, "packs")),
    ("packs", "pack", 64, 60, {}, (64, "packs")),                    # the catalogue wins for its own format
    ("packs", None, None, 60, {"kwh": 50}, (60, "packs")),
    ("packs", None, None, None, {"kwh": 50}, (50, "packs")),         # a pack line may carry its kWh in spec
    ("packs", None, None, None, {"kwh_min": 50, "kwh_max": 50}, (50, "packs")),
    ("packs", None, None, None, {"kwh_min": 40, "kwh_max": 60}, (None, "packs")),
    ("modules", None, None, None, {"kwh": 50}, (None, "modules")),   # spec kWh is a pack figure, not a module's
    ("modules", "pack", 64, 5, {}, (5, "modules")),                  # a pack figure does not size a module line
    ("kWh", "pack", 64, None, {}, (64, "packs")),                    # a kWh line: paid packs convert through the catalogue
    ("kWh", None, None, 50, {}, (None, None)),
    (None, "pack", 64, None, {}, (None, None)),
])
def test_one_function_gives_the_kwh_of_one_unit(cur, unit, fmt, cat_kwh, unit_kwh, spec, expected):
    cur.execute("select kwh, per from demand_unit_kwh(%s, %s, %s, %s, %s::jsonb)", (unit, fmt, cat_kwh, unit_kwh, json.dumps(spec)))
    kwh, per = cur.fetchone()
    assert ((float(kwh) if kwh is not None else None), per) == expected


@needs_db
def test_a_paid_deal_counts_through_the_same_spec_kwh_that_sizes_the_line(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, summary="Toyota Proace 50 kWh packs", quantity="10 packs", spec={"kwh": 50, "formats": ["Packs"]})
    cur.execute("update crm_bulk_listings set qty_min = 10, qty_max = 10, qty_unit = 'packs', qty_source = 'buyer' where id = %s", (lid,))
    cur.execute("""insert into crm_bulk_offers (id, bulk_listing_id, role, name, stage, terms)
                   values (%s, %s, 'counterparty', 'Deal', 'paid', '{"quantity": "300", "unit": "kWh"}')""", (f"o_{uuid.uuid4().hex[:8]}", lid))
    assert one(cur, "select est_kwh, filled_qty, remaining_qty from demand_v where id = %s", (lid,)) == (500, 6, 4)


@needs_db
def test_filled_and_remaining_are_rounded(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, quantity="10 packs", spec={"kwh": 30, "formats": ["Packs"]})
    cur.execute("update crm_bulk_listings set qty_min = 10, qty_max = 10, qty_unit = 'packs', qty_source = 'buyer' where id = %s", (lid,))
    cur.execute("""insert into crm_bulk_offers (id, bulk_listing_id, role, name, stage, terms)
                   values (%s, %s, 'counterparty', 'Deal', 'paid', '{"quantity": "100", "unit": "kWh"}')""", (f"o_{uuid.uuid4().hex[:8]}", lid))
    assert one(cur, "select filled_qty::text, remaining_qty::text from demand_v where id = %s", (lid,)) == ("3.33", "6.67")


@needs_db
@pytest.mark.parametrize("repeat, spec, expected", [
    (True, {}, True), (False, {"intent": "standing"}, True), (False, {"intent": "request"}, False), (None, None, False),
    (False, {}, False),
])
def test_standing_is_one_rule(cur, repeat, spec, expected):
    cur.execute("select demand_is_standing(%s, %s::jsonb)", (repeat, json.dumps(spec) if spec is not None else None))
    assert cur.fetchone()[0] is expected


@needs_db
def test_a_bad_date_in_spec_or_context_never_aborts_a_write(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"needed_by": "2026-13-45", "confirmed_on": "soon"}, context={"latest_buyer_response_on": "2026-02-31"})
    assert one(cur, "select r.needed_by, l.last_confirmed_on::text from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s", (lid,)) == (None, "2026-12-01")
    ok = new_demand(cur, co, spec={"needed_by": "2027-01-15", "confirmed_on": "2026-12-05"}, context={"latest_buyer_response_on": "2026-12-09T10:00:00Z"})
    assert one(cur, "select r.needed_by::text, l.last_confirmed_on::text from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s", (ok,)) == ("2027-01-15", "2026-12-09")


@needs_db
def test_moved_to_lot_is_an_offer_reply(cur):
    assert one(cur, "select status, reason from demand_status_from_legacy('closed', 'moved_to_lot')") == ("archived", "offer_reply")


@needs_db
def test_the_insert_trigger_takes_the_keeper_from_the_context_like_the_backfill(cur):
    co = new_company(cur)
    keeper = new_demand(cur, co)
    dupe = new_demand(cur, co, status="closed", reason="duplicate", context={"duplicate_of": keeper})
    lost = new_demand(cur, co, status="closed", reason="duplicate", context={"duplicate_of": "no_such_line"})
    selfref = new_demand(cur, co, status="closed", reason="duplicate")
    cur.execute("update crm_bulk_listings set context = jsonb_build_object('duplicate_of', id) where id = %s", (selfref,))
    cur.execute("select id, duplicate_of from crm_bulk_listings where id in (%s, %s, %s)", (dupe, lost, selfref))
    assert dict(cur.fetchall()) == {dupe: keeper, lost: None, selfref: None}


@needs_db
def test_deleting_a_line_and_writing_it_again_under_the_same_id_makes_a_fresh_request(cur):
    co = new_company(cur)
    lid = new_demand(cur, co)
    first = one(cur, "select request_id from crm_bulk_listings where id = %s", (lid,))[0]
    cur.execute("delete from crm_bulk_listings where id = %s", (lid,))
    assert one(cur, "select count(*) from crm_demand_requests where id = %s or made_from_listing_id = %s", (first, lid)) == (0,)
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context)
                   values (%s, 'demand', 'V2 test buyer', %s, 'again', 'open', '{"intent": "request"}', '{}')""", (lid, co))
    second, line_no = one(cur, "select request_id, line_no from crm_bulk_listings where id = %s", (lid,))
    assert second and second != first and line_no == 1
    assert one(cur, "select count(*) from crm_demand_requests where made_from_listing_id = %s", (lid,)) == (1,)


@needs_db
def test_a_request_left_behind_by_a_restore_is_reused_not_a_unique_error(cur):
    co = new_company(cur)
    cur.execute("insert into crm_demand_requests (ref, company_id, channel, made_from_listing_id) values ('W-t020', %s, 'email', 'ghost_line')", (co,))
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, context)
                   values ('ghost_line', 'demand', 'V2 test buyer', %s, 'again', 'open', '{}', '{}')""", (co,))
    assert one(cur, "select r.ref from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = 'ghost_line'") == ("W-t020",)


@needs_db
def test_buys_falls_back_to_the_counting_unit_then_the_catalogue_format(cur):
    co = new_company(cur)
    new_demand(cur, co, spec={"formats": ["Modules", "Cells"]})
    unit = new_demand(cur, co, summary="Tesla packs", quantity="4 packs")
    cur.execute("update crm_bulk_listings set qty_min = 4, qty_max = 4, qty_unit = 'cells', qty_source = 'buyer' where id = %s", (unit,))
    cat = new_demand(cur, co, summary="Leaf pack")
    cur.execute("insert into crm_product_catalogue (id, make, name, format) values ('pack:test-leaf', 'Nissan', 'Leaf', 'system') on conflict do nothing")
    cur.execute("update crm_bulk_listings set catalogue_id = 'pack:test-leaf' where id = %s", (cat,))
    cur.execute("select buys from company_summary_v where id = %s", (co,))
    assert cur.fetchone()[0] == ["cells", "modules", "systems"]
    # the company page numbers are unchanged by the join order
    assert one(cur, "select open_lines, open_requests from company_summary_v where id = %s", (co,)) == (3, 3)


# Backfill: basis, evidence, new hand-check categories ---------------------------------------------------------------

def strip_to_legacy(cur, ids):
    """Make rows look as they did before migration 143: no request, no v2 status."""
    cur.execute("""update crm_bulk_listings set request_id = null, line_no = null, demand_status = null,
                     demand_status_reason = null where id = any(%s)""", (list(ids),))
    cur.execute("delete from crm_demand_requests where made_from_listing_id = any(%s)", (list(ids),))


def run_backfill(cur):
    report = {}
    queue = bf.backfill_lines(cur, bf.load_catalogue(cur, report), report)
    bf.late_checks(cur, queue)
    return report, queue


def mine(queue, ids, check):
    return sorted(q["id"] for q in queue if q["check"] == check and q["id"] in ids)


@needs_db
def test_backfill_gives_each_request_its_basis_and_archives_researched_open_lines(cur):
    co = new_company(cur)
    said = new_demand(cur, co)
    found = new_demand(cur, co, source_kind="research", source_url="https://example.com/a")
    estimate = new_demand(cur, co, spec={"intent": "standing", "basis": "estimated"})
    closed_est = new_demand(cur, co, spec={"intent": "standing", "basis": "estimated"}, status="closed", reason="expired")
    ids = [said, found, estimate, closed_est]
    strip_to_legacy(cur, ids)
    # a legacy research row with no link is fine for the backfill (only new requests are held to the rule)
    cur.execute("update crm_bulk_listings set source_url = null where id = %s", (found,))
    run_backfill(cur)
    cur.execute("""select l.id, r.basis, l.demand_status, l.demand_status_reason, l.status from crm_bulk_listings l
                   join crm_demand_requests r on r.id = l.request_id where l.id = any(%s)""", (ids,))
    got = {r[0]: r[1:] for r in cur.fetchall()}
    assert got[said] == ("stated", "open", None, "open")
    assert got[found] == ("researched", "archived", "research", "open")      # legacy status untouched
    assert got[estimate] == ("researched", "archived", "research", "open")   # spec.basis estimated is researched too
    assert got[closed_est] == ("researched", "not_filled", "lapsed", "closed")  # a real outcome is kept


@needs_db
def test_a_rerun_marks_an_old_stated_header_researched_when_the_line_says_estimate(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"intent": "standing", "basis": "estimated"})
    # a header made before the rule: stated, with the line open
    cur.execute("update crm_demand_requests set basis = 'stated' where id = (select request_id from crm_bulk_listings where id = %s)", (lid,))
    cur.execute("update crm_bulk_listings set demand_status = 'open', demand_status_reason = null where id = %s", (lid,))
    assert request_of(cur, lid)[:4] == ("stated", "email", None, "open")
    report, _ = run_backfill(cur)
    assert report["requests_marked_researched"] >= 1 and request_of(cur, lid)[0] == "researched"


@needs_db
def test_no_evidence_lists_open_lines_with_neither_link_nor_quote_and_where_to_look(cur):
    co = new_company(cur)
    bare = new_demand(cur, co, source_label="Gmail · aag@r3robotics.ai")
    linked = new_demand(cur, co, source_url="https://mail.example/t/1")
    quoted = new_demand(cur, co, source_quote="we need five")
    closed = new_demand(cur, co, status="closed", reason="expired")
    ids = {bare, linked, quoted, closed}
    strip_to_legacy(cur, ids)
    _, queue = run_backfill(cur)
    assert mine(queue, ids, "no_evidence") == [bare]
    row = next(q for q in queue if q["id"] == bare and q["check"] == "no_evidence")
    assert (row["channel"], row["channel_detail"], row["detail"]) == ("email", "Gmail · aag@r3robotics.ai", "Email: aag@r3robotics.ai")
    # every hand-check row has the same columns, so the CSV writer takes them all
    assert len({tuple(sorted(q)) for q in queue if not any(k.startswith("_") for k in q)}) == 1


@needs_db
def test_paid_but_open_lists_open_non_standing_lines_with_a_paid_deal(cur):
    co = new_company(cur)
    paid = new_demand(cur, co, quantity="2 packs")
    standing = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"})
    repeat = new_demand(cur, co)
    unpaid = new_demand(cur, co)
    done = new_demand(cur, co)
    cur.execute("update crm_bulk_listings set repeat = true, repeat_quote = 'we take 10 a month' where id = %s", (repeat,))
    for lid in (paid, standing, repeat, done):
        cur.execute("""insert into crm_bulk_offers (id, bulk_listing_id, role, name, stage, terms)
                       values (%s, %s, 'counterparty', 'Deal', 'complete', '{}')""", (f"o_{uuid.uuid4().hex[:8]}", lid))
    cur.execute("update crm_bulk_listings set status = 'closed', closed_reason = 'bought_from_us' where id = %s", (done,))
    _, queue = run_backfill(cur)
    ids = {paid, standing, repeat, unpaid, done}
    assert mine(queue, ids, "paid_but_open") == [paid]


@needs_db
def test_duplicate_no_keeper_lists_archived_duplicates_that_name_no_line(cur):
    co = new_company(cur)
    keeper = new_demand(cur, co)
    named = new_demand(cur, co, status="closed", reason="duplicate", context={"duplicate_of": keeper})
    orphan = new_demand(cur, co, status="closed", reason="duplicate")
    _, queue = run_backfill(cur)
    assert mine(queue, {keeper, named, orphan}, "duplicate_no_keeper") == [orphan]


@needs_db
def test_the_report_counts_lines_by_basis_and_status(cur):
    co = new_company(cur)
    new_demand(cur, co)
    new_demand(cur, co, source_kind="research", source_url="https://example.com/a")
    report = {}
    bf.checks(cur, report)
    by = report["checks"]["lines_by_basis"]
    assert by["stated"]["open"] >= 1 and by["researched"]["archived"] >= 1
    assert by["stated"]["total"] == sum(v for k, v in by["stated"].items() if k != "total")


@needs_db
def test_the_run_is_one_repeatable_read_snapshot_and_a_preview_changes_nothing(cur, tmp_path, monkeypatch):
    seen = {}
    real = bf.snapshot

    def spy(c, skip=()):
        c.execute("show transaction_isolation")
        seen["level"] = c.fetchone()[0]
        return real(c, skip)

    monkeypatch.setattr(bf, "snapshot", spy)
    monkeypatch.setattr("sys.argv", ["demand_v2_backfill.py", "--dsn", DB, "--out", str(tmp_path)])
    bf.main()
    assert seen["level"] == "repeatable read"
    report = json.loads((tmp_path / "report.json").read_text())
    assert report["mode"] == "preview" and report["problems"] == []
    assert "lines_by_basis" in report["checks"]
    assert (tmp_path / "hand_check.csv").exists()


# Backfill: quantity ------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("20ft container x 2", (None, None, None, "container")),
    ("2 containers", (None, None, None, "container")),
    ("10 BESS", (10, 10, "systems", "one")),
    ("5 cabinets", (5, 5, "systems", "one")),
    ("500-5,000 cells an order (their example); part of a larger lot also OK; total not stated", (500, 5000, "cells", "range")),
])
def test_a_container_is_not_a_unit_and_a_range_with_a_total_not_stated_still_reads(text, expected):
    assert bf.parse_quantity(text) == expected


@needs_db
def test_a_single_volume_does_not_hide_a_wider_range_in_the_text(cur):
    co = new_company(cur)
    wide = new_demand(cur, co, quantity="500-5,000 cells an order (their example); total not stated",
                      spec={"volume": 500, "volume_unit": "cells", "formats": ["Cells"]})
    same = new_demand(cur, co, quantity="500 cells", spec={"volume": 500, "volume_unit": "cells", "formats": ["Cells"]})
    off = new_demand(cur, co, quantity="10-20 packs", spec={"volume": 500, "volume_unit": "cells", "formats": ["Cells"]})
    box = new_demand(cur, co, quantity="20ft container x 2", spec={"formats": ["Packs"]})
    ids = {wide, same, off, box}
    strip_to_legacy(cur, ids)
    report, queue = run_backfill(cur)
    cur.execute("select id, qty_min, qty_max, qty_unit from crm_bulk_listings where id = any(%s)", (list(ids),))
    got = {r[0]: tuple(float(x) if isinstance(x, (int, float)) or hasattr(x, "as_tuple") else x for x in r[1:]) for r in cur.fetchall()}
    assert got[wide] == (500.0, 5000.0, "cells")
    assert got[same] == (500.0, 500.0, "cells")
    assert got[off] == (500.0, 500.0, "cells")          # the number is kept, and a person is asked
    assert got[box] == (None, None, None)               # never 20 systems
    flagged = {q["id"]: q["detail"] for q in queue if q["check"] == "quantity" and q["id"] in ids}
    assert flagged == {off: "volume_text_mismatch", box: "container"}


# The buyer's last word and the re-confirm rule: one function, one interval -----------------------------------------

def v_row(cur, lid):
    return one(cur, "select last_confirmed_on::text, reconfirm_due from demand_v where id = %s", (lid,))


@needs_db
def test_reconfirm_after_is_three_months(cur):
    assert one(cur, "select demand_reconfirm_after() = interval '3 months'")[0] is True


@needs_db
def test_demand_v_last_confirmed_on_is_the_latest_buyer_date_not_the_stored_column(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"intent": "standing", "basis": "stated", "confirmed_on": "2026-12-03T09:00:00Z"})
    assert v_row(cur, lid)[0] == "2026-12-03"
    cur.execute("update crm_bulk_listings set repeat_confirmed_on = '2026-12-05' where id = %s", (lid,))
    assert v_row(cur, lid)[0] == "2026-12-05"          # a repeat confirmation counts, the stored column did not move
    cur.execute("update crm_bulk_listings set last_confirmed_on = '2026-12-10' where id = %s", (lid,))
    assert v_row(cur, lid)[0] == "2026-12-10"
    assert one(cur, "select demand_last_word(l)::text from crm_bulk_listings l where id = %s", (lid,))[0] == "2026-12-10"


@needs_db
def test_reconfirm_is_due_for_an_open_standing_line_after_three_months(cur):
    co = new_company(cur)
    old = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"})
    fresh = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"})
    cur.execute("update crm_bulk_listings set observed_on = current_date - 200, last_confirmed_on = current_date - 100 where id = %s", (old,))
    cur.execute("update crm_bulk_listings set observed_on = current_date - 200, last_confirmed_on = current_date - 20 where id = %s", (fresh,))
    assert v_row(cur, old)[1] is True
    assert v_row(cur, fresh)[1] is False
    # the buyer speaks again: no longer due
    cur.execute("update crm_bulk_listings set repeat_confirmed_on = current_date where id = %s", (old,))
    assert v_row(cur, old)[1] is False


@needs_db
def test_reconfirm_boundary_is_exactly_the_interval(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"})
    cur.execute("update crm_bulk_listings set observed_on = current_date - 400, last_confirmed_on = (current_date - demand_reconfirm_after())::date where id = %s", (lid,))
    assert v_row(cur, lid)[1] is True
    cur.execute("update crm_bulk_listings set last_confirmed_on = (current_date - demand_reconfirm_after())::date + 1 where id = %s", (lid,))
    assert v_row(cur, lid)[1] is False


@needs_db
def test_reconfirm_is_never_due_for_one_off_asks_or_closed_lines(cur):
    co = new_company(cur)
    one_off = new_demand(cur, co, spec={"intent": "request"})
    closed = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"}, status="closed", reason="expired")
    for lid in (one_off, closed):
        cur.execute("update crm_bulk_listings set observed_on = current_date - 400, last_confirmed_on = current_date - 400 where id = %s", (lid,))
        assert v_row(cur, lid)[1] is False


@needs_db
def test_a_line_with_no_buyer_date_counts_from_when_it_was_made(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"intent": "standing", "basis": "stated"})
    cur.execute("update crm_bulk_listings set observed_on = null, last_confirmed_on = null, context = '{}'::jsonb, "
                "created_at = now() - interval '5 months' where id = %s", (lid,))
    last, due = v_row(cur, lid)
    assert last is not None and due is True


@needs_db
def test_bad_dates_in_spec_and_context_do_not_abort_the_backfill(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"needed_by": "2026-13-45", "confirmed_on": "next week"},
                     context={"latest_buyer_response_on": "tomorrow"})
    strip_to_legacy(cur, [lid])
    cur.execute("update crm_bulk_listings set spec = spec || '{\"needed_by\": \"2026-02-31\"}' where id = %s", (lid,))
    run_backfill(cur)
    assert one(cur, "select l.last_confirmed_on::text, r.needed_by from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s", (lid,)) == ("2026-12-01", None)


# Backfill: reviewed decisions ---------------------------------------------------------------------------------------

@needs_db
def test_split_children_copy_every_column_of_the_parent_and_a_rerun_skips_them(cur):
    co = new_company(cur)
    parent = new_demand(cur, co, summary="Leaf 40 kWh and Zoe ZE40 packs", quantity="4 Leaf, 6 Zoe", source_id=f"gmail:{uuid.uuid4().hex}")
    cur.execute("""update crm_bulk_listings set repeat = true, repeat_quote = 'every month', repeat_confirmed_by = 'Alex',
                     unit_kwh = 40, substitutes = 'Zoe 41 kWh', product_family = 'EV packs', generation = 'gen2', part_lot_ok = true,
                     filled_short = false, lane = 'bulk' where id = %s""", (parent,))
    decisions = {"splits": [{"line": parent, "lines": [
        {"summary": "Leaf 40 kWh", "makes": ["Nissan"], "models": ["Leaf"], "qty_min": 4, "qty_max": 4, "qty_unit": "packs", "qty_source": "buyer"},
        {"summary": "Zoe ZE40", "makes": ["Renault"], "models": ["Zoe"], "qty_min": 6, "qty_max": 6, "qty_unit": "packs", "qty_source": "buyer"}]}]}
    report = {}
    bf.apply_decisions(cur, decisions, report)
    assert report["decisions"]["split_lines_made"] == 1
    child = f"{parent}_l2"
    cur.execute("select to_jsonb(l) - 'id' - 'ref' - 'line_no' - 'summary' - 'spec' - 'quantity' - 'qty_min' - 'qty_max' - 'qty_unit' - 'qty_source' - 'source_id' - 'context' - 'catalogue_id' - 'updated_at' from crm_bulk_listings l where id = %s", (child,))
    kid = cur.fetchone()[0]
    cur.execute("select to_jsonb(l) - 'id' - 'ref' - 'line_no' - 'summary' - 'spec' - 'quantity' - 'qty_min' - 'qty_max' - 'qty_unit' - 'qty_source' - 'source_id' - 'context' - 'catalogue_id' - 'updated_at' from crm_bulk_listings l where id = %s", (parent,))
    assert kid == cur.fetchone()[0]
    assert (kid["repeat"], kid["repeat_quote"], kid["substitutes"], kid["product_family"], kid["demand_status"]) == (True, "every month", "Zoe 41 kWh", "EV packs", "open")
    assert float(kid["unit_kwh"]) == 40
    cur.execute("select ref, line_no, spec->'models', qty_min, context->>'split_from' from crm_bulk_listings where id = %s", (child,))
    ref, line_no, models, qty_min, split_from = cur.fetchone()
    assert ref.startswith("W-") and ref != one(cur, "select ref from crm_bulk_listings where id = %s", (parent,))[0]
    assert (line_no, models, float(qty_min), split_from) == (2, ["Zoe"], 6.0, parent)
    # the same decisions again: nothing fails, nothing doubles
    report = {}
    bf.apply_decisions(cur, decisions, report)
    assert report["decisions"] == {"splits": 1, "split_lines_existing": 1}
    assert one(cur, "select count(*) from crm_bulk_listings where context->>'split_from' = %s", (parent,)) == (1,)


@needs_db
def test_repeat_on_a_line_closed_before_is_refused_with_a_clear_message(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, status="closed", reason="expired")
    with pytest.raises(SystemExit) as err:
        bf.apply_decisions(cur, {"repeat": [{"line": lid, "quote": "we take 10 a month", "confirmed_by": "Alex", "confirmed_on": "2026-12-10"}]}, {})
    assert "closed (expired)" in str(err.value) and "reopen it first" in str(err.value)
    assert one(cur, "select repeat, demand_status from crm_bulk_listings where id = %s", (lid,)) == (False, "not_filled")
    open_line = new_demand(cur, co)
    bf.apply_decisions(cur, {"repeat": [{"line": open_line, "quote": "we take 10 a month", "confirmed_by": "Alex", "confirmed_on": "2026-12-10"}]}, {})
    assert one(cur, "select repeat from crm_bulk_listings where id = %s", (open_line,)) == (True,)


# Only stated demand can be open: one guard, whoever writes ------------------------------------------------------------

def research_request(cur, co, ref):
    cur.execute("""insert into crm_demand_requests (ref, company_id, channel, basis, evidence_url)
                   values (%s, %s, 'research', 'researched', 'https://example.com/a') returning id""", (ref, co))
    return cur.fetchone()[0]


def line_state(cur, lid):
    return one(cur, "select demand_status, demand_status_reason from crm_bulk_listings where id = %s", (lid,))


@needs_db
def test_a_legacy_writer_cannot_reopen_a_closed_research_line(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, source_kind="research", source_url="https://example.com/a", status="closed", reason="expired")
    assert line_state(cur, lid) == ("not_filled", "lapsed")
    cur.execute("update crm_bulk_listings set status = 'open', closed_reason = null where id = %s", (lid,))
    assert line_state(cur, lid) == ("archived", "research")


@needs_db
def test_a_direct_write_of_open_under_a_research_request_is_archived_on_insert_and_update(cur):
    co = new_company(cur)
    request = research_request(cur, co, "W-t020")
    lid = f"v2_{uuid.uuid4().hex[:10]}"
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, status, spec, request_id, line_no,
                     demand_status) values (%s, 'demand', 'x', %s, 'Leaf', 'open', '{}', %s, 1, 'open')""", (lid, co, request))
    assert line_state(cur, lid) == ("archived", "research")
    cur.execute("update crm_bulk_listings set demand_status = 'open', demand_status_reason = null where id = %s", (lid,))
    assert line_state(cur, lid) == ("archived", "research")


@needs_db
def test_moving_a_line_to_a_researched_request_archives_it(cur):
    co = new_company(cur)
    lid = new_demand(cur, co)
    assert line_state(cur, lid) == ("open", None)
    cur.execute("update crm_bulk_listings set request_id = %s where id = %s", (research_request(cur, co, "W-t021"), lid))
    assert line_state(cur, lid) == ("archived", "research")


@needs_db
def test_a_request_that_turns_researched_archives_its_open_lines_and_turning_back_reopens_nothing(cur):
    co = new_company(cur)
    lid = new_demand(cur, co)
    done = new_demand(cur, co, status="closed", reason="bought_from_us")
    cur.execute("update crm_bulk_listings set request_id = (select request_id from crm_bulk_listings where id = %s) where id = %s", (lid, done))
    request = one(cur, "select request_id from crm_bulk_listings where id = %s", (lid,))[0]
    cur.execute("update crm_demand_requests set owner = 'Sean' where id = %s", (request,))
    assert line_state(cur, lid) == ("open", None)
    cur.execute("update crm_demand_requests set basis = 'inferred', evidence_quote = 'guess' where id = %s", (request,))
    assert line_state(cur, lid) == ("archived", "research")
    assert line_state(cur, done) == ("filled", None)       # a real outcome is kept
    cur.execute("update crm_demand_requests set basis = 'stated' where id = %s", (request,))
    assert line_state(cur, lid) == ("archived", "research")  # a person reopens


@needs_db
def test_a_research_line_without_a_link_inserts_and_shows_on_the_no_evidence_list(cur):
    import psycopg2
    co = new_company(cur)
    lid = new_demand(cur, co, source_kind="research", source_label="Their website")   # no source_url: the insert still works
    assert request_of(cur, lid)[:5] == ("researched", "research", None, "archived", "research")
    _, queue = run_backfill(cur)
    assert mine(queue, {lid}, "no_evidence") == [lid]
    # a request written directly is still held to the rule
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation):
        cur.execute("insert into crm_demand_requests (ref, company_id, channel, basis) values ('W-t022', %s, 'research', 'researched')", (co,))
    cur.execute("rollback to savepoint s")


@needs_db
def test_repeat_is_refused_on_a_line_of_a_researched_request(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, source_kind="research", source_url="https://example.com/a")
    with pytest.raises(SystemExit) as err:
        bf.apply_decisions(cur, {"repeat": [{"line": lid, "quote": "we take 10 a month", "confirmed_by": "Alex", "confirmed_on": "2026-12-10"}]}, {})
    assert "researched request" in str(err.value) and "only stated demand" in str(err.value)
    assert one(cur, "select repeat from crm_bulk_listings where id = %s", (lid,)) == (False,)


@needs_db
def test_a_split_rerun_leaves_line_one_alone(cur):
    co = new_company(cur)
    parent = new_demand(cur, co, summary="Leaf and Zoe packs", source_id=f"gmail:{uuid.uuid4().hex}")
    decisions = {"splits": [{"line": parent, "lines": [
        {"summary": "Leaf 40 kWh", "makes": ["Nissan"], "models": ["Leaf"], "qty_min": 4, "qty_max": 4, "qty_unit": "packs", "qty_source": "buyer"},
        {"summary": "Zoe ZE40", "makes": ["Renault"], "models": ["Zoe"], "qty_min": 6, "qty_max": 6, "qty_unit": "packs", "qty_source": "buyer"}]}]}
    bf.apply_decisions(cur, decisions, {})
    cur.execute("update crm_bulk_listings set summary = 'Leaf 40 kWh (edited by a person)', qty_max = 5 where id = %s", (parent,))
    bf.apply_decisions(cur, decisions, {})
    assert one(cur, "select summary, qty_max from crm_bulk_listings where id = %s", (parent,)) == ("Leaf 40 kWh (edited by a person)", 5)


@needs_db
def test_a_unique_violation_in_the_run_rolls_back_with_a_clear_message(cur, tmp_path, monkeypatch):
    import argparse
    import psycopg2

    class Conn:
        def __init__(self, real): self.real, self.rolled_back = real, False
        def set_session(self, **kw): pass
        def cursor(self): return self.real.cursor()
        def rollback(self): self.rolled_back = True

    def boom(*a, **k):
        raise psycopg2.errors.UniqueViolation("duplicate key")
    monkeypatch.setattr(bf, "backfill_lines", boom)
    conn = Conn(cur.connection)
    with pytest.raises(SystemExit) as err:
        bf.run(conn, argparse.Namespace(apply=False, decisions=None), tmp_path)
    assert conn.rolled_back and "run it again" in str(err.value)


@needs_db
def test_a_new_line_that_calls_itself_an_estimate_is_researched_and_not_open(cur):
    co = new_company(cur)
    lid = new_demand(cur, co, spec={"intent": "standing", "basis": "estimated"})   # an email line, no link
    assert request_of(cur, lid)[:5] == ("researched", "email", None, "archived", "research")
    assert one(cur, "select demand_basis_for_line('email', '{\"basis\": \"estimated\"}'), demand_basis_for_line('email', '{}'), "
                    "demand_basis_for_line('research', null)") == ("researched", "stated", "researched")
    _, queue = run_backfill(cur)
    assert mine(queue, {lid}, "no_evidence") == [lid]
