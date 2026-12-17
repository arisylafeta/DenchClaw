#!/usr/bin/env python3
"""Count marketplace bids and paid deals on each dismantler's stock; dry-run unless --apply.

Reads production `purchase_offers`, `deals` and `listings` (GET only) and writes crm_dismantler_marketplace, which
crm_refresh_dismantler_tiers() reads for tiers S1 (paid deal) and S2 (bid in the last 12 months).
A listing belongs to a dismantler through crm_stock_opportunities.marketplace_listing_id, or through its own platform
account (crm_dismantlers.platform_account_id = listings.supplier_account_id). Recycling deals (waste sold by weight) are not stock sales and are skipped. Bids from ReBattery or test accounts and
deals under 50 in value are skipped, the same test-traffic rule as platform_deal_customers.py.
Output is aggregate counts only.
"""
import argparse
import json
import sys

import psycopg2

from platform_account_sync import PlatformReader, platform_credentials
from platform_deal_customers import MIN_VALUE, PAID_STEPS

BID_KINDS = {'bid', 'buy_now_checkout'}

OWNERS = """
select s.marketplace_listing_id::text, s.company_id from crm_stock_opportunities s
  where s.marketplace_listing_id is not null and s.company_id in (select company_id from crm_dismantlers)
"""
OWN_ACCOUNTS = """
select d.platform_account_id::text, d.company_id from crm_dismantlers d where d.platform_account_id is not null
"""
EXCLUDED_BUYERS = """
select pa.account_id::text from crm_platform_accounts pa join crm_people p on p.id = pa.person_id
join crm_companies c on c.id = p.company_id
where pa.account_id is not null and (c.name ~* '(test|^rebattery$)' or coalesce(c.domain, '') = 'rebattery.io')
"""
UPSERT = """
insert into crm_dismantler_marketplace (company_id, bids, last_bid_at, paid_deals, last_deal_at, synced_at)
values (%s, %s, %s, %s, %s, now())
on conflict (company_id) do update set bids = excluded.bids, last_bid_at = excluded.last_bid_at,
  paid_deals = excluded.paid_deals, last_deal_at = excluded.last_deal_at, synced_at = now()
"""
CLEAR = "delete from crm_dismantler_marketplace where company_id <> all(%s)"


def aggregate(owner_by_listing, offers, deals, excluded_buyers):
    """Return {company_id: {bids, last_bid_at, paid_deals, last_deal_at}} from platform rows."""
    out = {}

    def slot(company):
        return out.setdefault(company, {'bids': 0, 'last_bid_at': None, 'paid_deals': 0, 'last_deal_at': None})

    for offer in offers:
        company = owner_by_listing.get(str(offer['listing_id']))
        if not company or offer.get('offer_kind') not in BID_KINDS or offer.get('buyer_account_id') in excluded_buyers:
            continue
        entry = slot(company)
        entry['bids'] += 1
        when = offer.get('submitted_at')
        if when and (entry['last_bid_at'] is None or when > entry['last_bid_at']):
            entry['last_bid_at'] = when
    for deal in deals:
        company = owner_by_listing.get(str(deal['listing_id']))
        if not company or deal.get('source_type') == 'recycling_offer' or deal.get('status') == 'cancelled' or float(deal.get('agreed_amount') or 0) < MIN_VALUE:
            continue
        if deal.get('counterparty_account_id') in excluded_buyers:
            continue
        if deal.get('status') == 'completed' or deal.get('workflow_step') in PAID_STEPS:
            entry = slot(company)
            entry['paid_deals'] += 1
            when = deal.get('completed_at') or deal.get('started_at')
            if when and (entry['last_deal_at'] is None or when > entry['last_deal_at']):
                entry['last_deal_at'] = when
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Write crm_dismantler_marketplace (default: dry run)')
    args = parser.parse_args()
    try:
        reader = PlatformReader(*platform_credentials())
        listings = reader.table('listings', 'id,supplier_account_id', 'created_at.asc')
        offers = reader.table('purchase_offers', 'listing_id,buyer_account_id,offer_kind,status,submitted_at', 'created_at.asc')
        deals = reader.table('deals', 'listing_id,source_type,status,workflow_step,agreed_amount,counterparty_account_id,started_at,completed_at',
                             'created_at.asc')
        with psycopg2.connect(dbname='denchclaw') as conn, conn.cursor() as cursor:
            cursor.execute(OWNERS)
            owner_by_listing = {listing: company for listing, company in cursor.fetchall()}
            cursor.execute(OWN_ACCOUNTS)
            company_by_account = dict(cursor.fetchall())
            for listing in listings:
                company = company_by_account.get(str(listing['supplier_account_id']))
                if company:
                    owner_by_listing.setdefault(str(listing['id']), company)
            cursor.execute(EXCLUDED_BUYERS)
            excluded = {row[0] for row in cursor.fetchall()}
            result = aggregate(owner_by_listing, offers, deals, excluded)
            for company, entry in result.items():
                cursor.execute(UPSERT, (company, entry['bids'], entry['last_bid_at'], entry['paid_deals'], entry['last_deal_at']))
            cursor.execute(CLEAR, (list(result) or [''],))
            if not args.apply:
                conn.rollback()
        summary = {'mode': 'apply' if args.apply else 'dry-run', 'listings': len(listings), 'offers': len(offers),
                   'deals': len(deals), 'dismantlers_with_bids': sum(1 for e in result.values() if e['bids']),
                   'dismantlers_with_paid_deals': sum(1 for e in result.values() if e['paid_deals'])}
        print(json.dumps(summary, sort_keys=True))
    except Exception as exc:
        print(f'Dismantler marketplace sync failed ({type(exc).__name__}); no CRM changes applied.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
