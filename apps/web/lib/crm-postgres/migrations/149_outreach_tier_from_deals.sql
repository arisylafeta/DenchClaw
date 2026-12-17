-- Demand v2, phase 3: the D tier reads deals and demand lines, not the customer flag (CRM demand plan, 17 Dec 2026).
--
-- Adds ONE view, crm_outreach_tier_evidence_v, and changes nothing else: stored tiers, outreach_tier_manual and
-- crm_refresh_buyer_outreach_tiers() are untouched, so applying this moves no company. The tier switch is a separate
-- step for a person, after reading scripts/rebattery/outreach_tier_preview.py (old tier, new tier and reason for every
-- company whose tier would change).
--
-- Why a view and not a function: the preview must run read only on a database that does not have this migration yet.
-- The preview reads the SELECT between the "rule:begin" and "rule:end" markers below straight from this file, so there
-- is one copy of the rule. The view uses only tables that exist in schema.sql and migrations 143 and 144.
--
-- What it says, per company, is the best tier the evidence alone proves (evidence_tier, null when it proves none)
-- and why (evidence_reason). The ladder the refresh already computes from conversation, contact and location (the
-- "base" tier) is not repeated here. The final tier is the better of the two:
--
--   tier   meaning                                                  evidence_tier gives it when
--   D1     transacted with us                                       a counterparty deal is paid or complete, on either
--                                                                   side (the company's demand line or supply listing
--                                                                   carries it, or it is the deal's counterparty); or the
--                                                                   customer note a paid marketplace deal leaves (until
--                                                                   a person unticks Customer)
--   D2     full scope: engaged, contact and location known          contact and location, and a key account, a signed or
--                                                                   invoiced deal, a filled line (bought from us, became
--                                                                   a trade, sold) with no deal on record, or an open
--                                                                   standing (repeat) line
--   D3     asked us for something, or replied                       an open, filled or not-filled demand line and a contact,
--                                                                   or a key account, signed deal or bought line without
--                                                                   contact or location
--   D4     on our list with a contact and a location, never replied (base ladder only)
--   D5     not enough data, or excluded                             (base ladder only; excluded and archived companies
--                                                                   get no evidence tier, and stay D5 unless D1)
--
-- Switching the refresh (not done here), in crm_refresh_buyer_outreach_tiers():
--   1. "transacted" becomes coalesce(e.evidence_tier = 'D1', false) from
--      left join crm_outreach_tier_evidence_v e on e.company_id = p.id. The customer flag no longer decides D1.
--   2. the tier the ladder gives, when not D1, becomes least(ladder_tier, e.evidence_tier) (least skips a null);
--      the reason is e.evidence_reason when that is the better tier, else the ladder's.
--   3. outreach_tier_manual rows stay skipped by the existing update, so a hand-set tier still wins.
-- Archived companies (account_state) leave the buyer pool the same way excluded ones do: D5, unless D1.
--
-- Only stated demand counts: lines under a researched or inferred request (crm_demand_requests.basis) are skipped.
-- Additive and idempotent. Needs migration 143 (account_state, demand_status, basis, demand_is_standing). Safe to apply any time.
begin;
set local lock_timeout = '3s';

-- rule:begin
create or replace view crm_outreach_tier_evidence_v as
with parties as (
  -- every company a counterparty offer concerns: the counterparty itself, the owner of the listing it hangs on
  -- (a supply lot or a demand line) and the owner of the line it is paired with
  select p.company_id, o.id as offer_id, o.stage
  from crm_bulk_offers o
  left join crm_bulk_listings l on l.id = o.bulk_listing_id
  left join crm_bulk_listings cl on cl.id = o.counterpart_id
  cross join lateral (values (o.company_id), (l.company_id), (cl.company_id)) p(company_id)
  where o.role = 'counterparty' and p.company_id is not null
), deals as (
  select company_id,
    count(distinct offer_id) filter (where stage in ('paid', 'complete')) as deals_paid,
    count(distinct offer_id) filter (where stage in ('signed', 'invoiced')) as deals_signed
  from parties group by company_id
), lines as (
  -- Only stated demand counts (principle 3): a line under a researched or inferred request is research, never the
  -- buyer asking, whatever its status. Standing is the 143 rule, and a fill is demand_status 'filled' (143 maps
  -- bought_from_us, became_trade and sold to it), so an archived duplicate that kept its closed reason adds nothing.
  select b.company_id,
    count(*) filter (where b.demand_status = 'open') as lines_open,
    count(*) filter (where b.demand_status = 'open' and demand_is_standing(b.repeat, b.spec)) as lines_standing,
    count(*) filter (where b.demand_status in ('open', 'filled', 'not_filled')) as lines_asked,
    count(*) filter (where b.demand_status = 'filled') as lines_bought,
    -- what the reason text says: requests (times asked) and the products on the ones still open or not filled
    count(distinct b.request_id) filter (where b.demand_status in ('open', 'not_filled')) as requests_asked,
    count(*) filter (where b.demand_status in ('open', 'not_filled')) as products_asked
  from crm_bulk_listings b
  join crm_demand_requests r on r.id = b.request_id
  where b.kind = 'demand' and b.company_id is not null and r.basis = 'stated'
  group by b.company_id
), facts as (
  select c.id as company_id, c.name,
    coalesce(d.deals_paid, 0) as deals_paid, coalesce(d.deals_signed, 0) as deals_signed,
    -- paid marketplace deals are not CRM deals; platform_deal_customers.py leaves this note when it marks one. A person
    -- who unticks Customer afterwards ("Customer unticked", Alex 23 Nov: sellers and recyclers are suppliers) overrules it.
    coalesce(c.notes ~* 'marked Customer from a paid marketplace deal' and c.notes !~* 'Customer unticked', false) as platform_paid,
    coalesce(l.lines_open, 0) as lines_open, coalesce(l.lines_standing, 0) as lines_standing,
    coalesce(l.lines_asked, 0) as lines_asked, coalesce(l.lines_bought, 0) as lines_bought,
    coalesce(l.requests_asked, 0) as requests_asked, coalesce(l.products_asked, 0) as products_asked,
    c.key_account,
    (coalesce(c.relationship_stage, '') = 'Excluded' or coalesce(c.buyer_workstream_status, '') = 'Excluded') as excluded,
    (c.account_state = 'archived') as archived,
    exists (select 1 from crm_people pe where pe.company_id = c.id
            and (coalesce(pe.email, '') <> '' or coalesce(pe.phone, '') <> '')) as has_contact,
    (coalesce(c.country, '') <> '') as has_location
  from crm_companies c
  left join deals d on d.company_id = c.id
  left join lines l on l.company_id = c.id
), tiered as (
  select f.*,
    case when f.deals_paid > 0 or f.platform_paid then 'D1'
         when f.excluded or f.archived then null
         when f.has_contact and f.has_location
              and (f.key_account or f.deals_signed > 0 or f.lines_bought > 0 or f.lines_standing > 0) then 'D2'
         -- a bare ask from someone we cannot contact proves nothing, so lines need a contact to give D3
         when f.key_account or f.deals_signed > 0 or f.lines_bought > 0 or (f.lines_asked > 0 and f.has_contact) then 'D3'
    end as evidence_tier
  from facts f
)
select t.*,
  case when t.evidence_tier is null then null
       when t.deals_paid > 0 then 'Paid deal on record (' || t.deals_paid || ')'
       when t.platform_paid then 'Paid marketplace deal (customer note)'
       else concat_ws('; ',
              case when t.key_account then 'Key account' end,
              case when t.deals_signed > 0 then 'Signed deal, not yet paid (' || t.deals_signed || ')' end,
              case when t.lines_bought > 0 then 'Line filled, no deal on record' end,
              case when t.lines_standing > 0 then 'Standing demand (' || t.lines_standing || ')'
                   when t.products_asked > 0 and t.has_contact then
                     'Asked us ' || t.requests_asked || case when t.requests_asked = 1 then ' time, ' else ' times, ' end
                     || t.products_asked || case when t.products_asked = 1 then ' product' else ' products' end end)
  end as evidence_reason
from tiered t;
-- rule:end

commit;
