"""Demand intake (demand v2, phase 3): one request header plus one line per product.

Every Python path that writes a new demand row builds the same pieces here and hands them to the database function
demand_request_create (migration 147), which owns the rules that must not differ between writers: W- codes, line
numbers, the channel list, basis and evidence, the catalogue check. This module only reads the ask:

  product_lines(row)   one entry per product the ask names (a stock line list, or two or more catalogue models)
  build_lines(row)     the lines as the function takes them: the legacy crm_bulk_demand columns, plus "v2" (quantity
                       and who gave it, catalogue product, unit kWh) when the buyer's own words support it
  build_header(row)    buyer, total quantity, price rule, needed by, channel and evidence, basis, owner
  repeat_candidate(row) the buyer's own words that suggest regular buying. Only a flag for review: Repeat needs a person.

Quantity and product reading is demand_lines.py, shared with the backfill.
"""
import json
import re

import model_aliases as ma
from demand_lifecycle import family_key
from demand_lines import (KWH_KEYS, REPEAT_WORDS, _strings, catalogue_pick, informative, line_kwh, line_models, line_quantity,
                          pack_entries, pack_groups)

OWNERS = ("Alex", "Ari", "Sean")
# "any of these" is one line with a product family, not several products
ANY_OF = re.compile(r"\bany (?:one )?of\b|\beither\b|\bor (?:similar|equivalent)\b", re.I)
# the spec keys the crm_bulk_demand view moves into typed columns
VIEW_COLUMNS = ["status", "product_family", "reputation", "kind", "basis", "buyer", "company_id", "person_id", "contact",
                "email", "wants", "quantity", "location", "note", "needed_by", "volume", "volume_unit", "max_price",
                "price_currency", "price_unit", "spec", "observed_on", "confirmed_on", "source_kind", "source_id",
                "source_label", "source_url", "source_quote", "source_thread"]
UNIT_WORDS = (("modules", r"modules?"), ("cells", r"cells?"), ("systems", r"systems?|containers?|megapacks?"),
              ("packs", r"packs?"))
PRICE_UNIT = {"packs": "pack", "modules": "module", "cells": "cell", "systems": "system"}
FORM_ANSWER_KEYS = ("regularly", "regular", "recurring")


def read_row(row, wants=None):
    """The row as the readers in demand_lines see a stored line: summary, quantity and a spec that carries the typed
    columns (intent, basis, volume ...) the way crm_bulk_listings keeps them."""
    spec = dict(row.get("spec") or {})
    for key, name in (("kind", "intent"), ("basis", "basis"), ("volume", "volume"), ("volume_unit", "volume_unit")):
        if row.get(key) is not None:
            spec[name] = row[key]
    return {"spec": spec, "summary": wants or row.get("wants") or "", "quantity": row.get("quantity")}


def unit_word(text):
    for unit, rx in UNIT_WORDS:
        if re.search(rf"\b(?:{rx})\b", text or "", re.I):
            return unit
    return None


def product_lines(row):
    """One dict of overrides per product. A single-product ask returns [{}]: the row itself is the line.

    Split when the ask lists stock lines (each with its own quantity), or names models of two or more different packs.
    Models that carry the same physical pack (ID.3, ID.4 and Enyaq are one MEB pack, see model_aliases platforms) are
    one product, so they stay one line, and so does 'any of these'. A line kept whole for either reason says why in
    its context, for the hand-check list. Nothing is attributed to a line the buyer did not attribute to it: a split
    line carries no quantity unless the buyer gave one for that product.
    """
    stock = [s for s in (row.get("stock_lines") or []) if isinstance(s, dict) and s.get("label")]
    if len(stock) > 1:
        out = []
        for line in stock:
            label = str(line["label"]).strip()
            unit = unit_word(label)
            qty = line.get("quantity")
            qty = float(qty) if isinstance(qty, (int, float)) and qty > 0 else None
            item = {"wants": label, "quantity": f"{qty:g} x {label}" if qty else None, "volume": None, "volume_unit": None}
            if qty and unit:
                item["v2"] = {"qty_min": qty, "qty_max": qty, "qty_unit": unit, "qty_source": "buyer"}
            price = line.get("targetPriceEur")
            if isinstance(price, (int, float)) and price > 0 and unit in PRICE_UNIT:
                item.update(max_price=float(price), price_currency="EUR", price_unit=PRICE_UNIT[unit])
            out.append(item)
        return out
    text = " ".join(filter(None, [row.get("wants"), row.get("note")]))
    models = line_models(read_row(row))
    groups = pack_groups(models)
    names = ", ".join(f"{m['make']} {m['model']}" for m in models)
    if len(groups) > 1 and ANY_OF.search(text):
        return [{"intake_note": f"kept as one line: the ask says any of these ({names})"}]
    entries = pack_entries(row.get("wants"), models, line_kwh(read_row(row))) if models else []
    if len(entries) > 1:
        return [entry_piece(row, entry) for entry in entries]
    if len(models) > 1 and len(groups) == 1:
        note = f"kept as one line: {names} carry the same pack ({ma.pack_family(models[0]['make'], models[0]['slug'])})"
        if entries and len(entries[0]["kwhs"]) > 1:
            figures = " and ".join(f"{k:g}" for k in entries[0]["kwhs"])
            note += f"; {figures} kWh are one pack (net and gross naming, model_aliases sameKwh)"
        return [{"intake_note": note}]
    return [{}]


def entry_piece(row, entry):
    """The line overrides for one product of a split ask. The line keeps the buyer's own clause(s) for the product, the
    count only when a clause states one, and in its spec only what applies to it (its make, models and kWh). What the
    whole ask states (SoH floor, chemistry, formats, delivery) stays in the spec as the buyer gave it; the whole-ask
    quantity stays on the request header, on no line."""
    models = entry["models"]
    makes = list(dict.fromkeys(m["make"] for m in models))
    label = " / ".join(f"{m['make']} {m['model']}" for m in models)
    kwh = entry["kwh"]
    spec = {k: v for k, v in (row.get("spec") or {}).items()
            if k not in KWH_KEYS + ("part_numbers", "make", "model", "makes", "models")}
    spec.update(makes=makes, models=[m["model"] for m in models])
    if kwh is not None:
        spec["kwh"] = kwh
    own = [c for c in entry["clauses"] if informative(c)]
    wants = "; ".join(own) if own else (f"{label} {ma.kwh_text(kwh)} kWh" if kwh is not None else label)
    parts = [p for p in _strings((row.get("spec") or {}).get("part_numbers")) if any(p.lower() in c.lower() for c in own)]
    if parts:
        spec["part_numbers"] = parts
    piece = {"wants": wants, "spec": spec, "quantity": None, "volume": None, "volume_unit": None,
             "product_family": family_key(f"{label} {ma.kwh_text(kwh)} kwh" if kwh is not None else label)}
    if entry["count"]:
        unit = next(filter(None, map(unit_word, own)), None) or "packs"
        piece["quantity"] = f"{entry['count']:g} {unit}"
        piece["v2"] = {"qty_min": entry["count"], "qty_max": entry["count"], "qty_unit": unit, "qty_source": "buyer"}
    return piece


def build_lines(row, catalogue_ids=frozenset()):
    """The lines for demand_request_create, in order."""
    pieces = product_lines(row)
    split = len(pieces) > 1
    lines = []
    for n, piece in enumerate(pieces, start=1):
        line = {k: row.get(k) for k in VIEW_COLUMNS}
        v2 = dict(piece.pop("v2", None) or {})
        note = piece.pop("intake_note", None)
        piece_family = piece.pop("product_family", None)
        line.update(piece)
        if split:
            line["product_family"] = piece_family or family_key(line["wants"])
            if n > 1:
                line["source_id"] = None  # the request's source id stays on line 1, where importers look it up
            ctx = dict(row.get("context") or {})
            ctx["ask"] = row.get("wants")
            line["context"] = ctx
        elif row.get("context"):
            line["context"] = row["context"]
        if note:
            line["context"] = {**(line.get("context") or {}), "intake_note": note}
        stored = read_row(line)
        if not v2 and not split:
            qmin, qmax, qunit, _flag, source = line_quantity(stored)
            if qmin is not None or qmax is not None:
                v2.update(qty_min=qmin, qty_max=qmax, qty_unit=qunit, qty_source=source)
        models = line_models(stored)
        cat, _variant = catalogue_pick(models, stored["spec"], line_kwh(stored), catalogue_ids)
        if cat:
            v2["catalogue_id"] = cat
        unit = v2.get("qty_unit")
        kwh = line_kwh(stored)
        if kwh is not None and unit in ("packs", "modules", "systems") and (v2.get("qty_min") or v2.get("qty_max")):
            v2["unit_kwh"] = kwh
        if v2:
            line["v2"] = v2
        candidate = repeat_candidate(row)
        if candidate:
            line["context"] = {**(line.get("context") or {}), "repeat_candidate": candidate}
        if row.get("lane"):
            line["lane"] = row["lane"]
        lines.append(line)
    return lines


def form_answer(row):
    """The buyer's answer to a 'regularly?' question, when the form asked one (any of FORM_ANSWER_KEYS)."""
    for key in FORM_ANSWER_KEYS:
        value = row.get(key)
        if value in (None, "", False, [], 0):
            continue
        return value if isinstance(value, str) else f"{key}: yes"
    return None


def repeat_candidate(row):
    """{quote, found_in} when the buyer's own words suggest regular buying, else None. A flag for a person to review:
    nothing here sets Repeat, which needs the buyer's quote, a date and a person's yes."""
    answer = form_answer(row)
    if answer:
        return {"quote": str(answer)[:300], "found_in": "form answer"}
    for key in ("timing", "quantity", "wants", "note"):
        text = row.get(key)
        hit = REPEAT_WORDS.search(text) if isinstance(text, str) else None
        if hit:
            start = max(0, hit.start() - 60)
            return {"quote": text[start:hit.end() + 60].strip(), "found_in": key}
    return None


def buyers_own_word(row):
    """True when the ask is the buyer's own words, not research or an estimate. One reading of the row for the price
    rule and the evidence quote. The database decides the stored basis (143: demand_basis_for_line)."""
    return row.get("basis") != "estimated" and row.get("source_kind") != "research"


def build_header(row, lines):
    """The request header: what the ask says about the whole request. Anything left out the database function
    fills from line 1 (buyer, channel from the source, asked on, needed by)."""
    # The stored basis is the database's call (143), from the channel and line 1's spec. The header names one only when
    # the source row states a request basis explicitly (its own "request_basis", not the line's legacy "estimated").
    stated = buyers_own_word(row)
    explicit = row.get("request_basis")
    source_id = row.get("source_id")
    header = {"basis": explicit if explicit in ("stated", "researched", "inferred") else None,
              "source_key": f"{row['source_kind']}:{source_id}" if source_id and row.get("source_kind") else None}
    ctx_owner = (row.get("context") or {}).get("owner")
    header["owner"] = ctx_owner if ctx_owner in OWNERS else None
    for key in ("batch_rule", "price_rule", "follows_request_id", "conditions", "channel", "total_quantity"):
        header[key] = row.get(key)
    if not header["total_quantity"]:
        volume = row.get("volume")
        header["total_quantity"] = (row.get("quantity")
                                    or (f"{volume:g} {row.get('volume_unit')}" if volume and row.get("volume_unit") else None))
    if not header["price_rule"] and row.get("max_price") and stated:
        header["price_rule"] = f"max {row['price_currency']} {row['max_price']:g} per {row['price_unit']}"
    timing = row.get("timing")
    if not header["conditions"] and timing and not re.search(r"\d{4}-\d{2}-\d{2}", str(timing)):
        header["conditions"] = f"When: {timing}"
    # where it came from: the sender or form, and the buyer's own words
    detail = " ".join(filter(None, [row.get("source_label"), f"({row['email']})" if row.get("email") else None]))
    header["channel_detail"] = detail or None
    header["evidence_url"] = row.get("source_url")
    header["evidence_quote"] = row.get("source_quote") or (row.get("wants") if stated else None)
    return {k: v for k, v in header.items() if v is not None}


def catalogue_ids(cur):
    cur.execute("select id from crm_product_catalogue")
    return {r["id"] if isinstance(r, dict) else r[0] for r in cur.fetchall()}


def create_request(cur, row, lines=None, ids=None):
    """Writes the ask as one request with its lines. Returns the function's result: {request_id, request_ref, created,
    lines: [{id, ref, line_no}]}. created is false when the same source was imported before (nothing is added).
    lines: the lines to write when the caller dropped some (already covered by open demand)."""
    lines = lines if lines is not None else build_lines(row, catalogue_ids(cur) if ids is None else ids)
    cur.execute("select demand_request_create(%s::jsonb, %s::jsonb) as result",
                (json.dumps(build_header(row, lines), default=str), json.dumps(lines, default=str)))
    found = cur.fetchone()
    return found["result"] if isinstance(found, dict) else found[0]


def request_for_source(cur, row):
    """The request an earlier import of this source made, else None (the same key demand_request_create stores)."""
    if not (row.get("source_id") and row.get("source_kind")):
        return None
    cur.execute("select id from crm_demand_requests where source_key = %s", (f"{row['source_kind']}:{row['source_id']}",))
    found = cur.fetchone()
    return (found["id"] if isinstance(found, dict) else found[0]) if found else None


def request_families(cur, request_id):
    """The product families of the request's lines, whatever their status: a product the request already has."""
    cur.execute("select product_family from crm_bulk_listings where request_id = %s", (request_id,))
    return {family_key(r["product_family"] if isinstance(r, dict) else r[0]) for r in cur.fetchall()}


def add_line(cur, request_id, line):
    """One more line on an existing request, as the TypeScript acceptDemand does for a later card of the same source:
    the source id stays on the first line only."""
    cur.execute("select demand_request_add_line(%s, %s::jsonb) as result", (request_id, json.dumps({**line, "source_id": None}, default=str)))
    found = cur.fetchone()
    return found["result"] if isinstance(found, dict) else found[0]
