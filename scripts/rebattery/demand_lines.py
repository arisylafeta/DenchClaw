"""Quantity and product reading shared by the demand v2 backfill and by intake (demand_intake.py).

One parser for "how many, of what", so a line written at intake and a line backfilled from history read the same way.
Pure functions: no database access.
"""
import re

import model_aliases as ma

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
    """Models the line names (model_aliases), from spec models/model and the summary. Each text is read on its own and
    a number or a short word that only looks like a model is not one (named_models)."""
    spec = row["spec"] or {}
    makes = _strings(spec.get("makes")) + _strings(spec.get("make"))
    texts = _strings(spec.get("models")) + _strings(spec.get("model")) + [row["summary"] or ""]
    found = {}
    for text in texts:
        for hit in ma.named_models(text, makes):
            found[(ma.make_fold(hit["make"]), hit["slug"])] = hit
    return list(found.values())


def pack_groups(models):
    """The models grouped by the physical pack they carry (model_aliases platforms), in order of first mention. ID.3,
    ID.4 and Enyaq are one group: the same pack under three names."""
    groups = {}
    for hit in models:
        groups.setdefault(ma.pack_family(hit["make"], hit["slug"]), []).append(hit)
    return list(groups.values())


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
                         name=model["name"], aliases=model["aliases"], kwh=None, platform=ma.PLATFORM_OF.get((km, model["slug"]))))
        for kwh in variants.get((km, model["slug"]), ()):
            rows.append(dict(id=catalogue_id(model["make"], model["slug"], kwh), make=model["make"],
                             model_slug=model["slug"], name=f"{model['name']} {ma.kwh_text(kwh)} kWh",
                             aliases=model["aliases"], kwh=kwh, platform=ma.PLATFORM_OF.get((km, model["slug"]))))
    return rows


def has_product(row, models):
    spec = row["spec"] or {}
    return bool(models or _strings(spec.get("part_numbers")) or row.get("catalogue_id")
                or (_strings(spec.get("makes")) and line_kwh(row) is not None)
                or (_strings(spec.get("formats")) and (_strings(spec.get("chemistries")) or _strings(spec.get("cell_formats")))))


REPEAT_WORDS = re.compile(r"\b(monthly|every month|per month|a month|ongoing|regular(ly)?|recurring|repeat|each month|"
                          r"per week|weekly|per year|annually|standing|continuous|long[- ]term|always)\b", re.I)


def line_quantity(row):
    """(min, max, unit, flag, source) of a demand line. A request's structured volume is its quantity (a standing
    row's is per month); otherwise the quantity text is read. Source is 'buyer' unless the number is ours (our floor,
    or a row marked estimated): a quantity nobody stated stays empty."""
    spec = row["spec"] or {}
    qmin, qmax, qunit, flag = parse_quantity(row["quantity"], _strings(spec.get("formats")))
    if spec.get("intent") == "request" and isinstance(spec.get("volume"), (int, float)) and spec.get("volume_unit"):
        volume, vunit = float(spec["volume"]), spec["volume_unit"]
        if flag == "range" and qmin is not None and qmax is not None:
            # the text gives a wider range than the one number the intake kept ("500-5,000 cells an order",
            # volume 500): keep the range when it agrees, else leave the number and flag it
            if not (vunit == qunit and qmin <= volume <= qmax):
                qmin, qmax, qunit, flag = volume, volume, vunit, "volume_text_mismatch"
        else:
            qmin = qmax = volume
            qunit, flag = vunit, "one"
    source = None
    if qmin is not None or qmax is not None:
        source = "us" if (OUR_FLOOR.search(row["quantity"] or "") or spec.get("basis") == "estimated") else "buyer"
    return qmin, qmax, qunit, flag, source


def catalogue_pick(models, spec, kwh, catalogue_ids):
    """(catalogue id, wanted variant): the catalogue pack a pack line names when it names exactly one model, else
    (None, None). The variant is (hit, snapped kWh) when the buyer's pack size is not in the catalogue yet: the
    backfill adds it, intake falls back to the model's base row."""
    formats = {f.lower() for f in _strings((spec or {}).get("formats"))}
    if len(models) != 1 or not (not formats or formats <= {"packs"}):
        return None, None
    hit = models[0]
    snapped = ma.snap_kwh(key_make(hit["make"]), hit["slug"], kwh) if kwh is not None else None
    variant = None
    if snapped is not None and catalogue_id(hit["make"], hit["slug"], snapped) not in catalogue_ids:
        variant = (hit, snapped)
    for candidate in ([catalogue_id(hit["make"], hit["slug"], snapped)] if snapped is not None else []) + [catalogue_id(hit["make"], hit["slug"])]:
        if candidate in catalogue_ids:
            return candidate, variant
    return None, variant
