-- Dismantler supplier tiers S1 to S6, the supply-side twin of the buyer outreach tiers D1 to D5 (migration 128).
-- Rules set by Sean on 17 Dec 2026. A dismantler takes the highest tier it qualifies for:
--   S1 transacted with: a completed or paid marketplace deal on their stock, or a signed, invoiced, paid or complete bulk trade on their supply
--   S2 bids or offers on their stock: a marketplace bid in the last 12 months, or a bulk trade offer (offered, negotiating, declined, lost) on their supply
--   S3 we hold their listings: live stock in crm_stock_opportunities (listed or opportunity) or an open bulk supply listing
--   S4 known, no listings: stage past Found (Contacted, Talking, Signed up, Live, Parked) or they have replied to us
--   S5 on our list with a contact and a country, never replied (the supply twin of D4)
--   S6 insufficient data (no contact or country) or excluded from outreach (the supply twin of D5)
-- crm_refresh_dismantler_tiers() recomputes daily after the buyer refresh. A tier edited by hand is kept (supply_tier_manual).
-- crm_dismantler_marketplace is filled by scripts/rebattery/dismantler_marketplace_activity.py (production reads are GET only).
-- Only relationship_stage = 'Excluded' excludes a supplier: buyer_workstream_status = 'Excluded' means not a buyer.
-- Additive and idempotent. Apply after a current backup and approval.

create table if not exists crm_dismantler_marketplace (
  company_id    text primary key references crm_companies(id) on delete cascade,
  bids          integer not null default 0,
  last_bid_at   timestamptz,
  paid_deals    integer not null default 0,
  last_deal_at  timestamptz,
  synced_at     timestamptz not null default now()
);

alter table crm_dismantlers
  add column if not exists supply_tier text,
  add column if not exists supply_tier_reason text,
  add column if not exists supply_tier_manual boolean not null default false;

alter table crm_dismantlers drop constraint if exists crm_dismantlers_supply_tier_check;
alter table crm_dismantlers add constraint crm_dismantlers_supply_tier_check
  check (supply_tier is null or supply_tier in ('S1', 'S2', 'S3', 'S4', 'S5', 'S6'));

create index if not exists crm_dismantlers_supply_tier_idx on crm_dismantlers (supply_tier);

create or replace function crm_dismantler_tier_manual_edit() returns trigger language plpgsql as $$
begin
  if current_setting('rebattery.dismantler_tier_refresh', true) is distinct from 'on'
     and new.supply_tier is distinct from old.supply_tier then
    new.supply_tier_manual := new.supply_tier is not null;
    new.supply_tier_reason := case when new.supply_tier is null then null
      else 'Set by hand on ' || to_char(now(), 'DD Mon YYYY') end;
  end if;
  return new;
end $$;

drop trigger if exists crm_dismantler_tier_manual_edit_trigger on crm_dismantlers;
create trigger crm_dismantler_tier_manual_edit_trigger before update on crm_dismantlers
  for each row execute function crm_dismantler_tier_manual_edit();

create or replace function crm_refresh_dismantler_tiers() returns table (tier text, dismantlers bigint)
language plpgsql as $$
begin
  perform set_config('rebattery.dismantler_tier_refresh', 'on', true);
  perform crm_refresh_last_heard();

  drop table if exists dismantler_tier_calc;
  create temp table dismantler_tier_calc on commit drop as
  with facts as (
    select d.id, d.company_id,
      coalesce(c.relationship_stage, '') = 'Excluded' as is_excluded,
      coalesce(m.paid_deals, 0) > 0
        or exists (select 1 from crm_bulk_listings l join crm_bulk_offers o on o.bulk_listing_id = l.id
                   where l.kind = 'supply' and l.company_id = d.company_id and o.role = 'counterparty'
                     and o.stage in ('signed', 'invoiced', 'paid', 'complete')) as transacted,
      coalesce(m.bids, 0) > 0 and m.last_bid_at > now() - interval '12 months' as market_bid,
      exists (select 1 from crm_bulk_listings l join crm_bulk_offers o on o.bulk_listing_id = l.id
              where l.kind = 'supply' and l.company_id = d.company_id and o.role = 'counterparty'
                and o.stage in ('offered', 'negotiating', 'declined', 'lost')) as bulk_offer,
      exists (select 1 from crm_stock_opportunities s where s.company_id = d.company_id and s.status in ('listed', 'opportunity'))
        or exists (select 1 from crm_bulk_listings l where l.kind = 'supply' and l.company_id = d.company_id and l.status = 'open') as has_listings,
      d.stage <> 'Found' as past_found,
      coalesce(e.last_in_at is not null or coalesce(e.meetings, 0) > 0
        or exists (select 1 from whatsapp_message wm
                   join whatsapp_identity_link wl on wl.identity_id = wm.sender_identity_id and wl.valid_to is null
                   left join crm_people wp on wp.id = wl.person_id
                   where wm.direction = 'inbound' and coalesce(wl.company_id, wp.company_id) = d.company_id), false) as replied,
      exists (select 1 from crm_people pe where pe.company_id = d.company_id
              and (coalesce(pe.email, '') <> '' or coalesce(pe.phone, '') <> '')) as has_contact,
      coalesce(nullif(d.country, ''), nullif(c.country, '')) is not null as has_location,
      coalesce(m.bids, 0) as bids
    from crm_dismantlers d
    join crm_companies c on c.id = d.company_id
    left join crm_dismantler_marketplace m on m.company_id = d.company_id
    left join crm_buyer_engagement e on e.company_id = d.company_id
  )
  select f.id,
    case when transacted then 'S1'
         when is_excluded then 'S6'
         when market_bid or bulk_offer then 'S2'
         when has_listings then 'S3'
         when past_found or replied then 'S4'
         when has_contact and has_location then 'S5'
         else 'S6' end as new_tier,
    case when transacted then 'Transacted with us'
         when is_excluded then 'Excluded from outreach'
         when market_bid or bulk_offer then concat_ws('; ',
           case when market_bid then 'marketplace bid in the last 12 months' end,
           case when bulk_offer then 'bulk trade offer' end)
         when has_listings then 'We hold their listings'
         when past_found or replied then concat_ws('; ', case when past_found then 'known, no listings' end,
           case when replied then 'replied' end)
         else concat_ws('; ', 'contact ' || case when has_contact then 'yes' else 'missing' end,
           'country ' || case when has_location then 'yes' else 'missing' end, 'never replied')
    end as new_reason
  from facts f;

  insert into crm_dismantler_events (dismantler_id, kind, changes)
  select d.id, 'tier', jsonb_build_object('supply_tier', jsonb_build_array(d.supply_tier, t.new_tier), 'reason', t.new_reason)
  from crm_dismantlers d join dismantler_tier_calc t on t.id = d.id
  where not d.supply_tier_manual and d.supply_tier is distinct from t.new_tier;

  update crm_dismantlers d set supply_tier = t.new_tier, supply_tier_reason = t.new_reason
  from dismantler_tier_calc t
  where d.id = t.id and not d.supply_tier_manual
    and (d.supply_tier is distinct from t.new_tier or d.supply_tier_reason is distinct from t.new_reason);

  perform set_config('rebattery.dismantler_tier_refresh', 'off', true);
  return query select d.supply_tier, count(*) from crm_dismantlers d where d.supply_tier is not null group by 1 order by 1;
end $$;
