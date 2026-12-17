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
               reason=None, spec=None, context=None, source_kind="email", source_label="Email", source_id=None):
    lid = f"v2_{uuid.uuid4().hex[:10]}"
    spec = {"intent": "request", **(spec or {})}
    cur.execute("""insert into crm_bulk_listings (id, kind, party, company_id, summary, quantity, status, closed_reason,
                     observed_on, source_kind, source_label, source_id, spec, context)
                   values (%s, 'demand', 'V2 test buyer', %s, %s, %s, %s, %s, '2026-12-01', %s, %s, %s, %s::jsonb, %s::jsonb)""",
                (lid, company_id, summary, quantity, status, reason, source_kind, source_label, source_id, json.dumps(spec),
                 json.dumps(context or {})))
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
                          spec={"intent": "standing", "basis": "stated"})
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
