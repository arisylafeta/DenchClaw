import importlib.util
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location('dismantler_marketplace_activity', Path(__file__).with_name('dismantler_marketplace_activity.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

OWNERS = {'L1': 'co_a', 'L2': 'co_b'}


def offer(listing, kind='bid', buyer='buyer', when='2026-12-01T10:00:00+00:00'):
    return {'listing_id': listing, 'offer_kind': kind, 'buyer_account_id': buyer, 'submitted_at': when}


def deal(listing, status='completed', step='completed', amount=500, buyer='buyer'):
    return {'listing_id': listing, 'status': status, 'workflow_step': step, 'agreed_amount': amount,
            'counterparty_account_id': buyer, 'started_at': '2026-11-01T00:00:00+00:00', 'completed_at': None}


def test_bids_are_counted_per_dismantler_with_latest_date():
    result = mod.aggregate(OWNERS, [offer('L1'), offer('L1', when='2026-12-05T00:00:00+00:00'), offer('L2', 'buy_now_checkout'),
                                    offer('L9')], [], set())
    assert result['co_a']['bids'] == 2 and result['co_a']['last_bid_at'] == '2026-12-05T00:00:00+00:00'
    assert result['co_b']['bids'] == 1 and 'co_c' not in result


def test_agreement_changes_and_excluded_buyers_are_skipped():
    assert mod.aggregate(OWNERS, [offer('L1', 'agreement_change'), offer('L1', buyer='rebattery')], [], {'rebattery'}) == {}


def test_only_paid_real_deals_count():
    deals = [deal('L1'), deal('L1', 'open', 'payment_confirmed'), deal('L1', 'open', 'accepted'), deal('L1', 'cancelled', 'payment_confirmed'),
             deal('L1', amount=1), deal('L1', buyer='rebattery'), deal('L2', amount=None), dict(deal('L1'), source_type='recycling_offer')]
    result = mod.aggregate(OWNERS, [], deals, {'rebattery'})
    assert result['co_a']['paid_deals'] == 2 and 'co_b' not in result
