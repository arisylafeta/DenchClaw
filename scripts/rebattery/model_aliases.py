#!/usr/bin/env python3
"""Canonical model slugs and free-text model/make/cell-format readers for the Wants conformance checker.

The alias list is model_aliases.json next to this file. Read-only helpers, no database.
"""
import json
import re
import unicodedata
from pathlib import Path

ALIASES_PATH = Path(__file__).resolve().parent / "model_aliases.json"
_DATA = json.loads(ALIASES_PATH.read_text(encoding="utf-8"))
MAKE_ALIASES = _DATA["makeAliases"]
VARIANT_WORDS = tuple(_DATA["variantWords"])
BRAND_WORDS = tuple(_DATA["brandWords"])
KEY_MAKES = _DATA["keyMakes"]
GROUP_MAKES = tuple(_DATA["groupMakes"])
KWH_SNAP = _DATA["kwhSnap"]
KWH_VARIANTS = {(v["make"], v["model"]): tuple(v["kwh"]) for v in _DATA["kwhVariants"]}
# (key make, model slug) -> platform name, for models that share one physical pack under different names
PLATFORM_OF = {tuple(m.split("/")): p["name"] for p in _DATA["platforms"] for m in p["models"]}
# platform name -> (net kWh, gross kWh) pairs that name one pack
SAME_KWH = {p["name"]: tuple(tuple(pair) for pair in p.get("sameKwh", ())) for p in _DATA["platforms"]}
_FROM = "àáâãäåāăąçćčďèéêëēėęěìíîïīįñńňòóôõöøōőťùúûüūůűýÿžźżšśł"
_TO = "aaaaaaaaacccdeeeeeeeeiiiiiinnnooooooootuuuuuuuyyzzzssl"
_TABLE = str.maketrans(_FROM, _TO)


def unaccent(value):
    return (value or "").lower().translate(_TABLE)


def fold(value):
    return re.sub(r"[^a-z0-9]+", "", unaccent(value))


def make_fold(make):
    folded = fold(make)
    return MAKE_ALIASES.get(folded, folded)


def _alias_rows():
    """(own make, alias, slug, global) for every alias; global = may match a line that states no make."""
    owners = {}
    for model in _DATA["models"]:
        for alias in model["aliases"]:
            owners.setdefault(alias, set()).add(model["slug"])
    rows = []
    for model in _DATA["models"]:
        for alias in model["aliases"]:
            is_global = len(owners[alias]) == 1 and len(alias.replace(" ", "")) > 2 and not alias.replace(" ", "").isdigit()
            rows.append((make_fold(model["make"]), alias, model["slug"], is_global))
    return rows


ALIAS_ROWS = _alias_rows()


def snap_kwh(key_make, model_slug_, kwh):
    """The kWh a model key carries: the nearest nominal variant of the model within KWH_SNAP kWh (the lower one on a tie),\n    else the figure rounded to one decimal. Mirrors buyer_interest_snap_kwh() in SQL and snapKwh() in product-key-for.ts."""
    if kwh is None:
        return None
    near = sorted((abs(v - kwh), v) for v in KWH_VARIANTS.get((key_make, model_slug_), ()) if abs(v - kwh) <= KWH_SNAP)
    return near[0][1] if near else round(kwh * 10 + 1e-9) / 10


def kwh_text(kwh):
    return None if kwh is None else re.sub(r"\.0$", "", f"{kwh:.1f}")


def canonical_make_slug(spelling):
    """The key make segment a spelling maps to through keyMakes (fpt-industrial -> fpt), else None."""
    return KEY_MAKES.get(fold(spelling))


def lists_models(raw):
    """A model text that lists vehicles (comma, semicolon, colon) names no single model."""
    return bool(re.search(r"[,;:]", raw or ""))


def normal_tokens(raw, make=None):
    # Years are dropped unless the model is itself year-like (Peugeot 2008): then nothing else would be left.
    return _normal_pass(raw, make, True) or _normal_pass(raw, make, False)


def _normal_pass(raw, make, drop_years):
    text = unaccent(raw)
    text = re.sub(r"\b\d+(?:\.\d+)?\s*(?:kwh|kw|ps|hp|bhp|ah)\b", " ", text)
    text = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", text)
    if drop_years:
        text = re.sub(r"\b(?:19|20)\d{2}\b", " ", text)
    text = re.sub(r"\b(?:battery|batteries|packs?|modules?|hv|high voltage)\b", " ", text)
    text = " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())
    tokens = text.split()
    own = " ".join(re.sub(r"[^a-z0-9]+", " ", unaccent(make)).split()) if make else ""
    brands = sorted({own, *BRAND_WORDS} - {""}, key=len, reverse=True)
    for brand in brands:
        if brand == "smart" and own and own not in ("smart", "mercedes", "mercedes benz"):
            continue  # "Smart Car 300" of PSA is a platform name, not the smart brand
        spaced = " ".join(re.sub(r"[^a-z0-9]+", " ", brand).split())
        if text.startswith(spaced + " "):
            text = text[len(spaced) + 1:]
            break
    tokens = text.split()
    while len(tokens) > 1 and tokens[-1] in VARIANT_WORDS:
        tokens.pop()
    return " ".join(tokens)


def model_slug(make, raw):
    """The canonical slug for a model text under a make, or the folded normal text when no alias names it. None when
    the text names no single model."""
    if not (raw or "").strip() or lists_models(raw):
        return None
    norm = normal_tokens(raw, make)
    if not norm:
        return None
    mk = make_fold(make) if make else None
    exact_only = "/" in raw
    best = None
    for own, alias, slug, is_global in ALIAS_ROWS:
        if not (norm == alias or (not exact_only and norm.startswith(alias + " "))):
            continue
        if not (own == mk or is_global):
            continue
        rank = (own == mk, len(alias))
        if best is None or rank > best[0]:
            best = (rank, slug)
    if best:
        return best[1]
    if exact_only or len(norm.split()) >= 4:
        return None  # a slash list or a sentence, never a single unknown model
    return fold(norm) or None


def _spaced(value):
    return " ".join(re.sub(r"[^a-z0-9]+", " ", unaccent(value)).split())


def _text_rows():
    """(own make fold, display make, spaced alias, slug, display model name, names a model alone) for every alias."""
    owners = {}
    for model in _DATA["models"]:
        for alias in model["aliases"]:
            owners.setdefault(alias, set()).add(model["slug"])
    rows = []
    for model in _DATA["models"]:
        for alias in model["aliases"]:
            alone = len(owners[alias]) == 1 and len(alias.replace(" ", "")) > 2 and bool(re.search(r"\d", alias))
            rows.append((make_fold(model["make"]), model["make"], _spaced(alias), model["slug"], model["name"], alone))
    return rows


TEXT_ROWS = _text_rows()


def _hints(text, makes=()):
    """The makes a text names: words of the text, and the `makes` list (a make group names its makes)."""
    words = " " + _spaced(text) + " "
    hints = {make_fold(w) for w in words.split()}
    for value in makes or ():
        hints |= {make_fold(piece) for piece in re.split(r"\s*(?:,|/|&|\band\b)\s*", str(value)) if piece.strip()}
        if re.sub(r"[^a-z]", "", unaccent(str(value))) in ("vwgroup", "volkswagengroup"):
            hints |= {"volkswagen", "audi", "skoda", "seat", "cupra", "porsche"}  # a make group names its makes
    return words, hints


def text_models(text, makes=()):
    """Models a free text names: [{make, model, slug}], longest alias first, one per model. An alias counts when its make is
    named (in `makes` or as a word of the text) or when it carries a digit and one model owns it (model 3, ev6). A bare word
    (leaf, bolt, volt) needs its make named. Mirrors buyer_interest_text_models() in SQL and wants_conformance._model_hits."""
    words, hints = _hints(text, makes)
    found, seen = [], set()
    for own, display, alias, slug, name, alone in sorted(TEXT_ROWS, key=lambda row: -len(row[2])):
        if (own in hints or alone) and f" {alias} " in words and (own, slug) not in seen:
            seen.add((own, slug))
            found.append({"make": display, "model": name, "slug": slug})
    return found


def named_models(text, makes=()):
    """text_models, minus the hits that are not the buyer naming a model. Each mention is read once, longest alias
    first: the words of a longer alias belong to it ("Kangoo ZE" is a Kangoo, not also the model ZE), and a bare number
    is a model only straight after its make ("MG 5", not "5 extra MG ZS EV"). A model stays when one mention survives."""
    words, hints = _hints(text, makes)
    claimed, found, seen = [], [], set()
    for own, display, alias, slug, name, alone in sorted(TEXT_ROWS, key=lambda row: -len(row[2])):
        if not (own in hints or alone):
            continue
        start = words.find(f" {alias} ")
        while start >= 0:
            start_word, end = start + 1, start + len(alias) + 1  # the words themselves, not the padding spaces
            before = words[:start].split()[-1:]
            bare = bool(re.fullmatch(r"\d{1,2}", alias))  # a short number alone is a quantity until a make says otherwise
            taken = any(s < end and start_word < e and who != (own, slug) for s, e, who in claimed)
            if not taken and not (bare and not (before and make_fold(before[0]) == own)):
                claimed.append((start_word, end, (own, slug)))
                if (own, slug) not in seen:
                    seen.add((own, slug))
                    found.append({"make": display, "model": name, "slug": slug})
            start = words.find(f" {alias} ", start + 1)
    return found


def pack_family(make, slug):
    """The name of the physical pack a model carries: its platform when the alias list groups it with others (MEB,
    E-GMP ...), else the model itself. Two models with the same pack family are one product."""
    key = canonical_make_slug(make) or make_fold(make)
    return PLATFORM_OF.get((key, slug), f"{key}/{slug}")


def same_pack_kwh(family, a, b):
    """True when two kWh figures of one pack family name the same physical pack: within KWH_SNAP of each other (64 and
    64.8), or a net and gross pair the platform lists (MEB 58 and 62). Other sizes of one platform are different packs."""
    if abs(a - b) <= KWH_SNAP:
        return True
    return any((abs(a - x) <= 0.5 and abs(b - y) <= 0.5) or (abs(a - y) <= 0.5 and abs(b - x) <= 0.5)
               for x, y in SAME_KWH.get(family, ()))


# Words a buyer text uses for what it does not want or sells; a make or model after one of them in the same clause is not asked for.
_REFUSAL = re.compile(r"\b(?:no|not|never|dont|don t|doesn t|avoid|except|excluding|without|sell|sells|selling|offer|offers|supply|supplies|supplier)\b")
_AMBIGUOUS_MAKES = {"smart", "mini", "seat", "lucid", "genesis"}  # common words: a make only when a model says so
# Model names so particular to one battery source that a text naming them alone asks for them (the SQL list needs a digit or a make).
BARE_MODELS = ("leaf", "volt")
_MAKE_DISPLAY = {}
for _m in _DATA["models"]:
    _MAKE_DISPLAY.setdefault(make_fold(_m["make"]), _m["make"])
CELL_FORMATS = ("18650", "21700")


def _clause_before(text, alias):
    """The words before each mention of `alias` in its own clause (a mention per item); [] when the text has none."""
    pattern = r"(?<![a-z0-9])" + r"[^a-z0-9]+".join(re.escape(w) for w in alias.split()) + r"(?![a-z0-9])"
    low = unaccent(text)
    out = []
    for hit in re.finditer(pattern, low):
        start = max(low.rfind(c, 0, hit.start()) for c in ".;!?\n")
        out.append(_spaced(low[start + 1:hit.start()]))
    return out


def _asked(text, alias):
    """True when some mention of the alias is not behind a refusal word of its own clause."""
    return any(not _REFUSAL.search(before) for before in _clause_before(text, alias))


def text_makes(text):
    """Vehicle makes a text names (display names), unless every mention sits behind a refusal word."""
    words = " " + _spaced(text) + " "
    found = []
    for fold_name, display in _MAKE_DISPLAY.items():
        if fold_name in _AMBIGUOUS_MAKES:
            continue
        aliases = {_spaced(display), fold_name} | {k for k, v in MAKE_ALIASES.items() if v == fold_name}
        for alias in aliases:
            if f" {alias} " in words and _asked(text, alias):
                found.append(display)
                break
    return found


def text_stated_models(text, makes=()):
    """text_models plus the bare model names a battery text asks for on their own (Leaf, Volt), refusals left out."""
    hits = {row["slug"]: row for row in text_models(text, makes)}
    words = " " + _spaced(text) + " "
    for own, display, alias, slug, name, _alone in TEXT_ROWS:
        if slug in BARE_MODELS and alias in BARE_MODELS and slug not in hits and f" {alias} " in words:
            hits[slug] = {"make": display, "model": name, "slug": slug}
    return [row for row in hits.values()
            if any(_asked(text, alias) for _o, _d, alias, slug, _n, _a in TEXT_ROWS if slug == row["slug"]
                   and f" {alias} " in " " + _spaced(text) + " ")]


def text_cell_formats(text):
    """Cell formats (18650, 21700) a text names, in the order it names them."""
    return list(dict.fromkeys(re.findall(r"(?<![0-9])(18650|21700)(?![0-9])", str(text or ""))))


def text_min_ah(text):
    """The Ah minimum a text states (\"at least 200ah\", \"min 100 Ah\", \"200Ah+\"), or None."""
    number = r"(\d+(?:[.,]\d+)?)\s*-?\s*ah\b"
    for pattern in (rf"(?:at least|minimum(?: of)?|min\.?|no less than|not less than|from|over|above|>=|≥)\s*{number}",
                    rf"{number}\s*(?:\+|or more|or above|or higher|minimum|min\b|and (?:up|above|over))"):
        match = re.search(pattern, str(text or ""), re.I)
        if match:
            return float(match.group(1).replace(",", "."))
    return None


_QTY_UNITS = r"(units?|pcs|pieces?|packs?|modules?|cells?|batteries|systems?|vehicles?|containers?)"


def text_quantity(text):
    """(quantity, unit) a text states after a start-from word (\"start from 8,000 units\"), or None. A bare number
    next to a noun (Model 3 packs) is not a quantity, and a cell format code is never one."""
    match = re.search(r"(?:start(?:ing)?\s+from|starting\s+at|at least|minimum(?: of)?|min\.?|around|about|approx\.?|up to|need|needs)\s+"
                      rf"(\d{{1,3}}(?:[.,]\d{{3}})+|\d+)\s*(?:x\s*)?{_QTY_UNITS}\b", str(text or ""), re.I)
    if not match:
        return None
    digits = match.group(1)
    value = float(re.sub(r"[.,](?=\d{3}\b)", "", digits).replace(",", "."))
    if str(int(value)) in CELL_FORMATS or value <= 0:
        return None
    unit = match.group(2).lower()
    unit = {"pcs": "units", "piece": "units", "pieces": "units", "unit": "units"}.get(unit, unit if unit.endswith("s") else unit + "s")
    return value, unit


# ---------------------------------------------------------------------------------------------- generated twins

def alias_table_rows():
    """(ord, own make fold, display make, alias, spaced alias, slug, display name, global, alone) for every alias, in file order.
    The SQL table buyer_interest_model_alias (migration 121) and the TypeScript table are generated from these."""
    rows = []
    for index, (a, t) in enumerate(zip(ALIAS_ROWS, TEXT_ROWS), start=1):
        own, alias, slug, is_global = a
        _own, display, spaced, _slug, name, alone = t
        rows.append((index, own, display, alias, spaced, slug, name, is_global, alone))
    return rows


def _sql_text(value):
    return "'" + str(value).replace("'", "''") + "'"


def sql_inserts():
    """The VALUES block migration 121 loads into buyer_interest_model_alias."""
    lines = [f"({i}, {_sql_text(own)}, {_sql_text(display)}, {_sql_text(alias)}, {_sql_text(spaced)}, {_sql_text(slug)}, "
             f"{_sql_text(name)}, {'true' if g else 'false'}, {'true' if alone else 'false'})"
             for i, own, display, alias, spaced, slug, name, g, alone in alias_table_rows()]
    return ",\n".join(lines)


def sql_make_alias_whens():
    """The `when` lines of buyer_interest_alias_make_fold in migration 121."""
    return "\n".join(f"when {_sql_text(k)} then {_sql_text(v)}" for k, v in MAKE_ALIASES.items())


def sql_brand_array():
    """The brand words of buyer_interest_model_norm, as a SQL array body."""
    return ", ".join(_sql_text(w) for w in BRAND_WORDS)


def sql_variant_list():
    return ", ".join(_sql_text(w) for w in VARIANT_WORDS)


def ts_table():
    """The generated TypeScript twin (apps/web/lib/match/model-aliases.generated.ts)."""
    rows = ",\n".join("  " + json.dumps([own, display, alias, spaced, slug, name, g, alone], ensure_ascii=False)
                      for _i, own, display, alias, spaced, slug, name, g, alone in alias_table_rows())
    return ("// Generated by scripts/rebattery/model_aliases.py --ts from model_aliases.json. Do not edit.\n"
            "// [own make fold, display make, alias, spaced alias, slug, display name, global, names a model alone]\n"
            "export type ModelAliasRow = readonly [string, string, string, string, string, string, boolean, boolean];\n\n"
            f"export const MODEL_ALIAS_ROWS: readonly ModelAliasRow[] = [\n{rows},\n];\n\n"
            f"export const MODEL_MAKE_ALIASES: Readonly<Record<string, string>> = {json.dumps(MAKE_ALIASES, ensure_ascii=False)};\n\n"
            f"export const MODEL_BRAND_WORDS: readonly string[] = {json.dumps(list(BRAND_WORDS), ensure_ascii=False)};\n\n"
            f"export const MODEL_VARIANT_WORDS: readonly string[] = {json.dumps(list(VARIANT_WORDS), ensure_ascii=False)};\n\n"
            f"export const MODEL_KEY_MAKES: Readonly<Record<string, string>> = {json.dumps(KEY_MAKES, ensure_ascii=False)};\n\n"
            f"export const MODEL_GROUP_MAKES: readonly string[] = {json.dumps(list(GROUP_MAKES), ensure_ascii=False)};\n\n"
            f"export const MODEL_KWH_SNAP = {KWH_SNAP};\n\n"
            "// [key make, model slug, nominal kWh variants]\n"
            f"export const MODEL_KWH_VARIANTS: readonly (readonly [string, string, readonly number[]])[] = "
            f"{json.dumps([[m, mo, list(k)] for (m, mo), k in KWH_VARIANTS.items()], ensure_ascii=False)};\n")


def sql_key_make_whens():
    return "\n".join(f"when {_sql_text(k)} then {_sql_text(v)}" for k, v in KEY_MAKES.items())


def sql_group_makes():
    return ", ".join(_sql_text(w) for w in GROUP_MAKES)


def sql_kwh_variants():
    return ",\n".join(f"({_sql_text(m)}, {_sql_text(mo)}, {k})" for (m, mo), kk in KWH_VARIANTS.items() for k in kk)


MIGRATION = Path(__file__).resolve().parents[2] / "apps/web/lib/crm-postgres/migrations/121_buyer_interest_model_lines.sql"
MIGRATION_124 = Path(__file__).resolve().parents[2] / "apps/web/lib/crm-postgres/migrations/124_buyer_interest_one_key.sql"
TS_PATH = Path(__file__).resolve().parents[2] / "apps/web/lib/match/model-aliases.generated.ts"
_BLOCKS = {
    "ALIASES": sql_inserts,
    "MAKE ALIASES": sql_make_alias_whens,
    "BRAND WORDS": sql_brand_array,
    "VARIANT WORDS": sql_variant_list,
}


_BLOCKS_124 = {
    "KEY MAKES": sql_key_make_whens,
    "GROUP MAKES": sql_group_makes,
    "KWH VARIANTS": sql_kwh_variants,
}


def render_migration(text, blocks=None):
    """The migration text with every generated block regenerated from the json."""
    for name, make in (blocks or _BLOCKS).items():
        pattern = re.compile(rf"^([ \t]*)-- BEGIN GENERATED {name}\n(?:.*?\n)?[ \t]*-- END GENERATED {name}$", re.S | re.M)
        if not pattern.search(text):
            raise SystemExit(f"migration has no GENERATED {name} block")

        def block(match, make=make, name=name):
            ind = match.group(1)
            body = "\n".join(ind + line for line in make().split("\n"))
            return f"{ind}-- BEGIN GENERATED {name}\n{body}\n{ind}-- END GENERATED {name}"
        text = pattern.sub(block, text, count=1)
    return text


def drift():
    """Names of the generated files that differ from what the json generates (empty when in sync)."""
    out = []
    if MIGRATION.read_text(encoding="utf-8") != render_migration(MIGRATION.read_text(encoding="utf-8")):
        out.append(str(MIGRATION))
    text124 = MIGRATION_124.read_text(encoding="utf-8")
    if text124 != render_migration(text124, _BLOCKS_124):
        out.append(str(MIGRATION_124))
    if TS_PATH.read_text(encoding="utf-8") != ts_table():
        out.append(str(TS_PATH))
    return out


if __name__ == "__main__":
    import sys
    if "--sql" in sys.argv:
        print(sql_inserts())
    elif "--ts" in sys.argv:
        print(ts_table(), end="")
    elif "--write" in sys.argv:
        MIGRATION.write_text(render_migration(MIGRATION.read_text(encoding="utf-8")), encoding="utf-8")
        MIGRATION_124.write_text(render_migration(MIGRATION_124.read_text(encoding="utf-8"), _BLOCKS_124), encoding="utf-8")
        TS_PATH.write_text(ts_table(), encoding="utf-8")
    elif "--check" in sys.argv:
        names = drift()
        if names:
            raise SystemExit("generated files drift from model_aliases.json: " + ", ".join(names))
    else:
        raise SystemExit("usage: model_aliases.py --sql | --ts | --write | --check")
