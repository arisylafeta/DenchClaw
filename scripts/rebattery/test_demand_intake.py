"""Demand v2 intake (migration 147 and demand_intake.py): one request header plus one line per product.

The rule tests run anywhere. The database tests run only against the disposable CRM test database
(scripts/rebattery/crm-test-db.sh up).
"""
import json
import os
import uuid

import pytest

import demand_intake as di
import model_aliases as ma
import demand_survey_import as survey
import demand_v2_backfill as bf

DB = os.environ.get("BULK_TRADES_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DB, reason="needs BULK_TRADES_TEST_DATABASE_URL")

ASK = {"buyer": "Intake Buyer", "wants": "Hyundai Kona and Nissan Leaf packs for conversions", "kind": "request",
       "basis": None, "status": "qualifying", "quantity": "10 packs", "volume": 10, "volume_unit": "packs",
       "needed_by": "2027-02-01", "email": "buyer@intake.test", "observed_on": "2026-12-10", "spec": {"formats": ["Packs"]},
       "source_kind": "email", "source_id": "email:m1", "source_label": "Gmail", "source_url": "https://mail/m1",
       "source_quote": "we need Kona and Leaf packs", "product_family": "kona"}


# Rules --------------------------------------------------------------------------------------------------------------

def test_a_single_product_ask_stays_one_line():
    row = {**ASK, "wants": "Hyundai Kona 64 kWh packs"}
    assert di.product_lines(row) == [{}]
    [line] = di.build_lines(row)
    assert line["wants"] == "Hyundai Kona 64 kWh packs" and line["volume"] == 10  # legacy fields as today
    assert line["v2"] == {"qty_min": 10.0, "qty_max": 10.0, "qty_unit": "packs", "qty_source": "buyer", "unit_kwh": 64.0}


def test_two_models_become_two_lines_and_nothing_is_attributed_to_a_line_the_buyer_did_not_name():
    lines = di.build_lines(ASK)
    assert len(lines) == 2
    assert sorted(line["wants"] for line in lines) == ["Hyundai Kona", "Nissan Leaf"]
    for line in lines:
        assert line["spec"]["models"] in (["Kona"], ["Leaf"]) and line["spec"]["formats"] == ["Packs"]
        assert line["volume"] is None and "v2" not in line or "qty_min" not in line.get("v2", {})
    assert [line["quantity"] for line in lines] == [None, None]  # the whole-ask quantity is on the header, never on line 1 alone
    assert lines[0]["source_id"] == "email:m1" and lines[1]["source_id"] is None


def one_line(text, **extra):
    """The lines the ask makes, for a plain text ask with a quantity."""
    return di.build_lines({**ASK, "wants": text, "spec": {"formats": ["Packs"]}, **extra})


def split(text, **extra):
    return di.build_lines({**ASK, "wants": text, "quantity": "12 packs", "volume": 12, "spec": {"formats": ["Packs"], "min_soh": 70}, **extra})


def test_different_kwh_tied_to_different_models_of_one_platform_are_different_packs():
    ioniq, ev9, ev6 = split("8 Ioniq 5 77.4 kWh and 4 EV9 99.8 kWh and Kia EV6 58 kWh")  # all E-GMP, three sizes
    assert [l["wants"] for l in (ioniq, ev9, ev6)] == ["8 Ioniq 5 77.4 kWh", "4 EV9 99.8 kWh", "Kia EV6 58 kWh"]
    assert [l["spec"]["kwh"] for l in (ioniq, ev9, ev6)] == [77.4, 99.8, 58]
    assert [l["product_family"] for l in (ioniq, ev9, ev6)] == ["hyundai ioniq 5 77.4 kwh", "kia ev9 99.8 kwh", "kia ev6 58 kwh"]
    two = split("Hyundai Kona 39 kWh and Kia Niro 64 kWh")  # the kona-niro platform: 39 and 64 are two packs
    assert [l["spec"]["kwh"] for l in two] == [39, 64]
    zoes = split("Renault Zoe Gen 2 52kWh, Zoe Gen 1 41kWh, Citroen C3 44kWh")
    assert [(l["spec"]["models"], l["spec"]["kwh"]) for l in zoes] == [(["Zoe"], 52), (["Zoe"], 41), (["C3"], 44)]


def test_net_and_gross_naming_of_one_pack_is_one_line_and_the_note_says_why():
    for text in ("VW ID.3 58 kWh net and VW ID.4 62 kWh gross", "Hyundai Kona 64 kWh and Kia Niro 64.8 kWh"):
        [line] = split(text)
        assert line["wants"] == text and "are one pack" in line["context"]["intake_note"] or "carry the same pack" in line["context"]["intake_note"]
    [meb] = split("VW ID.3 58 kWh net and VW ID.4 62 kWh gross")
    assert "58 and 62 kWh are one pack" in meb["context"]["intake_note"]
    assert len(split("VW ID.3 58 kWh and VW ID.4 77 kWh")) == 2  # 58 and 77 are different MEB packs
    assert ma.same_pack_kwh("meb", 58, 62) and ma.same_pack_kwh("meb", 77, 82) and not ma.same_pack_kwh("meb", 58, 77)
    assert ma.same_pack_kwh("kona-niro", 64, 64.8) and not ma.same_pack_kwh("egmp", 72.6, 77.4)


def test_a_line_keeps_the_buyers_clause_and_only_what_applies_to_it():
    row = {"spec": {"formats": ["Packs"], "min_soh": 70, "kwh": 77.4, "part_numbers": ["295B0-5SH0A"]}}
    leaf, zoe = split("Nissan Leaf 40 kWh pack 295B0-5SH0A; Renault ZOE 41 kWh at EUR 900", **row)
    assert leaf["wants"] == "Nissan Leaf 40 kWh pack 295B0-5SH0A" and zoe["wants"] == "Renault ZOE 41 kWh at EUR 900"
    assert leaf["spec"]["part_numbers"] == ["295B0-5SH0A"] and "part_numbers" not in zoe["spec"]
    assert (leaf["spec"]["kwh"], zoe["spec"]["kwh"]) == (40, 41)  # not the whole-row 77.4
    assert leaf["spec"]["min_soh"] == zoe["spec"]["min_soh"] == 70  # a condition of the whole ask stays
    assert leaf["spec"]["makes"] == ["Nissan"] and zoe["spec"]["models"] == ["Zoe"]
    # no clause names only the model: the line falls back to make and model, and to a kWh stated for the whole ask
    a, b = split("Renault Zoe and Citroen C3 packs, 52 kWh")
    assert (a["wants"], b["wants"]) == ("Renault Zoe 52 kWh", "Citroen C3 52 kWh")


def test_a_count_in_a_clause_is_the_buyers_for_that_product_otherwise_no_line_has_a_quantity():
    ioniq, ev9, ev6 = split("8 Ioniq 5 77.4 kWh and 4 EV9 99.8 kWh and Kia EV6 58 kWh")
    assert (ioniq["quantity"], ioniq["v2"]["qty_min"], ioniq["v2"]["qty_unit"], ioniq["v2"]["qty_source"]) == ("8 packs", 8, "packs", "buyer")
    assert ev9["v2"]["qty_min"] == 4 and ev9["v2"]["unit_kwh"] == 99.8
    assert ev6["quantity"] is None and "qty_min" not in ev6.get("v2", {})  # the whole-ask 12 is on no line
    for line in split("Hyundai Kona and Nissan Leaf packs"):
        assert line["quantity"] is None and "qty_min" not in line.get("v2", {})
    header = di.build_header({**ASK, "wants": "Hyundai Kona and Nissan Leaf packs"}, [])
    assert header["total_quantity"] == "10 packs"
    # a year, a kWh figure or an example is not a count
    for text in ("2019 Renault Zoe 41 kWh and Nissan Leaf 40 kWh", "60 kWh Renault Zoe and 40 kWh Nissan Leaf",
                 "Renault Zoe 41 kWh, e.g. 8 Nissan Leaf 40 kWh"):
        assert all(l["quantity"] is None for l in split(text)), text


def test_tesla_model_3_and_y_stay_two_lines_and_a_list_with_no_clauses_falls_back_to_make_and_model():
    assert len(split("Tesla Model 3 and Tesla Model Y packs")) == 2
    lines = split("Reference list: platforms (Renault Zoe, Nissan Leaf, Hyundai Kona/Kia Niro, BMW i3 and Tesla Model 3)")
    assert sorted(l["wants"] for l in lines) == ["BMW i3", "Hyundai Kona / Kia Niro", "Nissan Leaf", "Renault Zoe", "Tesla Model 3"]


def test_any_of_these_stays_one_line():
    for text in ("Any of Hyundai Kona or Nissan Leaf packs", "Either a Hyundai Kona or a Nissan Leaf pack",
                 "Hyundai Kona, Nissan Leaf or similar packs", "any one of Renault Zoe, Citroen C3 packs"):
        [line] = one_line(text)
        assert line["wants"] == text and line["context"]["intake_note"].startswith("kept as one line: the ask says any of")


def test_models_that_carry_one_pack_are_one_line_whatever_the_mix_of_names():
    for text in ("VW MEB packs, 55 kWh and 62 kWh: Volkswagen ID.3 and ID.4", "VW ID.3, ID.4 and ID.5 packs",
                 "Skoda Enyaq and Cupra Born packs", "Audi Q4 e-tron, VW ID.4 and Skoda Enyaq packs",
                 "Hyundai Ioniq 5 and Kia EV6 packs", "Hyundai Kona and Kia Niro 64 kWh packs"):
        [line] = one_line(text)
        assert line["wants"] == text and "carry the same pack" in line["context"]["intake_note"], text
        assert line["quantity"] == "10 packs"  # the one line keeps the buyer's quantity


def test_models_of_different_packs_split_and_a_group_is_one_line_inside_a_split():
    assert sorted(line["wants"] for line in one_line("Renault Zoe and Citroen C3 packs")) == ["Citroen C3", "Renault Zoe"]
    lines = one_line("VW ID.3, VW ID.4 and Renault Zoe packs")
    assert [line["wants"] for line in lines] == ["Volkswagen ID.3 / Volkswagen ID.4", "Renault Zoe"]
    assert lines[0]["spec"]["models"] == ["ID.3", "ID.4"] and lines[1]["quantity"] is None
    assert len(one_line("Hyundai Ioniq 5 and VW ID.4 packs")) == 2  # E-GMP and MEB are different packs


def test_a_number_or_a_short_word_that_only_looks_like_a_model_is_not_one():
    # "5 extra MG ZS EV ..." named MG 5, and "Kangoo ZE" named the model ZE
    for text in ("5 extra MG ZS EV 44.5 kWh battery packs, on top of the 10 long-range MG ZS packs already ordered",
                 "10 MG ZS EV packs and 5 spare modules"):
        assert len(one_line(text)) == 1, text
    assert len(one_line("Renault Kangoo ZE 24 kWh packs")) == 1
    assert len(one_line("MG ZS EV and MG 5 packs")) == 2  # the make straight before the number: both are asked for
    assert len(one_line("5 MG 5 packs and 5 MG 4 packs")) == 2


def test_stock_lines_are_lines_with_the_buyers_quantity_and_price():
    row = {**ASK, "wants": "Stock", "spec": {}, "stock_lines": [
        {"label": "Nissan Leaf 40 kWh pack", "quantity": 3, "targetPriceEur": 900},
        {"label": "LG E78 module", "quantity": 20}, {"label": "Mystery stock", "quantity": 2}]}
    a, b, c = di.build_lines(row)
    assert a["v2"]["qty_min"] == 3 and a["v2"]["qty_unit"] == "packs" and (a["max_price"], a["price_unit"]) == (900.0, "pack")
    assert b["v2"]["qty_unit"] == "modules" and b["max_price"] is None
    assert "v2" not in c or "qty_min" not in c["v2"]  # no unit named, so no number is stored


def test_quantity_the_buyer_did_not_state_stays_empty():
    several = {**ASK, "wants": "Hyundai Kona packs", "volume": None, "volume_unit": None, "quantity": "several packs"}
    assert "qty_min" not in (di.build_lines(several)[0].get("v2") or {})
    floor = {**several, "quantity": "50 packs, our floor"}
    assert di.build_lines(floor)[0]["v2"]["qty_source"] == "us"


def test_header_carries_basis_evidence_channel_detail_and_rules():
    row = {**ASK, "max_price": 20, "price_currency": "EUR", "price_unit": "kWh", "timing": "Within 3 months",
           "needed_by": None, "context": {"owner": "Sean"}}
    h = di.build_header(row, di.build_lines(row))
    assert "basis" not in h and h["owner"] == "Sean"  # stated is the database's default (143)
    assert h["owner"] == "Sean" and h["source_key"] == "email:email:m1"
    assert h["total_quantity"] == "10 packs" and h["price_rule"] == "max EUR 20 per kWh"
    assert h["evidence_url"] == "https://mail/m1" and h["evidence_quote"] == "we need Kona and Leaf packs"
    assert h["channel_detail"] == "Gmail (buyer@intake.test)" and h["conditions"] == "When: Within 3 months"
    assert "owner" not in di.build_header({**ASK, "context": {"owner": "Bob"}}, [])  # the database defaults it


def test_researched_and_estimated_asks_are_not_stated():
    researched = di.build_header({**ASK, "source_kind": "research", "max_price": 5, "price_currency": "EUR", "price_unit": "kWh"}, [])
    assert "basis" not in researched and "price_rule" not in researched  # the channel makes it researched in the database
    inferred = di.build_header({**ASK, "basis": "estimated", "source_quote": None}, [])
    assert "basis" not in inferred and "evidence_quote" not in inferred  # the database decides; no quote is made up
    assert inferred["evidence_url"] == "https://mail/m1"
    assert di.build_header({**ASK, "request_basis": "inferred"}, [])["basis"] == "inferred"
    assert "price_rule" not in di.build_header({**ASK, "basis": "estimated", "max_price": 5, "price_currency": "EUR",
                                                "price_unit": "kWh"}, [])


def test_regular_buying_is_only_a_flag_for_review():
    for row, found in (({**ASK, "regularly": "yes, every month"}, "form answer"), ({**ASK, "regular": True}, "form answer"),
                       ({**ASK, "timing": "ongoing, about 20 a month"}, "timing")):
        line = di.build_lines(row)[0]
        assert line["context"]["repeat_candidate"]["found_in"] == found
        assert not line.get("repeat") and "repeat" not in line["context"]
    assert "context" not in di.build_lines({**ASK, "wants": "Hyundai Kona packs"})[0]


# Database -----------------------------------------------------------------------------------------------------------

@pytest.fixture
def cur():
    import psycopg2
    import psycopg2.extras
    conn = psycopg2.connect(DB)
    cursor = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    yield cursor
    conn.rollback()
    conn.close()


def company(cur):
    cid = f"in_co_{uuid.uuid4().hex[:8]}"
    cur.execute("insert into crm_companies (id, name) values (%s, 'Intake test buyer')", (cid,))
    return cid


def make(cur, row=None, **extra):
    row = {**ASK, "source_id": f"email:{uuid.uuid4().hex[:8]}", "company_id": company(cur), **(row or {}), **extra}
    return row, di.create_request(cur, row, ids=bf.load_catalogue(cur, {}))


def lines_of(cur, request_id):
    cur.execute("select * from crm_bulk_listings where request_id = %s order by line_no", (request_id,))
    return cur.fetchall()


@needs_db
def test_one_request_with_a_line_per_product_refs_and_numbers(cur):
    row, result = make(cur)
    assert result["created"] and [line["line_no"] for line in result["lines"]] == [1, 2]
    refs = [result["request_ref"]] + [line["ref"] for line in result["lines"][1:]]
    assert len(set(refs)) == 2 and result["lines"][0]["ref"] == result["request_ref"]  # request and line 1: one ask
    cur.execute("select count(*) as n from crm_demand_requests where company_id = %s", (row["company_id"],))
    assert cur.fetchone()["n"] == 1  # the 143 trigger did not add a one-line request per line
    first, second = lines_of(cur, result["request_id"])
    assert first["status"] == "qualifying" and first["demand_status"] == "open" and first["spec"]["intent"] == "request"
    assert (first["quantity"], second["quantity"]) == (None, None)
    assert first["observed_on"].isoformat() == "2026-12-10" and first["last_confirmed_on"].isoformat() == "2026-12-10"
    cur.execute("select * from crm_demand_requests where id = %s", (result["request_id"],))
    req = cur.fetchone()
    assert (req["owner"], req["channel"], req["basis"], req["total_quantity"], req["asked_on"].isoformat()) == (
        "Alex", "email", "stated", "10 packs", "2026-12-10")
    assert req["evidence_url"] == "https://mail/m1" and req["channel_detail"] == "Gmail (buyer@intake.test)"
    assert [r["line_no"] for r in lines_of(cur, result["request_id"])] == [1, 2]


@needs_db
def test_a_single_line_ask_has_one_line_with_the_buyers_quantity_and_catalogue_product(cur):
    row, result = make(cur, wants="Hyundai Kona 64 kWh packs")
    [line] = lines_of(cur, result["request_id"])
    assert (line["qty_min"], line["qty_max"], line["qty_unit"], line["qty_source"]) == (10, 10, "packs", "buyer")
    assert line["catalogue_id"] == "pack:hyundai-kona-64kwh" or line["catalogue_id"].startswith("pack:hyundai-kona")
    assert line["unit_kwh"] == 64 and line["repeat"] is False


@needs_db
def test_the_same_source_imported_again_adds_nothing(cur):
    row, first = make(cur)
    again = di.create_request(cur, row, ids=bf.load_catalogue(cur, {}))
    assert again["created"] is False and again["request_id"] == first["request_id"] and again["lines"] == first["lines"]
    cur.execute("select count(*) as n from crm_bulk_listings where request_id = %s", (first["request_id"],))
    assert cur.fetchone()["n"] == 2


@needs_db
def test_the_importer_inserts_once_and_a_second_run_changes_nothing(cur):
    row = {**ASK, "source_id": f"sourcing_request:{uuid.uuid4().hex[:6]}", "company_id": company(cur), "kind": "request",
           "source_label": "Sourcing request", "regularly": "yes, monthly"}
    assert survey.insert(cur, dict(row)) is True
    assert survey.insert(cur, dict(row)) is False
    cur.execute("""select l.line_no, l.context, r.channel from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id
                   where l.company_id = %s order by l.line_no""", (row["company_id"],))
    found = cur.fetchall()
    assert [f["line_no"] for f in found] == [1, 2] and found[0]["channel"] == "website_form"
    assert found[0]["context"]["repeat_candidate"]["quote"] == "yes, monthly"
    cur.execute("select count(*) as n from crm_bulk_listings where company_id = %s and repeat", (row["company_id"],))
    assert cur.fetchone()["n"] == 0


@needs_db
def test_a_product_the_buyer_already_has_open_is_not_added_twice(cur):
    cid = company(cur)
    survey.insert(cur, {**ASK, "wants": "Hyundai Kona packs", "company_id": cid, "source_id": "email:a", "product_family": "hyundai kona"})
    assert survey.insert(cur, {**ASK, "company_id": cid, "source_id": "email:b"}) is True
    cur.execute("select count(*) as n from crm_bulk_listings where company_id = %s and kind = 'demand'", (cid,))
    assert cur.fetchone()["n"] == 2  # Kona was there; the Leaf line came in under the new request


@needs_db
def test_a_later_card_from_the_same_source_adds_the_new_product_as_a_line_and_the_same_product_adds_nothing(cur):
    cid, source = company(cur), f"email:{uuid.uuid4().hex[:6]}"
    first = {**ASK, "wants": "Hyundai Kona packs", "company_id": cid, "source_id": source, "product_family": "hyundai kona"}
    assert survey.insert(cur, dict(first)) is True
    cur.execute("select request_id from crm_bulk_listings where company_id = %s", (cid,))
    request_id = cur.fetchone()["request_id"]
    # the same source again, now with a second product: Kona is already a line, Leaf is new
    both = {**first, "wants": "Hyundai Kona and Nissan Leaf packs"}
    assert survey.insert(cur, dict(both)) is True
    lines = lines_of(cur, request_id)
    assert [l["line_no"] for l in lines] == [1, 2] and lines[1]["summary"] == "Nissan Leaf"
    assert lines[0]["source_id"] == source and lines[1]["source_id"] is None  # the source id stays on line 1, as in TS
    cur.execute("select count(*) as n from crm_demand_requests where company_id = %s", (cid,))
    assert cur.fetchone()["n"] == 1
    # and again, and the single product again: nothing is added
    assert survey.insert(cur, dict(both)) is False and survey.insert(cur, dict(first)) is False
    assert len(lines_of(cur, request_id)) == 2


@needs_db
def test_when_line_1_is_dropped_the_request_keeps_its_evidence_and_the_first_written_line_carries_the_source(cur):
    cid = company(cur)
    survey.insert(cur, {**ASK, "wants": "Hyundai Kona packs", "company_id": cid, "source_id": "email:a", "product_family": "hyundai kona"})
    assert survey.insert(cur, {**ASK, "company_id": cid, "source_id": "email:b"}) is True  # Kona is open already: only Leaf
    cur.execute("""select r.*, l.summary, l.source_id, l.ref as line_ref, l.line_no from crm_demand_requests r
                   join crm_bulk_listings l on l.request_id = r.id where r.source_key = 'email:email:b'""")
    [found] = cur.fetchall()
    assert found["summary"] == "Nissan Leaf" and found["line_no"] == 1 and found["line_ref"] == found["ref"]
    assert found["source_id"] == "email:b" and found["evidence_url"] == "https://mail/m1"
    assert found["evidence_quote"] == "we need Kona and Leaf packs"
    # a re-import finds the same request and the same lines: nothing is added, Kona is not resurrected
    assert survey.insert(cur, {**ASK, "company_id": cid, "source_id": "email:b"}) is False


@needs_db
def test_channel_must_come_from_the_fixed_list(cur):
    import psycopg2
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation):
        make(cur, source_id="email:bad", channel="carrier_pigeon")
    cur.execute("rollback to savepoint s")


@needs_db
def test_researched_and_inferred_need_their_evidence_and_their_lines_are_archived(cur):
    import psycopg2
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation, match="evidence_url"):  # 143's trigger, not a copy of its rule
        make(cur, source_kind="research", source_url=None, source_id="research:1")
    cur.execute("rollback to savepoint s")
    _row, result = make(cur, source_kind="research", source_url="https://news/x", source_id="research:2")
    [first, _] = lines_of(cur, result["request_id"])
    assert (first["demand_status"], first["demand_status_reason"]) == ("archived", "research")
    cur.execute("select basis from crm_demand_requests where id = %s", (result["request_id"],))
    assert cur.fetchone()["basis"] == "researched"
    # the legacy status is left as written: 143 archives the new open line, with its one reason
    assert first["status"] == "qualifying"
    cur.execute("savepoint s")
    with pytest.raises(psycopg2.errors.CheckViolation, match="evidence_quote"):
        cur.execute("select demand_request_create(%s::jsonb, %s::jsonb)", (json.dumps({"basis": "inferred"}),
                    json.dumps([{"buyer": "B", "wants": "x"}])))
    cur.execute("rollback to savepoint s")


@needs_db
def test_a_later_card_from_the_same_email_adds_the_next_line(cur):
    row, result = make(cur, wants="Hyundai Kona packs")
    added = cur.execute("select demand_request_add_line(%s, %s::jsonb) as line",
                        (result["request_id"], json.dumps({"buyer": "Intake Buyer", "wants": "Zoe packs", "kind": "request"})))
    cur.execute("select line_no from crm_bulk_listings where request_id = %s order by line_no", (result["request_id"],))
    assert [r["line_no"] for r in cur.fetchall()] == [1, 2]


@needs_db
def test_a_catalogue_product_that_does_not_exist_is_dropped_not_an_error(cur):
    cur.execute("select demand_request_create(%s::jsonb, %s::jsonb) as r", (json.dumps({}), json.dumps(
        [{"buyer": "B", "wants": "x", "v2": {"catalogue_id": "pack:nope"}}])))
    request = cur.fetchone()["r"]
    [line] = lines_of(cur, request["request_id"])
    assert line["catalogue_id"] is None


@needs_db
def test_an_estimated_row_becomes_a_researched_request_with_its_line_archived(cur):
    import psycopg2
    _row, result = make(cur, kind="standing", needed_by=None, basis="estimated", source_quote=None)
    cur.execute("select basis, evidence_url from crm_demand_requests where id = %s", (result["request_id"],))
    req = cur.fetchone()
    assert (req["basis"], req["evidence_url"]) == ("researched", "https://mail/m1")
    first = lines_of(cur, result["request_id"])[0]
    assert (first["demand_status"], first["demand_status_reason"]) == ("archived", "research")
    cur.execute("savepoint s")  # no URL and no quote: 143's clear error, never a quiet "stated"
    with pytest.raises(psycopg2.errors.CheckViolation, match="evidence_url"):
        make(cur, kind="standing", needed_by=None, basis="estimated", source_quote=None, source_url=None)
    cur.execute("rollback to savepoint s")


@needs_db
def test_an_ordinary_row_stays_stated_and_open_and_an_explicit_header_basis_wins(cur):
    _row, result = make(cur)
    cur.execute("select basis from crm_demand_requests where id = %s", (result["request_id"],))
    assert cur.fetchone()["basis"] == "stated"
    assert lines_of(cur, result["request_id"])[0]["demand_status"] == "open"
    _row, result = make(cur, kind="standing", needed_by=None, basis="estimated", request_basis="stated")
    cur.execute("select basis from crm_demand_requests where id = %s", (result["request_id"],))
    assert cur.fetchone()["basis"] == "stated"
    assert lines_of(cur, result["request_id"])[0]["demand_status"] == "open"
