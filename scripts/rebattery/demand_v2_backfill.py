#!/usr/bin/env python3
"""Demand v2 backfill (phase 2 of the CRM buyer and demand plan, agreed 17 Dec 2026). Needs migration 143.

Fills the new fields from what the CRM already holds, and writes a preview with the hand-check lists:

  catalogue   crm_product_catalogue from model_aliases.json, one row per model and per nominal kWh variant
  requests    one crm_demand_requests row per demand row that has none (its W- code, buyer, owner, channel,
              basis stated or researched, evidence, asked on); the row becomes line 1 of it. A line under a
              researched request is archived (research) instead of open: only stated demand is work
  lines       demand_status and reason from status and closed_reason; duplicate_of from context.duplicate_of;
              last_confirmed_on from the buyer's own dates only; quantity min, max, unit and who gave it, from the
              quantity text when it reads as one quantity; the catalogue product when the line names one model
  companies   persona from buyer_category and segment (marked migrated until a person confirms), what_they_do
              from the profile's activities, account_state prospect when there has been no conversation
  decisions   a reviewed JSON file (--decisions) applies what a person settled: Repeat lines with the buyer's
              words, splits of multi-product rows into lines, personas, companies to archive

Repeat is never set by rule: it needs the buyer's words and a person's yes, so the preview lists candidates.

Preview is the default: everything runs in one REPEATABLE READ transaction that is rolled back, and the reports go
to --out. The hand-check lists include no_evidence (open lines, and lines archived as research, whose request has no link or quote), paid_but_open
(a person closes them), and duplicate_no_keeper.
--apply commits, unless buyer wants or the legacy demand fields changed or a demand row is not in exactly one place:
then it rolls back too. Run --apply on the live CRM only after a backup and explicit approval.

  demand_v2_backfill.py --dsn postgres://.../denchclaw --out /tmp/preview
  demand_v2_backfill.py --dsn ... --decisions reviewed.json --out /tmp/preview
  demand_v2_backfill.py --dsn ... --decisions reviewed.json --out /tmp/run --apply
"""
import argparse
import csv
import json
import re
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import model_aliases as ma  # noqa: E402

# Personas -----------------------------------------------------------------------------------------------------------

EVC, REP, MOD, SLS, PACK, LSS, TRD, OTHER = (
    "ev_conversion", "repair_refurb", "module_harvesting", "second_life_storage", "pack_builder",
    "large_scale_storage", "trader", "other")
CATEGORY = {
    "EV Converter": {EVC}, "Refurbishers": {REP}, "Repurposer": {MOD, SLS, PACK},
    "Battery Brokers / Traders": {TRD}, "Broker/Platform": {TRD},
    "BESS Integrator": {SLS, LSS}, "Grid-scale storage builders": {LSS},
    "Second-life stationary BESS builders": {SLS}, "Residential energy storage builders": {SLS, PACK},
    "Utility/Energy Co": {LSS},
}
SEGMENT = {
    "EV conversion": {EVC}, "Battery repair": {REP}, "Storage integrator": {SLS, LSS}, "Second-life storage": {SLS},
    "Trader / broker": {TRD}, "Grid-scale developer": {LSS}, "Utility": {LSS}, "Pack builder": {PACK},
    "Cell distributor": {TRD},
}
# Category or segment values that are known and are no buyer persona of the seven.
OTHER_VALUES = {
    "Other / Adjacent", "Solar/Off-grid Provider", "OEM/Fleet", "Other", "Buyer prospect",
    "Electric motorcycle battery swapping networks", "Industrial / marine", "E-mobility", "Solar / off-grid", "OEM / fleet",
}
# Recyclers and dismantlers are a type, not a buyer persona.
NOT_A_BUYER = {"Recycler", "Salvage / dismantler"}
ACTIVITY_HINT = {
    "converts_vehicles": {EVC}, "repairs_ev_packs": {REP}, "repairs_hybrid_packs": {REP}, "replaces_modules": {REP},
    "replaces_cells": {REP}, "builds_packs_from_cells": {PACK}, "dismantles_modules": {MOD},
    "integrates_storage": {SLS, LSS}, "trades_used_batteries": {TRD},
}
SPECIALISM_HINT = {
    "EV conversion": {EVC}, "Battery repair": {REP}, "Pack building": {PACK}, "Second-life batteries": {SLS},
    "Battery trading": {TRD}, "Storage systems": {SLS, LSS},
}
DOSSIER_HINT = {"trader": {TRD}, "module_builder": {MOD}, "integrator": {SLS, LSS}}
WHAT_THEY_DO = {
    "repairs_ev_packs", "repairs_hybrid_packs", "replaces_modules", "replaces_cells", "builds_packs_from_cells",
    "sells_loose_cells", "sells_finished_batteries", "integrates_storage", "converts_vehicles", "recycles",
    "trades_used_batteries", "manufactures_batteries",
}


def activities(profile):
    out = []
    for item in (profile or {}).get("activities") or []:
        value = item.get("value") if isinstance(item, dict) else item
        if isinstance(value, str):
            out.append(value)
    return out


def persona_for(company):
    """(persona or None, how) from buyer_category and segment, with activities, specialisms and the dossier's buyer_type
    breaking a tie. how: clean, tie_broken, other, ambiguous, conflict, none."""
    if {company["buyer_category"], company["segment"]} - {None} <= NOT_A_BUYER:
        return None, "not_a_buyer" if company["buyer_category"] or company["segment"] else "none", []
    cat, seg = CATEGORY.get(company["buyer_category"]), SEGMENT.get(company["segment"])
    candidates = (cat or set()) | (seg or set())
    if cat and seg:
        both = cat & seg
        if not both:
            return None, "conflict", sorted(candidates)
        candidates = both
    if len(candidates) == 1:
        return next(iter(candidates)), "clean", sorted(candidates)
    hints = Counter()
    for act in activities(company["buyer_profile"]):
        for p in ACTIVITY_HINT.get(act, ()):
            hints[p] += 1
    for spec in company["specialisms"] or []:
        for p in SPECIALISM_HINT.get(spec, ()):
            hints[p] += 1
    m = re.search(r'^buyer_type:\s*"?(\w+)', company["buyer_dossier"] or "", re.M)
    for p in DOSSIER_HINT.get(m.group(1) if m else "", ()):
        hints[p] += 2
    if candidates:
        top = [p for p in candidates if hints[p] and hints[p] == max(hints[q] for q in candidates)]
        return (top[0], "tie_broken", sorted(candidates)) if len(top) == 1 else (None, "ambiguous", sorted(candidates))
    if company["buyer_category"] in OTHER_VALUES or company["segment"] in OTHER_VALUES:
        return OTHER, "other", []
    return None, "none", []


# Quantity -----------------------------------------------------------------------------------------------------------

# A unit word right after the number. Strong words name the unit; weak ones (battery, unit, pieces) say "items" and
# take the line's format when it has one.
STRONG_UNITS = [("modules", r"modules?"), ("cells", r"cells?"), ("packs", r"packs?|battery-packs?"), ("MWh", r"mwh"),
                ("kWh", r"kwh"), ("systems", r"systems?|cabinets?|megapacks?|bess"), ("tonnes", r"tonnes?|tons?|t")]
WEAK_UNITS = r"batter(y|ies)|units?|pcs|pieces?|vehicles?|cars?"
OUR_FLOOR = re.compile(r"our floor|not the buyer|our minimum|we set", re.I)
NUMBER = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"


def _num(text):
    return float(text.replace(",", ""))


def _unit_after(after, formats=()):
    """The unit named in the first words after a number: (unit, names a capacity). A kWh figure followed by a pack or
    module word ("64 kWh packs") is the size of one item, not a quantity; an MWh figure is always a total."""
    words = re.findall(r"[a-z][a-z-]*|[^\sa-z]", after.lower())[:5]
    weak = None
    for i, word in enumerate(words):
        if not re.fullmatch(r"[a-z-]+", word):
            break  # "10 MW / 20 MWh": a slash or a number ends the phrase
        if re.fullmatch(r"containers?", word):
            return "container", False  # "20ft container x 2": a container is a size, not a count of systems
        for name, rx in STRONG_UNITS:
            if re.fullmatch(rx, word):
                if name == "kWh" and any(re.fullmatch(r"packs?|modules?|cells?", w) for w in words[i + 1:]):
                    return name, True
                return name, False
        if weak is None and re.fullmatch(WEAK_UNITS, word):
            weak = word
    if weak:
        fmt = {f.lower() for f in formats}
        if fmt == {"cells"}:
            return "cells", False
        if fmt == {"modules"}:
            return "modules", False
        return "packs", False
    return None, False


def parse_quantity(text, formats=()):
    """(min, max, unit, flag). flag: one, range, several (more than one ask), capacity (a size, not a count), container
    (not a unit), no_unit, missing. Only one and range carry numbers; the rest go to the hand-check list."""
    if not text or not text.strip():
        return None, None, None, "missing"
    t = text.lower()
    matches = [m for m in re.finditer(NUMBER, t) if not re.fullmatch(r"20\d\d", m.group())]
    if not matches:
        return None, None, None, "missing"
    first = matches[0]
    span = re.match(r"\s*(?:-|–|to)\s*(" + NUMBER + ")", t[first.end():])
    unit_from = first.end() + (span.end() if span else 0)
    unit, capacity = _unit_after(t[unit_from:], formats)
    if capacity:
        return None, None, unit, "capacity"
    if unit == "container":
        return None, None, None, "container"
    if unit is None:
        return None, None, None, "no_unit"
    if len({m.group() for m in matches}) > 2 or re.search(r"lines|then|earlier|monthly|a month|per month|batches|tranche|and \d|\+ ?\d", t):
        return None, None, unit, "several"
    value = _num(first.group())
    if value <= 0:
        return None, None, unit, "missing"
    if span:
        low, high = sorted((value, _num(span.group(1))))
        return low, high, unit, "range"
    before = t[:first.start()]
    if re.search(r"(<|below|under|less than|up to|max(imum)?)\s*$", before):
        return None, value, unit, "range"
    if re.search(r"(more than|at least|min(imum)?|>|over)\s*$", before) or re.match(r"\s*\+", t[first.end():]):
        return value, None, unit, "range"
    return value, value, unit, "one"


# Product ------------------------------------------------------------------------------------------------------------

KWH_TEXT = re.compile(r"(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)\s*-?\s*kwh\b", re.I)


def _kwh_number(text):
    """2,503 is two thousand five hundred and three; 6,35 is six point three five."""
    if re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?", text):
        return float(text.replace(",", ""))
    return float(text.replace(",", "."))


def _strings(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [v for v in value if isinstance(v, str)]
    return []


def line_models(row):
    """Models the line names (model_aliases), from spec models/model and the summary."""
    spec = row["spec"] or {}
    makes = _strings(spec.get("makes")) + _strings(spec.get("make"))
    texts = _strings(spec.get("models")) + _strings(spec.get("model")) + [row["summary"] or ""]
    found = {}
    for text in texts:
        for hit in ma.text_models(text, makes):
            found[(ma.make_fold(hit["make"]), hit["slug"])] = hit
    return list(found.values())


def line_kwh(row):
    spec = row["spec"] or {}
    for key in ("kwh", "pack_kwh"):
        if isinstance(spec.get(key), (int, float)):
            return float(spec[key])
    if isinstance(spec.get("kwh_min"), (int, float)) and spec.get("kwh_min") == spec.get("kwh_max"):
        return float(spec["kwh_min"])
    return text_kwh(row["summary"])


def text_kwh(text):
    """The one kWh figure a text states, or None when it states none or several ("55, 62 and 82 kWh" is several)."""
    if re.search(r"\d\s*(?:,\s+|/|\s+and\s+|\s+or\s+)\d+(?:\.\d+)?\s*kwh", text or "", re.I):
        return None
    found = {_kwh_number(x) for x in KWH_TEXT.findall(text or "")}
    return found.pop() if len(found) == 1 else None


def key_make(make):
    return ma.canonical_make_slug(make) or ma.make_fold(make)


def catalogue_id(make, slug, kwh=None):
    base = f"pack:{key_make(make)}-{slug}"
    return f"{base}-{ma.kwh_text(kwh)}kwh" if kwh is not None else base


def catalogue_rows():
    """One row per alias-list model, and one per nominal kWh variant of it."""
    variants = {(v["make"], v["model"]): v["kwh"] for v in ma._DATA["kwhVariants"]}
    rows = []
    for model in ma._DATA["models"]:
        km = key_make(model["make"])
        rows.append(dict(id=catalogue_id(model["make"], model["slug"]), make=model["make"], model_slug=model["slug"],
                         name=model["name"], aliases=model["aliases"], kwh=None))
        for kwh in variants.get((km, model["slug"]), ()):
            rows.append(dict(id=catalogue_id(model["make"], model["slug"], kwh), make=model["make"],
                             model_slug=model["slug"], name=f"{model['name']} {ma.kwh_text(kwh)} kWh",
                             aliases=model["aliases"], kwh=kwh))
    return rows


def has_product(row, models):
    spec = row["spec"] or {}
    return bool(models or _strings(spec.get("part_numbers")) or row.get("catalogue_id")
                or (_strings(spec.get("makes")) and line_kwh(row) is not None)
                or (_strings(spec.get("formats")) and (_strings(spec.get("chemistries")) or _strings(spec.get("cell_formats")))))


REPEAT_WORDS = re.compile(r"\b(monthly|every month|per month|a month|ongoing|regular(ly)?|recurring|repeat|each month|"
                          r"per week|weekly|per year|annually|standing|continuous|long[- ]term|always)\b", re.I)


# Work ---------------------------------------------------------------------------------------------------------------

def fetch(cur, sql, args=()):
    cur.execute(sql, args)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def fetch_rows(cur, sql, args=()):
    cur.execute(sql, args)
    return cur.fetchall()


def snapshot(cur, skip=()):
    """Counts and checksums of what the backfill must not change: wants (whole rows but their timestamps and the order of source_refs), activity and
    the legacy demand fields. skip: demand rows a reviewed split rewrites or makes, whose wants change by design."""
    skip = list(skip)
    cur.execute("""select (select count(*) from buyer_interest where demand_id is null or demand_id <> all(%(skip)s)),
                          (select md5(coalesce(string_agg((to_jsonb(b) - 'created_at' - 'updated_at' - 'source_refs')::text
                                  -- the sync may reorder source_refs; the set of refs is what counts
                                  || (select coalesce(string_agg(r, ',' order by r), '') from unnest(b.source_refs) r), ',' order by id), ''))
                             from buyer_interest b where demand_id is null or demand_id <> all(%(skip)s)),
                          (select count(*) from crm_bulk_listing_activity),
                          (select md5(string_agg(id || status || coalesce(closed_reason, '') || spec::text || context::text
                                  || summary, ',' order by id)) from crm_bulk_listings
                             where kind = 'demand' and id <> all(%(skip)s)),
                          (select count(*) from buyer_interest_sync_errors)""", {"skip": skip})
    return dict(zip(("wants", "wants_checksum", "activity", "legacy_demand_checksum", "sync_errors"), cur.fetchone()))


def load_catalogue(cur, report):
    rows = catalogue_rows()
    for r in rows:
        cur.execute("""insert into crm_product_catalogue (id, make, model_slug, name, aliases, kwh, source)
                       values (%(id)s, %(make)s, %(model_slug)s, %(name)s, %(aliases)s, %(kwh)s, 'model_aliases')
                       on conflict (id) do update set name = excluded.name, aliases = excluded.aliases,
                         kwh = excluded.kwh, updated_at = now()
                       where crm_product_catalogue.source = 'model_aliases'""", r)
    report["catalogue_rows"] = len(rows)
    return {r["id"] for r in rows}


def backfill_lines(cur, catalogue_ids, report):
    rows = fetch(cur, """select l.*, c.outreach_tier as tier from crm_bulk_listings l
                         left join crm_companies c on c.id = l.company_id
                         where l.kind = 'demand' order by l.created_at, l.id""")
    queue = []
    requests_made = requests_researched = 0
    qty_flags = Counter()
    for row in rows:
        spec, ctx = row["spec"] or {}, row["context"] or {}
        # request header. Basis: the channel's default (research is researched, the rest stated), and a legacy
        # spec.basis "estimated" is researched too.
        estimated = spec.get("basis") == "estimated"
        if not row["request_id"]:
            cur.execute("""insert into crm_demand_requests (ref, company_id, person_id, total_quantity, owner, channel, basis,
                             channel_detail, evidence_url, evidence_quote, asked_on, needed_by, made_from_listing_id,
                             created_at)
                           values (coalesce(%s, demand_ref_new()), %s, %s, %s, %s,
                             demand_channel_from_source(%s, %s),
                             demand_basis_for_line(demand_channel_from_source(%s, %s), %s::jsonb),
                             %s, %s, %s, %s, demand_date(%s::text), %s, %s)
                           on conflict (made_from_listing_id) where made_from_listing_id is not null do nothing
                           returning id""",
                        (row["ref"], row["company_id"], row["person_id"], row["quantity"],
                         ctx.get("owner") if ctx.get("owner") in ("Alex", "Ari", "Sean") else None,
                         row["source_kind"], row["source_label"], row["source_kind"], row["source_label"],
                         json.dumps(spec), row["source_label"], row["source_url"], row["source_quote"], row["observed_on"],
                         str(spec["needed_by"]) if spec.get("needed_by") else None, row["id"], row["created_at"]))
            made = cur.fetchone()
            if made:
                requests_made += 1
                cur.execute("update crm_bulk_listings set request_id = %s, line_no = 1 where id = %s", (made[0], row["id"]))
            else:
                cur.execute("""update crm_bulk_listings l set request_id = r.id, line_no = 1 from crm_demand_requests r
                               where r.made_from_listing_id = l.id and l.id = %s""", (row["id"],))
        elif estimated:
            # a header made before this rule (a trigger default from the channel) for a line the data calls an estimate
            cur.execute("""update crm_demand_requests set basis = demand_basis_for_line(channel, %s::jsonb)
                           where id = %s and basis = 'stated' and demand_basis_for_line(channel, %s::jsonb) <> 'stated'""",
                        (json.dumps(spec), row["request_id"], json.dumps(spec)))
            requests_researched += cur.rowcount
        cur.execute("""select r.basis, r.channel, r.channel_detail, r.evidence_url, r.evidence_quote,
                         demand_source_label(r.basis, r.channel, r.channel_detail, r.evidence_url)
                       from crm_bulk_listings l join crm_demand_requests r on r.id = l.request_id where l.id = %s""", (row["id"],))
        basis, channel, channel_detail, evidence_url, evidence_quote, source_label = cur.fetchone()
        # status
        cur.execute("select status, reason from demand_status_from_legacy(%s, %s)", (row["status"], row["closed_reason"]))
        status, reason = cur.fetchone()
        if basis != "stated" and status == "open":
            # only stated demand is work; a closed row keeps its real outcome
            status, reason = "archived", "research"
        keeper = ctx.get("duplicate_of") if reason == "duplicate" and ctx.get("duplicate_of") != row["id"] else None
        if keeper:
            cur.execute("select 1 from crm_bulk_listings where id = %s", (keeper,))
            keeper = keeper if cur.fetchone() else None
        # quantity
        formats_given = _strings(spec.get("formats"))
        qmin, qmax, qunit, qflag = parse_quantity(row["quantity"], formats_given)
        if spec.get("intent") == "request" and isinstance(spec.get("volume"), (int, float)) and spec.get("volume_unit"):
            # the intake already read the quantity: a request's volume is its quantity (a standing row's is per month)
            volume, vunit = float(spec["volume"]), spec["volume_unit"]
            if qflag == "range" and qmin is not None and qmax is not None:
                # the text gives a wider range than the one number the intake kept ("500-5,000 cells an order",
                # volume 500): keep the range when it agrees, else leave the number and flag it
                if vunit == qunit and qmin <= volume <= qmax:
                    qflag = "range"
                else:
                    qmin, qmax, qunit, qflag = volume, volume, vunit, "volume_text_mismatch"
            else:
                qmin = qmax = volume
                qunit, qflag = vunit, "one"
        qty_flags[qflag] += 1
        source = None
        if qmin is not None or qmax is not None:
            source = "us" if (OUR_FLOOR.search(row["quantity"] or "") or estimated) else "buyer"
        # product: a catalogue pack when the line is a pack line naming exactly one model
        models = line_models(row)
        formats = {f.lower() for f in _strings(spec.get("formats"))}
        pack_line = not formats or formats <= {"packs"}
        kwh = line_kwh(row)
        cat = None
        if len(models) == 1 and pack_line:
            hit = models[0]
            snapped = ma.snap_kwh(key_make(hit["make"]), hit["slug"], kwh) if kwh is not None else None
            if snapped is not None and catalogue_id(hit["make"], hit["slug"], snapped) not in catalogue_ids:
                # a pack size the buyer names that the alias list does not carry yet joins the catalogue
                new_id = catalogue_id(hit["make"], hit["slug"], snapped)
                cur.execute("""insert into crm_product_catalogue (id, make, model_slug, name, aliases, kwh, source, notes)
                               select %s, make, model_slug, name || ' ' || %s || ' kWh', aliases, %s, 'demand_line', %s
                               from crm_product_catalogue where id = %s
                               on conflict (id) do nothing""",
                            (new_id, ma.kwh_text(snapped), snapped, f"named by demand line {row['ref']}",
                             catalogue_id(hit["make"], hit["slug"])))
                if cur.rowcount:
                    catalogue_ids.add(new_id)
                    report["catalogue_rows_from_lines"] = report.get("catalogue_rows_from_lines", 0) + 1
            for candidate in ([catalogue_id(hit["make"], hit["slug"], snapped)] if snapped is not None else []) + [catalogue_id(hit["make"], hit["slug"])]:
                if candidate in catalogue_ids:
                    cat = candidate
                    break
        # kWh of one unit, only for lines counted in packs, modules or systems (a kWh figure on a cell or kWh line
        # is a total, not a unit)
        unit_kwh = kwh if qunit in ("packs", "modules", "systems") and (qmin or qmax) else None
        # a re-run fills only what is still empty: a status set by a person or an earlier decisions run stays
        cur.execute("""update crm_bulk_listings set
                         demand_status_reason = case when demand_status is null then %s else demand_status_reason end,
                         demand_status = coalesce(demand_status, %s),
                         duplicate_of = coalesce(duplicate_of, %s),
                         last_confirmed_on = coalesce(last_confirmed_on, demand_last_confirmed(observed_on, spec, context)),
                         qty_min = coalesce(qty_min, %s), qty_max = coalesce(qty_max, %s),
                         qty_unit = coalesce(qty_unit, %s), qty_source = coalesce(qty_source, %s),
                         catalogue_id = coalesce(catalogue_id, %s), unit_kwh = coalesce(unit_kwh, %s)
                       where id = %s""",
                    (reason, status, keeper if reason == "duplicate" else None, qmin, qmax, qunit if qmin or qmax else None,
                     source, cat, unit_kwh, row["id"]))
        row.update(catalogue_id=cat)
        # hand-check queue
        research = row["source_kind"] == "research" or row["closed_reason"] == "research_profile"
        base = dict(ref=row["ref"], id=row["id"], buyer=row["party"], tier=row["tier"], status=status,
                    reason=reason or "", summary=(row["summary"] or "")[:160], quantity=row["quantity"] or "",
                    channel=channel or "", channel_detail=channel_detail or "")
        if status == "open":
            n_products = max(len(models), len(_strings(spec.get("models"))),
                             len(ctx["lines"]) if isinstance(ctx.get("lines"), list) else 1)
            if n_products > 1 or re.search(r"across \d+ lines|wish list|reference list|sourcing matrix", (row["summary"] or "") + " " + (row["quantity"] or ""), re.I):
                queue.append(dict(base, check="split", detail="; ".join(f"{m['make']} {m['model']}" for m in models),
                                  _models=models))
            if not has_product(row, models):
                queue.append(dict(base, check="no_product", detail=""))
            if qflag != "one" and qflag != "range":
                queue.append(dict(base, check="quantity", detail=qflag))
            if not (row["company_id"] or row["person_id"] or row["email"]):
                queue.append(dict(base, check="no_buyer", detail=""))
            if not (ctx.get("owner") in ("Alex", "Ari", "Sean")):
                queue.append(dict(base, check="no_owner", detail=""))
        # a line archived as research (legacy open, request not stated) is listed too: its request may have no source
        if (status == "open" or (reason == "research" and row["status"] != "closed")) and not (evidence_url or evidence_quote):
            # nothing to show where it came from: channel and detail are in the row so a person can find the email
            queue.append(dict(base, check="no_evidence", detail=source_label))
        text = " ".join(filter(None, [row["summary"], row["quantity"], row["source_quote"], spec.get("conditions") if isinstance(spec.get("conditions"), str) else None]))
        if not research and status in ("open", "archived") and reason in (None, "moved_to_profile", "other") and (
                spec.get("intent") == "standing" or REPEAT_WORDS.search(text)):
            words = REPEAT_WORDS.search(text)
            queue.append(dict(base, check="repeat_candidate", detail=words.group(0) if words else "standing, no repeat wording"))
        if reason == "moved_to_profile" and not has_product(row, models):
            queue.append(dict(base, check="dossier_limit", detail="names no product: add to the dossier as a limit"))
        if reason == "other":
            queue.append(dict(base, check="closed_other", detail="closed as other: confirm archived"))
    report["demand_rows"] = len(rows)
    report["requests_made"] = requests_made
    report["requests_marked_researched"] = requests_researched
    report["quantity_parse"] = dict(qty_flags)
    return queue


def late_checks(cur, queue):
    """Hand-check items that read the finished state, not one row at a time: open lines that already have a paid deal
    (a person closes them; no automatic sweep), and archived duplicates with no keeper to move their offers to."""
    queue += [dict(q, check="paid_but_open") for q in fetch(cur, """
        select v.ref, v.id, v.buyer, c.outreach_tier as tier, v.demand_status as status,
          coalesce(v.demand_status_reason, '') as reason, left(coalesce(v.summary, ''), 160) as summary,
          coalesce(v.quantity_text, '') as quantity, coalesce(v.channel, '') as channel,
          coalesce(v.channel_detail, '') as channel_detail,
          'paid ' || coalesce(v.filled_qty::text, '?') || ' of ' || coalesce(coalesce(v.qty_max, v.qty_min)::text, '?') || ' '
            || coalesce(v.qty_unit, '') || ' on ' || v.deals_paid || ' deal(s)' as detail
        from demand_v v left join crm_companies c on c.id = v.company_id
        where v.demand_status = 'open' and not v.standing and v.deals_paid > 0 order by v.ref""")]
    queue += [dict(q, check="duplicate_no_keeper") for q in fetch(cur, """
        select v.ref, v.id, v.buyer, c.outreach_tier as tier, v.demand_status as status,
          coalesce(v.demand_status_reason, '') as reason, left(coalesce(v.summary, ''), 160) as summary,
          coalesce(v.quantity_text, '') as quantity, coalesce(v.channel, '') as channel,
          coalesce(v.channel_detail, '') as channel_detail, 'archived duplicate: name the line it duplicates' as detail
        from demand_v v left join crm_companies c on c.id = v.company_id
        where v.demand_status_reason = 'duplicate' and v.duplicate_of is null order by v.ref""")]


def backfill_companies(cur, report):
    companies = fetch(cur, """select id, name, outreach_tier, buyer_category, segment, specialisms, buyer_profile,
                                buyer_dossier, persona, persona_source, what_they_do, account_state, source
                              from crm_companies order by id""")
    personas, how, rows = Counter(), Counter(), []
    for c in companies:
        persona, method, candidates = persona_for(c)
        how[method] += 1
        acts = sorted({a for a in activities(c["buyer_profile"]) if a in WHAT_THEY_DO})
        if c["persona_source"] in (None, "migrated") and persona:
            cur.execute("update crm_companies set persona = %s, persona_source = 'migrated' where id = %s", (persona, c["id"]))
            personas[persona] += 1
        if acts and not c["what_they_do"]:
            cur.execute("update crm_companies set what_they_do = %s where id = %s", (acts, c["id"]))
        if c["buyer_category"] or c["segment"] or c["outreach_tier"] in ("D1", "D2"):
            rows.append(dict(id=c["id"], name=c["name"], tier=c["outreach_tier"] or "", buyer_category=c["buyer_category"] or "",
                             segment=c["segment"] or "", persona=persona or "", how=method,
                             candidates=" / ".join(candidates), what_they_do=" ".join(acts)))
    # Prospect: no conversation of any kind, and nothing that makes them ours.
    cur.execute("""update crm_companies c set account_state = 'prospect'
                   where c.account_state = 'active'
                     -- contact-sync columns live outside the migrations; read through jsonb
                     and to_jsonb(c)->>'last_heard_from_on' is null and to_jsonb(c)->>'first_contact_on' is null
                     and to_jsonb(c)->>'last_platform_active_on' is null
                     and coalesce((to_jsonb(c)->>'total_deals')::int, 0) = 0
                     and coalesce(c.key_account, false) = false and coalesce(c.customer, false) = false
                     and coalesce(c.outreach_tier, '') not in ('D1', 'D2') and c.buyer_owner is null
                     and not exists (select 1 from crm_people p where p.company_id = c.id and p.last_interaction_at is not null)
                     and not exists (select 1 from crm_bulk_listings l where l.company_id = c.id
                                     and l.source_kind <> 'research' and coalesce(l.closed_reason, '') <> 'research_profile')
                     and not exists (select 1 from crm_bulk_offers o where o.company_id = c.id)
                     and not exists (select 1 from buyer_interest b where b.company_id = c.id)
                     and coalesce(c.relationship_stage, '') not in ('Engaged', 'Active', 'Nurture')
                     and coalesce(c.buyer_stage, '') not in ('Responded', 'Qualified', 'Customer', 'Bidding', 'In conversation')""")
    report["prospects"] = cur.rowcount
    cur.execute("""select count(*) from crm_companies where account_state = 'prospect' and outreach_tier is null
                     and source in ('Web research', 'Buyer discovery')""")
    report["untiered_research_prospects"] = cur.fetchone()[0]
    report["persona_method"] = dict(how)
    report["personas_set"] = dict(personas)
    return rows


def d1_check(cur):
    return fetch(cur, """select c.id, c.name, c.buyer_owner as owner, c.customer,
          (select count(*) from crm_bulk_offers o where o.company_id = c.id and o.role = 'counterparty'
             and o.stage in ('paid', 'complete', 'invoiced')) as offers_paid_or_invoiced,
          (select count(*) from crm_bulk_listings l where l.company_id = c.id and l.closed_reason = 'bought_from_us') as bought_rows,
          (select count(*) from buyer_interest b where b.company_id = c.id and b.kind = 'bought') as bought_wants
        from crm_companies c where c.outreach_tier = 'D1' order by c.name""")


def split_ids(cur, decisions):
    """The demand rows a decisions file's splits rewrite (line 1) or make (lines 2 and on)."""
    ids = []
    for item in decisions.get("splits", []):
        cur.execute("select id from crm_bulk_listings where kind = 'demand' and (ref = %s or id = %s)", (item["line"], item["line"]))
        found = cur.fetchone()
        if found:
            ids += [found[0]] + [f"{found[0]}_l{n}" for n in range(2, len(item["lines"]) + 1)]
    return ids


def decisions_template(queue, persona_rows):
    """A starting point for the reviewed decisions file. Every item carries _todo and is refused until a person fills
    it in and deletes _todo: Repeat needs the buyer's words, a split needs each line's quantity."""
    repeat = [dict(line=q["ref"], quote="", confirmed_by="", confirmed_on="", _todo=q["detail"], _summary=q["summary"])
              for q in queue if q["check"] == "repeat_candidate"]
    splits = [dict(line=q["ref"], batch_rule=None, total_quantity=q["quantity"] or None, _todo="check lines and quantities",
                   _summary=q["summary"],
                   lines=[dict(summary=f"{m['make']} {m['model']}", makes=[m["make"]], models=[m["model"]], qty_min=None,
                               qty_max=None, qty_unit="packs", qty_source="buyer") for m in q.get("_models") or []])
              for q in queue if q["check"] == "split"]
    personas = [dict(company=p["id"], persona="", _todo=f"{p['how']}: {p['candidates']}", _name=p["name"], _tier=p["tier"])
                for p in persona_rows if p["how"] in ("ambiguous", "conflict", "none") and p["tier"] in ("D1", "D2", "D3")]
    return dict(repeat=repeat, splits=splits, personas=personas, archive_companies=[])


def apply_decisions(cur, decisions, report):
    """Applies what a person settled. Lines are named by W- code or id."""
    for group in ("repeat", "splits", "personas"):
        for item in decisions.get(group, []):
            if "_todo" in item:
                raise SystemExit(f"decisions: {group} item {item.get('line') or item.get('company')} still has _todo")
    def line_id(name):
        cur.execute("select id from crm_bulk_listings where kind = 'demand' and (ref = %s or id = %s)", (name, name))
        found = cur.fetchone()
        if not found:
            raise SystemExit(f"decisions: no demand line {name}")
        return found[0]

    done = Counter()
    for item in decisions.get("repeat", []):
        lid = line_id(item["line"])
        cur.execute("""select l.status, l.closed_reason, r.basis from crm_bulk_listings l
                       left join crm_demand_requests r on r.id = l.request_id where l.id = %s""", (lid,))
        status, closed_reason, basis = cur.fetchone()
        if status == "closed":
            raise SystemExit(f"decisions: repeat line {item['line']} is closed ({closed_reason}); "
                             "reopen it first, or leave it out: Repeat only goes on an open line")
        if basis is not None and basis != "stated":
            raise SystemExit(f"decisions: repeat line {item['line']} belongs to a {basis} request; only stated demand can "
                             "be Repeat. Leave it out, or change the request to stated first")
        cur.execute("""update crm_bulk_listings set repeat = true, repeat_quote = %s, repeat_confirmed_by = %s,
                         repeat_confirmed_on = %s, demand_status = 'open', demand_status_reason = null
                       where id = %s""",
                    (item["quote"], item["confirmed_by"], item["confirmed_on"], lid))
        done["repeat"] += 1
    columns = [r[0] for r in fetch_rows(cur, """select column_name from information_schema.columns
                                                where table_schema = 'public' and table_name = 'crm_bulk_listings'
                                                order by ordinal_position""")]
    for item in decisions.get("splits", []):
        parent = line_id(item["line"])
        [row] = fetch(cur, "select * from crm_bulk_listings where id = %s", (parent,))
        product_keys = ("makes", "make", "models", "model", "part_numbers", "kwh", "kwh_min", "kwh_max", "pack_kwh",
                        "formats", "chemistries", "cell_formats")
        for n, line in enumerate(item["lines"], start=1):
            spec = {k: v for k, v in (row["spec"] or {}).items() if k not in product_keys}
            spec.update({k: v for k, v in line.items() if k in product_keys})
            fields = dict(summary=line["summary"], spec=json.dumps(spec), qty_min=line.get("qty_min"),
                          qty_max=line.get("qty_max"), qty_unit=line.get("qty_unit"), qty_source=line.get("qty_source"),
                          catalogue_id=line.get("catalogue_id"), line_no=n)
            if n == 1:
                cur.execute("select 1 from crm_bulk_listings where id = %s", (f"{parent}_l2",))
                if cur.fetchone():
                    continue  # a re-run: the split already happened, so line 1 keeps what a person has done since
                cur.execute("""update crm_bulk_listings set summary = %(summary)s, spec = %(spec)s::jsonb, qty_min = %(qty_min)s,
                                 qty_max = %(qty_max)s, qty_unit = %(qty_unit)s, qty_source = %(qty_source)s,
                                 catalogue_id = %(catalogue_id)s, line_no = 1 where id = %(id)s""", dict(fields, id=parent))
                continue
            child = f"{parent}_l{n}"
            cur.execute("select 1 from crm_bulk_listings where id = %s", (child,))
            if cur.fetchone():
                done["split_lines_existing"] += 1  # a re-run of the same decisions: the child is already there
                continue
            # a child is the parent with only its own line fields changed, so Repeat, unit kWh, substitutes, family
            # and every column added later carry over. ref is left null for the code trigger; source_id stays with
            # the parent (it is unique per source).
            overrides = {"id": "%(new_id)s", "ref": "null", "line_no": "%(line_no)s", "summary": "%(summary)s",
                         "spec": "%(spec)s::jsonb", "quantity": "null", "qty_min": "%(qty_min)s", "qty_max": "%(qty_max)s",
                         "qty_unit": "%(qty_unit)s", "qty_source": "%(qty_source)s", "catalogue_id": "%(catalogue_id)s",
                         "source_id": "null", "context": "context || jsonb_build_object('split_from', id)"}
            cur.execute(f"""insert into crm_bulk_listings ({', '.join(columns)})
                            select {', '.join(overrides.get(c, c) for c in columns)}
                            from crm_bulk_listings where id = %(id)s""", dict(fields, id=parent, new_id=child))
            done["split_lines_made"] += 1
        if item.get("batch_rule") or item.get("total_quantity") or item.get("price_rule"):
            cur.execute("""update crm_demand_requests set batch_rule = coalesce(%s, batch_rule),
                             total_quantity = coalesce(%s, total_quantity), price_rule = coalesce(%s, price_rule)
                           where id = (select request_id from crm_bulk_listings where id = %s)""",
                        (item.get("batch_rule"), item.get("total_quantity"), item.get("price_rule"), parent))
        done["splits"] += 1
    for item in decisions.get("personas", []):
        cur.execute("update crm_companies set persona = %s, persona_source = 'person' where id = %s",
                    (item["persona"], item["company"]))
        done["personas"] += cur.rowcount
    for company in decisions.get("archive_companies", []):
        cur.execute("update crm_companies set account_state = 'archived' where id = %s", (company,))
        done["archived_companies"] += cur.rowcount
    report["decisions"] = dict(done)


def checks(cur, report):
    """The plan's 'checks before each switch' that can run on data."""
    result = {}
    cur.execute("""select count(*), count(*) filter (where demand_status in ('open', 'filled', 'not_filled')),
                          count(*) filter (where demand_status = 'archived' and demand_status_reason <> 'duplicate'),
                          count(*) filter (where demand_status_reason = 'duplicate'),
                          count(*) filter (where demand_status is null),
                          count(*) filter (where request_id is null)
                   from crm_bulk_listings where kind = 'demand'""")
    total, lines, archived, dupes, unset, no_request = cur.fetchone()
    result["every_row_in_one_place"] = dict(total=total, lines=lines, archived=archived, duplicate=dupes, unset=unset,
                                            no_request=no_request, ok=unset == 0 and no_request == 0
                                            and lines + archived + dupes == total)
    cur.execute("""select count(*) from crm_bulk_listings l where kind = 'demand' and demand_status = 'open'
                     and (l.company_id is null and l.person_id is null and l.email is null)""")
    result["open_lines_without_buyer"] = cur.fetchone()[0]
    cur.execute("""select count(*) from demand_v where demand_status = 'open' and owner is null""")
    result["open_lines_without_owner"] = cur.fetchone()[0]
    cur.execute("select size, count(*) from demand_v where demand_status = 'open' group by 1 order by 1")
    result["open_by_size"] = dict(cur.fetchall())
    cur.execute("select demand_status, coalesce(demand_status_reason, ''), count(*) from demand_v group by 1, 2 order by 1, 2")
    result["by_status"] = {f"{s} {r}".strip(): n for s, r, n in cur.fetchall()}
    cur.execute("select count(*) from demand_v where demand_status = 'open' and catalogue_id is not null")
    result["open_lines_with_catalogue_product"] = cur.fetchone()[0]
    cur.execute("select count(*) from demand_v where repeat")
    result["repeat_lines"] = cur.fetchone()[0]
    # where the lines come from: stated (the buyer told us), researched (we found it), inferred; by line status
    cur.execute("""select coalesce(basis, 'no request'), coalesce(demand_status, 'none'), count(*) from demand_v
                   group by 1, 2 order by 1, 2""")
    by_basis = {}
    for basis, status, n in cur.fetchall():
        by_basis.setdefault(basis, {})[status] = n
    result["lines_by_basis"] = {b: dict(counts, total=sum(counts.values())) for b, counts in by_basis.items()}
    cur.execute("select account_state, count(*) from crm_companies group by 1 order by 1")
    result["companies_by_state"] = dict(cur.fetchall())
    report["checks"] = result


def write_csv(path, rows):
    if not rows:
        path.write_text("")
        return
    with path.open("w", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def views(cur, out):
    write_csv(out / "open_by_request.csv", fetch(cur, """select request_ref, line_no, ref, buyer, owner, basis, source, size, repeat,
        summary, quantity_text, qty_min, qty_max, qty_unit, price_ceiling, price_currency, price_unit, catalogue_id,
        asked_on, last_confirmed_on, last_offered_on, progress
        from demand_v where demand_status = 'open' order by buyer, request_ref, line_no"""))
    write_csv(out / "repeat.csv", fetch(cur, """select ref, buyer, summary, volume_per_month, volume_unit, price_ceiling,
        last_confirmed_on, last_offered_on, repeat_quote, repeat_confirmed_on, filled_qty
        from demand_v where repeat order by buyer"""))
    write_csv(out / "history.csv", fetch(cur, """select ref, buyer, demand_status, demand_status_reason, summary,
        quantity_text, catalogue_id, asked_on, last_confirmed_on from demand_v
        where demand_status in ('filled', 'not_filled') order by asked_on desc nulls last"""))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dsn", required=True)
    ap.add_argument("--out", required=True, help="folder for the preview reports")
    ap.add_argument("--decisions", help="reviewed decisions JSON (repeat, splits, personas, archive_companies)")
    ap.add_argument("--apply", action="store_true", help="commit; default is a preview that rolls back")
    args = ap.parse_args()
    import psycopg2
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    conn = psycopg2.connect(args.dsn)
    try:
        run(conn, args, out)
    finally:
        conn.close()  # rolls back whatever a failed run left open, so it never holds locks


def run(conn, args, out):
    from psycopg2 import errors
    # One snapshot for the whole run: the before and after checks compare the same rows, so a concurrent importer
    # cannot make them differ. Needs to be set before the first statement.
    conn.set_session(isolation_level="REPEATABLE READ")
    cur = conn.cursor()
    cur.execute("select to_regclass('public.crm_demand_requests')")
    if not cur.fetchone()[0]:
        raise SystemExit("migration 143 is not applied")
    cur.execute("set local lock_timeout = '3s'")
    report = {"mode": "apply" if args.apply else "preview"}
    decisions = json.loads(Path(args.decisions).read_text()) if args.decisions else {}
    try:
        skip = split_ids(cur, decisions)
        before = snapshot(cur, skip)
        catalogue_ids = load_catalogue(cur, report)
        queue = backfill_lines(cur, catalogue_ids, report)
        persona_rows = backfill_companies(cur, report)
        if decisions:
            apply_decisions(cur, decisions, report)
        late_checks(cur, queue)
    except (errors.SerializationFailure, errors.UniqueViolation):
        # a writer changed a row this run also changed after the snapshot began, or made a row this run was about to
        # make (a request or a split line)
        conn.rollback()
        raise SystemExit("rolled back: a concurrent writer changed a row this run updates; run it again")
    after = snapshot(cur, skip)
    report["unchanged"] = {k: before[k] == after[k] for k in before}
    report["before"], report["after"] = before, after
    checks(cur, report)
    report["hand_check"] = dict(Counter(q["check"] for q in queue))
    (out / "decisions_template.json").write_text(json.dumps(decisions_template(queue, persona_rows), indent=2, default=str))
    write_csv(out / "hand_check.csv", [{k: v for k, v in q.items() if not k.startswith("_")} for q in queue])
    write_csv(out / "personas.csv", persona_rows)
    write_csv(out / "d1_check.csv", d1_check(cur))
    views(cur, out)
    # What must not move: buyer wants (the update triggers re-run their sync on every touched row), and the legacy
    # demand fields, unless a reviewed split rewrote line 1.
    problems = []
    if not report["unchanged"]["wants_checksum"]:
        problems.append("buyer wants changed")
    if not report["unchanged"]["legacy_demand_checksum"]:
        problems.append("legacy demand fields changed")
    if not report["checks"]["every_row_in_one_place"]["ok"]:
        problems.append("a demand row is not in exactly one place")
    report["problems"] = problems
    (out / "report.json").write_text(json.dumps(report, indent=2, default=str))
    if args.apply and not problems:
        conn.commit()
    else:
        conn.rollback()
    print(json.dumps(report, indent=2, default=str))
    if problems:
        sys.exit("rolled back: " + "; ".join(problems))


if __name__ == "__main__":
    main()
