#!/usr/bin/env python3
"""Preview the new D tier rule (migration 149): old tier, new tier and the reason, for every company that would move.

Read only. It writes nothing to the database, not even temporary objects: the session is read only and always rolls
back. The rule is the SELECT in migration 149, between its "rule:begin" and "rule:end" markers. When the database
already has the view crm_outreach_tier_evidence_v it reads that, otherwise it runs the SELECT from the file, so the
preview works before the migration is applied and there is only one copy of the rule.

New tier, as the refresh would work it out once switched:
  hand-set tiers (outreach_tier_manual)  kept as they are
  paid or complete deal, or marketplace paid-deal note   D1
  otherwise                              the better of the base ladder (conversation, contact, location) and the tier
                                         the evidence proves (key account, signed deal, demand lines)
The base ladder is not recomputed here: for a company stored as D1 it hid the ladder, so for those companies only it is
estimated from last heard from, contact and location (column base_basis says so). The real refresh uses full conversation
evidence, so check those rows by hand.

Output is CSV, one row per company whose tier changes (--all: every company with a tier). A tier matrix and the counts go
to stderr.

The database comes from DENCH_CRM_DSN (like the other CRM scripts), so a password stays out of the process list; --dsn
overrides it.

  DENCH_CRM_DSN=postgres://.../denchclaw outreach_tier_preview.py --out /tmp/tier_preview.csv
"""
import argparse
import csv
import os
import re
import sys
from collections import Counter
from pathlib import Path

MIGRATION = Path(__file__).resolve().parents[2] / "apps/web/lib/crm-postgres/migrations/149_outreach_tier_from_deals.sql"
VIEW = "crm_outreach_tier_evidence_v"
# A company not heard from for this long no longer counts as replied, when the ladder has to be estimated.
RECENT_DAYS = 365


def rule_from_file(path=MIGRATION):
    """The evidence SELECT, taken from the migration between its markers."""
    text = path.read_text()
    block = re.search(r"-- rule:begin\n(.*?)-- rule:end", text, re.S)
    if not block:
        raise SystemExit(f"no rule:begin / rule:end markers in {path}")
    select = re.sub(r"^\s*create or replace view \w+ as\s*", "", block.group(1)).strip().rstrip(";")
    return select


def evidence_sql(cur, source):
    has_view = False
    if source != "file":
        cur.execute("select to_regclass(%s) is not null", (VIEW,))
        has_view = cur.fetchone()[0]
    if source == "view" and not has_view:
        raise SystemExit(f"{VIEW} is not in this database; use --source file")
    return f"select * from {VIEW}" if has_view else rule_from_file()


def preview_sql(evidence):
    return f"""
with e as ({evidence}),
c as (
  select c.id, c.name, c.outreach_tier as old_tier, c.outreach_tier_reason as old_reason, c.outreach_tier_manual as manual,
    c.key_account, c.buyer_owner as owner, (to_jsonb(c)->>'last_heard_from_on')::date as last_heard_on
  from crm_companies c
), base as (
  select c.*, e.evidence_tier, e.evidence_reason, e.has_contact, e.has_location, e.excluded,
    case when c.old_tier = 'D1' and not c.manual then 'estimated' else 'stored' end as base_basis,
    case when c.old_tier = 'D1' and not c.manual then
           case when e.excluded then 'D5'
                when c.last_heard_on >= current_date - {RECENT_DAYS} and e.has_contact and e.has_location then 'D2'
                when c.last_heard_on is not null then 'D3'
                when e.has_contact and e.has_location then 'D4'
                else 'D5' end
         else c.old_tier end as base_tier
  from c join e on e.company_id = c.id
  where c.old_tier is not null or e.evidence_tier is not null
), new as (
  select b.*,
    case when b.manual then b.old_tier
         when b.evidence_tier = 'D1' then 'D1'
         else least(coalesce(b.base_tier, 'D5'), b.evidence_tier) end as new_tier
  from base b
)
select id as company_id, name, coalesce(old_tier, '') as old_tier, new_tier,
  coalesce(old_tier, '(none)') || ' > ' || new_tier as change,
  case when manual then 'Kept: tier set by hand'
       when old_tier is null then 'Not in the tier pool today (the refresh would not tier it unless the pool rule takes it in): '
            || evidence_reason
       when new_tier = 'D1' then evidence_reason
       when evidence_tier is not null and evidence_tier = new_tier and evidence_tier < coalesce(base_tier, 'D5') then evidence_reason
       when old_tier = 'D1' then 'No paid deal on record; was D1 on the customer flag. Ladder estimated: '
            || case when last_heard_on is null then 'never heard from' else 'last heard ' || last_heard_on end
            || case when has_contact then ', contact' else ', no contact' end
            || case when has_location then ', location' else ', no location' end
       else old_reason end as new_reason,
  old_reason, manual, base_basis, key_account, owner, last_heard_on
from new
order by old_tier nulls first, new_tier, name
"""


def fetch(conn, source):
    with conn.cursor() as cur:
        cur.execute(preview_sql(evidence_sql(cur, source)))
        cols = [d[0] for d in cur.description]
        return cols, [dict(zip(cols, row)) for row in cur.fetchall()]


def summarise(rows, out=sys.stderr):
    moved = [r for r in rows if r["old_tier"] != r["new_tier"]]
    manual = sum(1 for r in rows if r["manual"])
    tiers = ["", "D1", "D2", "D3", "D4", "D5"]
    matrix = Counter((r["old_tier"], r["new_tier"]) for r in moved)
    print(f"{len(rows)} companies with a tier or evidence; {len(moved)} would move; {manual} kept as set by hand.", file=out)
    print("old \\ new   " + "".join(f"{t or 'none':>6}" for t in tiers[1:]), file=out)
    for old in tiers:
        counts = [matrix.get((old, new), 0) for new in tiers[1:]]
        if any(counts):
            print(f"{old or 'none':<12}" + "".join(f"{n or '.':>6}" for n in counts), file=out)
    for r in moved:
        if "D1" in (r["old_tier"], r["new_tier"]) or "D2" in (r["old_tier"], r["new_tier"]):
            print(f"  {r['change']:<10} {r['name']}: {r['new_reason']}", file=out)
    return moved


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dsn", default=os.environ.get("DENCH_CRM_DSN"),
                    help="postgres DSN of the CRM, read only use (default: env DENCH_CRM_DSN)")
    ap.add_argument("--out", help="CSV file; default stdout")
    ap.add_argument("--all", action="store_true", help="every company with a tier, not only the ones that move")
    ap.add_argument("--source", choices=["auto", "view", "file"], default="auto",
                    help="rule from the database view, from the migration file, or the view when present (default)")
    args = ap.parse_args(argv)
    if not args.dsn:
        ap.error("set DENCH_CRM_DSN (or pass --dsn)")

    import psycopg2
    conn = psycopg2.connect(args.dsn)
    conn.set_session(readonly=True, autocommit=False)
    try:
        cols, rows = fetch(conn, args.source)
    finally:
        conn.rollback()
        conn.close()
    moved = summarise(rows)
    keep = rows if args.all else moved
    handle = open(args.out, "w", newline="") if args.out else sys.stdout
    try:
        writer = csv.DictWriter(handle, fieldnames=cols)
        writer.writeheader()
        writer.writerows(keep)
    finally:
        if args.out:
            handle.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
