#!/usr/bin/env python3
"""Loads a reviewed list of dismantlers into the Dismantlers tab (crm_dismantlers).

  load_dismantler_seed.py FILE.json            # show what would happen, change nothing
  load_dismantler_seed.py FILE.json --apply    # add them, in one transaction

FILE holds {"purpose": "...", "rows": [...]}. The purpose names the outreach the batch is for; a new company
needs it, and is added as a Prospect (not shown in buyer views or matching until they reply) with the purpose
in source_detail. Companies already in the CRM are not changed. Each row has a name and optionally: company (an exact CRM company
name to link), rename_to (a clearer name for that company), country, ebay_username,
ebay_listings, stage, goal, next_step, next_step_due,
person_email (who the next step is for), attach_people (emails of CRM people with no company, to
attach to this company), source, notes, and website and phone (filled on the company when blank).

Every dismantler is a CRM company: the named company, else the one company with the row's exact
name, else a new company. A name several companies share stops the run. A company that is
already a dismantler is skipped, so a re-run adds nothing twice. Each row is logged in
crm_dismantler_events as 'imported'.
"""
import argparse
import datetime
import json
import sys
import uuid
from zoneinfo import ZoneInfo

import psycopg2
import psycopg2.extras

STAGES = {"Found", "Contacted", "Talking", "Signed up", "Live", "Parked"}
FIELDS = ["country", "ebay_username", "ebay_listings", "stage", "goal", "next_step",
          "next_step_due", "source", "notes"]


def company_for(cur, row):
    if row.get("company_id"):
        cur.execute("select id, name, country from crm_companies where id = %s", (row["company_id"],))
        found = cur.fetchone()
        if not found:
            raise SystemExit(f"No CRM company with id {row['company_id']!r}.")
        return found
    wanted = row.get("company") or row["name"]
    cur.execute("select id, name, country from crm_companies where lower(btrim(name)) = lower(btrim(%s))", (wanted,))
    found = cur.fetchall()
    if len(found) > 1:
        raise SystemExit(f"Several CRM companies are called {wanted!r}. Name one exactly in 'company'.")
    if row.get("company") and not found:
        raise SystemExit(f"No CRM company called {row['company']!r}.")
    return found[0] if found else None


def add_prospect(cur, company_id, row, purpose):
    """A researched company with no conversation yet: Prospect, with the batch purpose recorded."""
    if not (purpose or "").strip():
        raise SystemExit(f"{row['name']}: a new company needs the batch purpose (top-level 'purpose' in the file).")
    cur.execute("""insert into crm_companies (id, name, country, source, source_detail, account_state)
                   values (%s, %s, %s, 'Web research', %s, 'prospect')""",
                (company_id, row["name"], row.get("country"), f"Dismantler list: {purpose.strip()}"[:300]))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("file")
    parser.add_argument("--dsn", default="host=/var/run/postgresql dbname=denchclaw")
    parser.add_argument("--actor", default="alex@rebattery.io", help="CRM user the history is logged as")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    data = json.load(open(args.file))
    rows, purpose = data["rows"], data.get("purpose")
    today = datetime.datetime.now(ZoneInfo("Europe/London")).date().isoformat()

    conn = psycopg2.connect(args.dsn)
    counts = {"new company": 0, "existing company": 0, "skipped": 0}
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute("select id from crm_users where email = %s", (args.actor,))
        actor = (cur.fetchone() or {}).get("id")
        if not actor:
            raise SystemExit(f"No CRM user {args.actor}.")
        for row in rows:
            stage = row.get("stage", "Found")
            if stage not in STAGES:
                raise SystemExit(f"{row['name']}: unknown stage {stage!r}.")
            company = company_for(cur, row)
            if company:
                cur.execute("select 1 from crm_dismantlers where company_id = %s", (company["id"],))
                if cur.fetchone():
                    counts["skipped"] += 1
                    print(f"skip   {row['name']}: already a dismantler")
                    continue
                company_id, action = company["id"], "existing company"
            else:
                company_id, action = str(uuid.uuid4()), "new company"
                add_prospect(cur, company_id, row, purpose)
            for column in ("website", "phone"):
                if row.get(column):
                    cur.execute(f"update crm_companies set {column} = %s where id = %s and coalesce({column}, '') = ''", (row[column], company_id))
            if row.get("website") and "://" in row["website"]:
                domain = row["website"].split("://", 1)[1].split("/", 1)[0].removeprefix("www.").lower()
                cur.execute("update crm_companies set domain = %s where id = %s and coalesce(domain, '') = ''", (domain, company_id))
            if row.get("rename_to"):
                cur.execute("update crm_companies set name = %s, updated_at = now() where id = %s", (row["rename_to"], company_id))
            cur.execute("""update crm_companies set tags = array_append(coalesce(tags, '{}'), 'dismantler'), updated_at = now()
                            where id = %s and not ('dismantler' = any(coalesce(tags, '{}')))""", (company_id,))

            for email in row.get("attach_people", []):
                cur.execute("update crm_people set company_id = %s, updated_at = now() where lower(email) = lower(%s) and company_id is null",
                            (company_id, email))
            person_id = None
            if row.get("person_email"):
                cur.execute("select id from crm_people where lower(email) = lower(%s) and company_id = %s", (row["person_email"], company_id))
                person_id = (cur.fetchone() or {}).get("id")
            values = {key: row[key] for key in FIELDS if row.get(key) is not None}
            values.setdefault("stage", "Found")
            values.setdefault("country", (company or {}).get("country"))
            values["next_step_person_id"] = person_id
            values = {key: value for key, value in values.items() if value is not None}
            dismantler_id = f"dm_{uuid.uuid4()}"
            columns = ["id", "company_id", "stage_since", *values]
            cur.execute(
                f"insert into crm_dismantlers ({', '.join(columns)}) values ({', '.join(['%s'] * len(columns))})",
                [dismantler_id, company_id, today, *values.values()],
            )
            cur.execute("insert into crm_dismantler_events (dismantler_id, kind, changes, actor_user_id) values (%s, 'imported', %s, %s)",
                        (dismantler_id, json.dumps({**values, "source_file": args.file.rsplit('/', 1)[-1]}, default=str), actor))
            counts[action] += 1
            shown = row.get("rename_to") or (company or {}).get("name") or row["name"]
            rename = f" (renamed from {company['name']})" if row.get("rename_to") and company else ""
            who = f" · for {row['person_email']}" + ("" if person_id else " (NOT FOUND at company)") if row.get("person_email") else ""
            print(f"{'link ' if company else 'new  '} {stage:<10} {shown}{rename} · {values.get('country') or '?'}"
                  f"{' · goal' if row.get('goal') else ''}{' · ' + row['next_step'] if row.get('next_step') else ''}"
                  f"{' · due ' + row['next_step_due'] if row.get('next_step_due') else ''}{who}")

    print(f"\n{counts['new company']} new companies, {counts['existing company']} linked to existing companies, {counts['skipped']} skipped.")
    if args.apply:
        conn.commit()
        print("Applied.")
    else:
        conn.rollback()
        print("Dry run: nothing changed. Re-run with --apply to add them.")


if __name__ == "__main__":
    sys.exit(main())
