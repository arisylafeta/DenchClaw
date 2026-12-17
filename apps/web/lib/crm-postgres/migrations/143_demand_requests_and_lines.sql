-- Demand v2, phase 2 (add and fill): every real ask is a request with one or more product lines, kept forever.
-- Plan: "CRM buyer and demand data: architecture plan", agreed by Alex and Ari on 17 Dec 2026.
--
-- Additive only. No column is renamed or dropped, and no existing value is changed: status, closed_reason, lane, spec
-- and context keep their meaning, so every reader written before this migration keeps working until it is switched
-- (phase 3). Old columns go in phase 4, after a fresh backup and two quiet weeks.
--
-- crm_demand_requests   one per email, call or form submission: buyer, total quantity, batch and price rules,
--                       needed by, channel and evidence, owner, and the request it follows. Ref is a W- code from
--                       the same space as line refs.
-- crm_bulk_listings     product lines stay here (kind demand), where offers, matches, threads and activity hang.
--                       New line fields: request_id and line_no; demand_status (open, filled, not_filled,
--                       archived) with a reason from a fixed list; repeat (standing demand) with the buyer's words;
--                       last_confirmed_on; catalogue product, product family, generation, powertrain; kWh of one
--                       unit when the line states it; structured quantity and who gave it; substitutes. The product itself stays in spec (makes, models,
--                       part_numbers, kwh, formats, chemistries) and the price ceiling in spec (max_price,
--                       price_currency, price_unit), which now also takes module and system, plus price_terms
--                       (delivered or ex_works) and price_destination.
-- crm_product_catalogue one shared product list that intake and matching both read, filled from model_aliases.json.
-- crm_companies         persona (7 + other) and where it came from, what_they_do, account_state (prospect, active,
--                       archived). Owner may now be Sean.
-- demand_v              one row per demand line with its request, size, value, fills and progress.
-- company_summary_v     the company strip: persona, buys, open requests, repeat lines, deals, last contact.
--
-- Until intake writes requests itself (phase 3), a trigger keeps the shape whole: a new demand row without a
-- request gets a one-line request, and demand_status follows status and closed_reason unless it is set directly.
--
-- Apply only after a current backup and explicit approval, outside the 08:00 importer window. lock_timeout gives up
-- after 3 seconds instead of queueing readers behind an importer transaction; re-run it when it fails on the timeout.
-- Then run scripts/rebattery/demand_v2_backfill.py (preview first).
begin;
set local lock_timeout = '3s';

-- Requests ----------------------------------------------------------------------------------------------------------

create table if not exists crm_demand_requests (
  id text primary key default ('req_' || substr(md5(gen_random_uuid()::text), 1, 12)),
  ref text not null,
  company_id text references crm_companies(id) on delete set null,
  person_id text references crm_people(id) on delete set null,
  total_quantity text,
  batch_rule text,
  price_rule text,
  needed_by date,
  conditions text,
  channel text,
  channel_detail text,
  evidence_url text,
  evidence_quote text,
  owner text,
  follows_request_id text references crm_demand_requests(id) on delete set null,
  asked_on date,
  made_from_listing_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint crm_demand_requests_owner_check check (owner is null or owner in ('Alex', 'Ari', 'Sean')),
  constraint crm_demand_requests_channel_check check (channel is null or channel in (
    'website_form', 'typeform', 'email', 'call', 'whatsapp', 'marketplace', 'event', 'referral', 'outbound',
    'meeting_notes', 'research', 'import', 'manual')),
  constraint crm_demand_requests_follows_check check (follows_request_id is distinct from id)
);
create unique index if not exists crm_demand_requests_ref_key on crm_demand_requests (ref);
create index if not exists crm_demand_requests_company_idx on crm_demand_requests (company_id);
create index if not exists crm_demand_requests_person_idx on crm_demand_requests (person_id);
create unique index if not exists crm_demand_requests_made_from_key on crm_demand_requests (made_from_listing_id)
  where made_from_listing_id is not null;

-- A W- code unused by any line or request. Same length rule as demand_ref_new (migration 142).
create or replace function demand_request_ref_new() returns text language plpgsql volatile as $$
declare candidate text; tries int := 0;
begin
  loop
    tries := tries + 1;
    candidate := 'W-' || substr(md5(gen_random_uuid()::text), 1, case when tries > 20 then 6 else 4 end);
    exit when not exists (select 1 from crm_bulk_listings where ref = candidate)
          and not exists (select 1 from crm_demand_requests where ref = candidate);
  end loop;
  return candidate;
end $$;

-- Line codes now also skip request codes, so a W- code names one request or one line, never two different things.
-- (A migrated request takes its first line's code: that pair is the same ask.)
create or replace function demand_ref_new() returns text language plpgsql volatile as $$
declare candidate text; tries int := 0;
begin
  loop
    tries := tries + 1;
    candidate := 'W-' || substr(md5(gen_random_uuid()::text), 1, case when tries > 20 then 6 else 4 end);
    exit when not exists (select 1 from crm_bulk_listings where ref = candidate)
          and not exists (select 1 from crm_demand_requests where ref = candidate);
  end loop;
  return candidate;
end $$;

-- Lines -------------------------------------------------------------------------------------------------------------

alter table crm_bulk_listings add column if not exists request_id text references crm_demand_requests(id) on delete set null;
alter table crm_bulk_listings add column if not exists line_no integer;
alter table crm_bulk_listings add column if not exists demand_status text;
alter table crm_bulk_listings add column if not exists demand_status_reason text;
alter table crm_bulk_listings add column if not exists filled_short boolean not null default false;
alter table crm_bulk_listings add column if not exists duplicate_of text references crm_bulk_listings(id) on delete set null;
alter table crm_bulk_listings add column if not exists repeat boolean not null default false;
alter table crm_bulk_listings add column if not exists repeat_quote text;
alter table crm_bulk_listings add column if not exists repeat_confirmed_on date;
alter table crm_bulk_listings add column if not exists repeat_confirmed_by text;
alter table crm_bulk_listings add column if not exists last_confirmed_on date;
alter table crm_bulk_listings add column if not exists catalogue_id text;
alter table crm_bulk_listings add column if not exists product_family text;
alter table crm_bulk_listings add column if not exists generation text;
alter table crm_bulk_listings add column if not exists powertrain text;
alter table crm_bulk_listings add column if not exists unit_kwh numeric;
alter table crm_bulk_listings add column if not exists qty_min numeric;
alter table crm_bulk_listings add column if not exists qty_max numeric;
alter table crm_bulk_listings add column if not exists qty_unit text;
alter table crm_bulk_listings add column if not exists qty_source text;
alter table crm_bulk_listings add column if not exists part_lot_ok boolean;
alter table crm_bulk_listings add column if not exists substitutes text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_demand_status_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_demand_status_check check (
      demand_status is null or demand_status in ('open', 'filled', 'not_filled', 'archived'));
  end if;
  -- Not filled: the plan's fixed list, plus lapsed and not_a_fit for rows closed before 17 Dec without one.
  -- Archived: rows that were never demand, kept but never shown.
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_demand_status_reason_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_demand_status_reason_check check (
      (demand_status is distinct from 'not_filled' or demand_status_reason is not null and demand_status_reason in (
        'no_supply', 'price_gap', 'bought_elsewhere', 'lost_to_our_buyer', 'spec_changed', 'no_reply',
        'no_longer_needed', 'stopped_buying', 'lapsed', 'not_a_fit'))
      and (demand_status is distinct from 'archived' or demand_status_reason is not null and demand_status_reason in (
        'research', 'offer_reply', 'duplicate', 'moved_to_profile', 'recycling', 'supply', 'not_demand', 'other'))
      and (demand_status not in ('open', 'filled') or demand_status_reason is null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_duplicate_of_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_duplicate_of_check check (
      duplicate_of is null or (duplicate_of <> id and demand_status = 'archived' and demand_status_reason = 'duplicate'));
  end if;
  -- Repeat needs the buyer's words.
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_repeat_quote_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_repeat_quote_check check (
      not repeat or nullif(btrim(coalesce(repeat_quote, '')), '') is not null);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_unit_kwh_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_unit_kwh_check check (unit_kwh is null or unit_kwh > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_powertrain_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_powertrain_check check (
      powertrain is null or powertrain in ('ev', 'phev', 'hybrid'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_qty_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_qty_check check (
      (qty_unit is null or qty_unit in ('packs', 'modules', 'cells', 'kWh', 'MWh', 'systems', 'tonnes'))
      and (qty_source is null or qty_source in ('buyer', 'us'))
      and (qty_min is null or qty_min > 0) and (qty_max is null or qty_max > 0)
      and (qty_min is null or qty_max is null or qty_min <= qty_max)
      and ((qty_min is null and qty_max is null) or qty_unit is not null));
  end if;
end $$;

-- The price ceiling stays in spec; module and system join kWh, pack and cell, and the basis and destination are new.
alter table crm_bulk_listings drop constraint if exists crm_bulk_listings_demand_price_check;
alter table crm_bulk_listings add constraint crm_bulk_listings_demand_price_check check (
  kind <> 'demand' or (
    ((spec->>'max_price') is null) = ((spec->>'price_currency') is null)
    and ((spec->>'max_price') is null) = ((spec->>'price_unit') is null)
    and ((spec->>'max_price') is null or (spec->>'max_price')::numeric > 0)
    and ((spec->>'price_currency') is null or (spec->>'price_currency') in ('EUR', 'USD', 'GBP'))
    and ((spec->>'price_unit') is null or (spec->>'price_unit') in ('kWh', 'pack', 'module', 'cell', 'system'))
    and ((spec->>'price_terms') is null or (spec->>'price_terms') in ('delivered', 'ex_works'))));

-- Buyer wants copy the price unit from their demand line, so they take the same units.
alter table buyer_interest drop constraint if exists buyer_interest_price_unit_check;
alter table buyer_interest add constraint buyer_interest_price_unit_check check (
  price_unit is null or price_unit in ('kWh', 'pack', 'module', 'cell', 'system'));

create index if not exists crm_bulk_listings_request_idx on crm_bulk_listings (request_id) where request_id is not null;
create index if not exists crm_bulk_listings_demand_status_idx on crm_bulk_listings (demand_status) where kind = 'demand';

-- The v2 status a legacy status and closed reason stand for. Rows closed before 17 Dec as expired had no outcome
-- recorded, so they read as Not filled (lapsed).
create or replace function demand_status_from_legacy(legacy_status text, legacy_reason text, out status text, out reason text)
language sql immutable as $$
  select case
      when legacy_status in ('open', 'qualifying') then 'open'
      when legacy_reason in ('bought_from_us', 'became_trade', 'sold') then 'filled'
      when legacy_reason in ('expired', 'gone', 'no_longer_needed', 'bought_elsewhere', 'not_a_fit') then 'not_filled'
      else 'archived' end,
    case
      when legacy_status in ('open', 'qualifying') then null
      when legacy_reason in ('bought_from_us', 'became_trade', 'sold') then null
      when legacy_reason in ('expired', 'gone') then 'lapsed'
      when legacy_reason in ('no_longer_needed', 'bought_elsewhere', 'not_a_fit') then legacy_reason
      when legacy_reason = 'research_profile' then 'research'
      when legacy_reason in ('offer_reply', 'duplicate', 'moved_to_profile', 'recycling', 'supply', 'not_demand') then legacy_reason
      else 'other' end
$$;

-- Keeps every demand row a line of a request until intake writes requests itself (phase 3):
--   insert without a request: a one-line request is made from the row (buyer, owner, channel, evidence, asked on);
--   demand_status follows status and closed_reason, unless the writer sets demand_status or its reason in the same
--   statement.
create or replace function crm_bulk_listings_demand_v2() returns trigger language plpgsql as $$
declare legacy record; new_request text; request_ref text;
begin
  if NEW.kind <> 'demand' then return NEW; end if;
  if TG_OP = 'INSERT' or OLD.kind is distinct from 'demand' then
    -- crm_bulk_demand writes with "on conflict (id) do nothing": a row that already exists gets nothing made here
    if TG_OP = 'INSERT' and exists (select 1 from crm_bulk_listings where id = NEW.id) then return NEW; end if;
    if NEW.demand_status is null then
      legacy := demand_status_from_legacy(NEW.status, NEW.closed_reason);
      NEW.demand_status := legacy.status; NEW.demand_status_reason := legacy.reason;
    end if;
    if NEW.last_confirmed_on is null then
      -- the buyer's own dates only: asked, confirmed, last answered
      NEW.last_confirmed_on := greatest(NEW.observed_on,
        case when NEW.spec->>'confirmed_on' ~ '^\d{4}-\d{2}-\d{2}$' then (NEW.spec->>'confirmed_on')::date end,
        case when NEW.context->>'latest_buyer_response_on' ~ '^\d{4}-\d{2}-\d{2}' then left(NEW.context->>'latest_buyer_response_on', 10)::date end);
    end if;
    if NEW.request_id is null then
      -- the request takes the line's code unless another request already holds it
      request_ref := case when NEW.ref is not null and not exists (select 1 from crm_demand_requests where ref = NEW.ref)
                          then NEW.ref else demand_request_ref_new() end;
      insert into crm_demand_requests (ref, company_id, person_id, owner, channel, channel_detail, evidence_url,
                                       evidence_quote, asked_on, needed_by, made_from_listing_id)
      values (request_ref, NEW.company_id, NEW.person_id,
              case when NEW.context->>'owner' in ('Alex', 'Ari', 'Sean') then NEW.context->>'owner' end,
              demand_channel_from_source(NEW.source_kind, NEW.source_label), NEW.source_label, NEW.source_url,
              NEW.source_quote, NEW.observed_on,
              case when NEW.spec->>'needed_by' ~ '^\d{4}-\d{2}-\d{2}$' then (NEW.spec->>'needed_by')::date end, NEW.id)
      -- a row deleted and written again under the same id keeps its request
      on conflict (made_from_listing_id) where made_from_listing_id is not null do update set updated_at = now()
      returning id into new_request;
      NEW.request_id := new_request; NEW.line_no := coalesce(NEW.line_no, 1);
    end if;
  elsif (OLD.status is distinct from NEW.status or OLD.closed_reason is distinct from NEW.closed_reason)
        and OLD.demand_status is not distinct from NEW.demand_status
        and OLD.demand_status_reason is not distinct from NEW.demand_status_reason then
    legacy := demand_status_from_legacy(NEW.status, NEW.closed_reason);
    NEW.demand_status := legacy.status; NEW.demand_status_reason := legacy.reason;
  end if;
  -- only an archived duplicate points at the line it duplicates; reopening it drops the pointer
  if NEW.demand_status_reason is distinct from 'duplicate' then NEW.duplicate_of := null; end if;
  return NEW;
end $$;

-- The channel a legacy source kind and label stand for.
create or replace function demand_channel_from_source(source_kind text, source_label text) returns text
language sql immutable as $$
  select case
    when source_kind = 'research' then 'research'
    when source_kind = 'auction' or coalesce(source_label, '') ~* 'marketplace|saved search' then 'marketplace'
    when coalesce(source_label, '') ~* 'typeform' then 'typeform'
    when source_kind in ('survey', 'jules') or coalesce(source_label, '') ~* 'formbricks|sourcing request' then 'website_form'
    when source_kind = 'whatsapp' or coalesce(source_label, '') ~* 'whatsapp' then 'whatsapp'
    when source_kind = 'call' or coalesce(source_label, '') ~* '\mcall' then 'call'
    when source_kind = 'email' or coalesce(source_label, '') ~* 'email|gmail' then 'email'
    when source_kind = 'manual' then 'manual'
    when source_kind = 'import' then 'import'
  end
$$;

-- A request goes with its last line. While other lines remain it stays, and no longer names the deleted row.
create or replace function crm_bulk_listings_demand_v2_delete() returns trigger language plpgsql as $$
begin
  if OLD.request_id is not null then
    if exists (select 1 from crm_bulk_listings where request_id = OLD.request_id and id <> OLD.id) then
      update crm_demand_requests set made_from_listing_id = null where id = OLD.request_id and made_from_listing_id = OLD.id;
    else
      delete from crm_demand_requests where id = OLD.request_id;
    end if;
  end if;
  return OLD;
end $$;

drop trigger if exists crm_bulk_listings_demand_v2_delete on crm_bulk_listings;
create trigger crm_bulk_listings_demand_v2_delete after delete on crm_bulk_listings
  for each row when (OLD.kind = 'demand') execute function crm_bulk_listings_demand_v2_delete();

-- Named to run after crm_bulk_listings_demand_ref (before-triggers run in name order), so the line's W- code exists.
drop trigger if exists crm_bulk_listings_demand_v2 on crm_bulk_listings;
create trigger crm_bulk_listings_demand_v2 before insert or update on crm_bulk_listings
  for each row execute function crm_bulk_listings_demand_v2();

-- Product catalogue -------------------------------------------------------------------------------------------------

create table if not exists crm_product_catalogue (
  id text primary key,
  make text not null,
  model_slug text,
  name text not null,
  aliases text[] not null default '{}',
  format text not null default 'pack',
  kwh numeric,
  generation text,
  platform text,
  powertrain text,
  chemistry text,
  part_number_prefixes text[] not null default '{}',
  holds text,
  notes text,
  source text not null default 'person',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint crm_product_catalogue_format_check check (format in ('pack', 'module', 'cell', 'system')),
  constraint crm_product_catalogue_powertrain_check check (powertrain is null or powertrain in ('ev', 'phev', 'hybrid')),
  constraint crm_product_catalogue_kwh_check check (kwh is null or kwh > 0)
);
create index if not exists crm_product_catalogue_model_idx on crm_product_catalogue (make, model_slug);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_catalogue_id_fkey') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_catalogue_id_fkey
      foreign key (catalogue_id) references crm_product_catalogue(id) on delete set null;
  end if;
end $$;

-- Companies ---------------------------------------------------------------------------------------------------------

alter table crm_companies add column if not exists persona text;
alter table crm_companies add column if not exists persona_source text;
alter table crm_companies add column if not exists what_they_do text[] not null default '{}';
alter table crm_companies add column if not exists account_state text not null default 'active';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_companies_persona_check') then
    alter table crm_companies add constraint crm_companies_persona_check check (persona is null or persona in (
      'ev_conversion', 'repair_refurb', 'module_harvesting', 'second_life_storage', 'pack_builder',
      'large_scale_storage', 'trader', 'other'));
  end if;
  -- migrated: filled from buyer_category and segment, waiting for a person; agent: proposed by research; person: confirmed.
  if not exists (select 1 from pg_constraint where conname = 'crm_companies_persona_source_check') then
    alter table crm_companies add constraint crm_companies_persona_source_check check (
      (persona is null) = (persona_source is null) and (persona_source is null or persona_source in ('migrated', 'agent', 'person')));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'crm_companies_what_they_do_check') then
    alter table crm_companies add constraint crm_companies_what_they_do_check check (what_they_do <@ array[
      'repairs_ev_packs', 'repairs_hybrid_packs', 'replaces_modules', 'replaces_cells', 'builds_packs_from_cells',
      'sells_loose_cells', 'sells_finished_batteries', 'integrates_storage', 'converts_vehicles', 'recycles',
      'trades_used_batteries', 'manufactures_batteries']::text[]);
  end if;
  -- prospect: researched, no conversation yet, kept off lists and matching; archived: kept, never shown.
  if not exists (select 1 from pg_constraint where conname = 'crm_companies_account_state_check') then
    alter table crm_companies add constraint crm_companies_account_state_check check (
      account_state in ('prospect', 'active', 'archived'));
  end if;
end $$;

alter table crm_companies drop constraint if exists crm_companies_buyer_owner_check;
alter table crm_companies add constraint crm_companies_buyer_owner_check check (buyer_owner = any (array['Alex', 'Ari', 'Sean']));

-- Views -------------------------------------------------------------------------------------------------------------

-- FX for size only (EUR 20k rule), the rates the 17 Dec review used. Not for invoices or quotes.
create or replace function demand_eur(amount numeric, currency text) returns numeric language sql immutable as $$
  select amount * case upper(coalesce(currency, 'EUR')) when 'EUR' then 1 when 'GBP' then 1.15 when 'USD' then 0.86 end
$$;

-- Views are read-only shapes; dropped and made again so a re-run can change their columns.
-- A paid deal's quantity in the line's own unit, or null when it cannot be told: an offer's terms.quantity is counted
-- in terms.unit (its price unit: kWh, pack, module, cell, system), a line's quantity in qty_unit. kWh and MWh convert;
-- a count converts to kWh only through the kWh of one unit of that same count (unit_kwh with its unit).
create or replace function demand_offer_qty(terms jsonb, line_unit text, unit_kwh numeric, kwh_unit text)
returns numeric language sql immutable as $$
  with o as (
    select case when terms->>'quantity' ~ '^[0-9]+(\.[0-9]+)?$' then (terms->>'quantity')::numeric end as q,
      case lower(coalesce(terms->>'unit', ''))
        when 'kwh' then 'kWh' when 'mwh' then 'MWh'
        when 'pack' then 'packs' when 'packs' then 'packs' when 'module' then 'modules' when 'modules' then 'modules'
        when 'cell' then 'cells' when 'cells' then 'cells' when 'system' then 'systems' when 'systems' then 'systems'
      end as u)
  select case
    when q is null or u is null or line_unit is null then null
    when u = line_unit then q
    when u in ('kWh', 'MWh') and line_unit in ('kWh', 'MWh') then
      q * (case u when 'MWh' then 1000 else 1 end) / (case line_unit when 'MWh' then 1000 else 1 end)
    when unit_kwh > 0 and u = kwh_unit and line_unit in ('kWh', 'MWh') then
      q * unit_kwh / (case line_unit when 'MWh' then 1000 else 1 end)
    when unit_kwh > 0 and line_unit = kwh_unit and u in ('kWh', 'MWh') then
      q * (case u when 'MWh' then 1000 else 1 end) / unit_kwh
  end from o
$$;

-- What has been paid against one demand line: the deals (counterparty offers paid or complete that name the line on
-- either side) and their quantity in the line's unit, counting only quantities that convert.
create or replace function demand_line_paid(p_line text, out paid_qty numeric, out deals_paid int)
language sql stable as $$
  select sum(demand_offer_qty(o.terms, l.qty_unit,
           coalesce(c.kwh, l.unit_kwh),
           case when c.kwh is not null then c.format || 's'
                when l.qty_unit in ('packs', 'modules', 'cells', 'systems') then l.qty_unit end)),
         count(o.id)::int
  from crm_bulk_listings l
  left join crm_product_catalogue c on c.id = l.catalogue_id
  join crm_bulk_offers o on o.role = 'counterparty' and o.stage in ('paid', 'complete')
    and l.id in (o.bulk_listing_id, o.counterpart_id)
  where l.id = p_line
$$;

drop view if exists demand_v;
create view demand_v as
with lines as (
  select l.*,
    r.ref as request_ref, r.owner as request_owner, r.channel, r.total_quantity, r.batch_rule, r.price_rule,
    r.follows_request_id,
    c.format as catalogue_format, c.kwh as catalogue_kwh,
    -- a pack line may also carry its pack kWh in spec (kwh, or kwh_min = kwh_max)
    case when l.spec->>'kwh' ~ '^[0-9]+(\.[0-9]+)?$' then (l.spec->>'kwh')::numeric
         when l.spec->>'kwh_min' ~ '^[0-9]+(\.[0-9]+)?$' and l.spec->>'kwh_min' = l.spec->>'kwh_max'
           then (l.spec->>'kwh_min')::numeric end as spec_pack_kwh,
    nullif(l.spec->>'max_price', '')::numeric as price_ceiling,
    -- the buyer's quantity only; a floor we set ourselves does not size a line
    case when coalesce(l.qty_source, 'buyer') = 'buyer' then coalesce(l.qty_max, l.qty_min) end as buyer_qty
  from crm_bulk_listings l
  left join crm_demand_requests r on r.id = l.request_id
  left join crm_product_catalogue c on c.id = l.catalogue_id
  where l.kind = 'demand'
), sized as (
  select lines.*,
    -- kWh of one unit: the catalogue product's when it is that unit, else the line's own figure
    case qty_unit
      when 'kWh' then buyer_qty
      when 'MWh' then buyer_qty * 1000
      when 'packs' then buyer_qty * coalesce(case when catalogue_format = 'pack' then catalogue_kwh end, unit_kwh, spec_pack_kwh)
      when 'modules' then buyer_qty * coalesce(case when catalogue_format = 'module' then catalogue_kwh end, unit_kwh)
      when 'cells' then buyer_qty * coalesce(case when catalogue_format = 'cell' then catalogue_kwh end, unit_kwh)
      when 'systems' then buyer_qty * coalesce(case when catalogue_format = 'system' then catalogue_kwh end, unit_kwh)
    end as est_kwh
  from lines
), valued as (
  select sized.*,
    demand_eur(price_ceiling * case spec->>'price_unit'
      when 'kWh' then est_kwh
      when 'pack' then case when qty_unit = 'packs' then buyer_qty end
      when 'module' then case when qty_unit = 'modules' then buyer_qty end
      when 'cell' then case when qty_unit = 'cells' then buyer_qty end
      when 'system' then case when qty_unit = 'systems' then buyer_qty end
    end, spec->>'price_currency') as est_value_eur
  from sized
), offered as (
  select m.demand_id as line_id, max(m.last_seen)::date as last_offered_on
  from crm_demand_matches m where m.status in ('offered', 'declined', 'bought') group by 1
)
select v.id, v.ref, v.request_id, v.request_ref, v.line_no, v.follows_request_id,
  v.company_id, v.person_id, coalesce(co.name, v.party) as buyer, v.email,
  coalesce(v.request_owner, nullif(v.context->>'owner', '')) as owner,
  v.channel, v.source_label, v.source_url, v.source_quote,
  v.summary, v.total_quantity, v.batch_rule, v.price_rule,
  v.catalogue_id, v.product_family, v.generation, v.powertrain,
  v.spec->'makes' as makes, coalesce(v.spec->'models', to_jsonb(v.spec->>'model')) as models,
  v.spec->'part_numbers' as part_numbers, v.spec->'formats' as formats, v.spec->'chemistries' as chemistries,
  v.spec->>'kwh_min' as kwh_min, v.spec->>'kwh_max' as kwh_max, v.spec->>'min_soh' as min_soh,
  v.quantity as quantity_text, v.qty_min, v.qty_max, v.qty_unit, v.qty_source, v.part_lot_ok,
  v.price_ceiling, v.spec->>'price_currency' as price_currency, v.spec->>'price_unit' as price_unit,
  v.spec->>'price_terms' as price_terms, v.spec->>'price_destination' as price_destination,
  v.substitutes, v.spec->>'volume' as volume_per_month, v.spec->>'volume_unit' as volume_unit,
  v.observed_on as asked_on, v.last_confirmed_on, o.last_offered_on,
  v.repeat, v.repeat_quote, v.repeat_confirmed_on,
  -- standing demand: Repeat, or a standing ask not yet reviewed for Repeat. Never closed by a deal or by age.
  (v.repeat or coalesce(v.spec->>'intent', '') = 'standing') as standing,
  v.demand_status, v.demand_status_reason, v.filled_short, v.duplicate_of,
  v.unit_kwh, v.est_kwh, round(v.est_value_eur, 0) as est_value_eur,
  case when v.est_kwh >= 400 or v.est_value_eur >= 20000 then 'bulk'
       -- small only when the kWh is known, and the value is known too or there is no price to value
       when v.est_kwh is not null and (v.est_value_eur is not null or v.price_ceiling is null) then 'small'
       -- one pack: no pack holds 400 kWh
       when v.qty_unit = 'packs' and v.buyer_qty <= 1 and v.price_ceiling is null then 'small'
       else 'unknown' end as size,
  f.paid_qty as filled_qty, coalesce(f.deals_paid, 0) as deals_paid,
  case when v.buyer_qty is not null and f.paid_qty is not null then greatest(v.buyer_qty - f.paid_qty, 0) end as remaining_qty,
  bulk_listing_stage(v.id) as progress,
  v.status as legacy_status, v.closed_reason as legacy_closed_reason, v.lane as legacy_lane,
  v.created_at, v.updated_at
from valued v
left join crm_companies co on co.id = v.company_id
left join lateral demand_line_paid(v.id) f on true
left join offered o on o.line_id = v.id;

drop view if exists company_summary_v;
create view company_summary_v as
with lines as (
  select company_id,
    count(distinct l.id) filter (where demand_status = 'open') as open_lines,
    count(distinct request_id) filter (where demand_status = 'open') as open_requests,
    count(distinct l.id) filter (where demand_status = 'open' and repeat) as repeat_lines,
    array_remove(array_agg(distinct f.value) filter (where demand_status in ('open', 'filled')), null) as line_formats
  from crm_bulk_listings l
  left join lateral jsonb_array_elements_text(case when jsonb_typeof(l.spec->'formats') = 'array' then l.spec->'formats' end) f(value) on true
  where l.kind = 'demand' and l.company_id is not null
  group by company_id
), deals as (
  select o.company_id, count(*) as deals_paid
  from crm_bulk_offers o
  where o.role = 'counterparty' and o.stage in ('paid', 'complete') and o.company_id is not null
  group by 1
)
select c.id, c.name, c.country, c.account_state, c.roles as types, c.persona, c.persona_source, c.what_they_do,
  (select array_agg(distinct lower(x) order by lower(x)) from unnest(coalesce(l.line_formats, '{}')) x) as buys,
  c.key_account, c.buyer_owner as owner, c.buyer_main_contact_id as main_contact_id,
  c.outreach_tier as d_tier, c.outreach_tier_reason as d_tier_reason,
  c.source, c.source_detail, c.buyer_can_receive_waste as can_receive_waste,
  c.buyer_workstream_status, c.buyer_exclusion_reason,
  -- last_heard_from_on and the deal values are kept on the live CRM outside these migrations; read them through jsonb
  -- so the view also builds on a database without them
  (to_jsonb(c)->>'last_heard_from_on')::date as last_contact_on,
  case when c.outreach_tier = 'D1' or c.key_account then (to_jsonb(c)->>'last_heard_from_on')::date + 21 end as next_check_in_on,
  coalesce(l.open_requests, 0) as open_requests, coalesce(l.open_lines, 0) as open_lines,
  coalesce(l.repeat_lines, 0) as repeat_lines,
  coalesce(d.deals_paid, 0) as deals_paid,
  (to_jsonb(c)->>'deal_value_eur')::numeric as deal_value_eur, (to_jsonb(c)->>'deal_value_gbp')::numeric as deal_value_gbp
from crm_companies c
left join lines l on l.company_id = c.id
left join deals d on d.company_id = c.id;

commit;
