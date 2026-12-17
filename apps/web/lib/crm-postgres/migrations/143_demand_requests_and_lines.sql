-- Demand v2, phase 2 (add and fill): every real ask is a request with one or more product lines, kept forever.
-- Plan: "CRM buyer and demand data: architecture plan", agreed by Alex and Ari on 17 Dec 2026.
--
-- Additive only. No column is renamed or dropped, and no existing value is changed: status, closed_reason, lane, spec
-- and context keep their meaning, so every reader written before this migration keeps working until it is switched
-- (phase 3). Old columns go in phase 4, after a fresh backup and two quiet weeks.
--
-- crm_demand_requests   one per email, call or form submission: buyer, total quantity, batch and price rules,
--                       needed by, channel and evidence, owner, and the request it follows. Ref is a W- code from
--                       the same space as line refs. Basis says where the ask comes from: stated (the buyer told us),
--                       researched (we found it: needs evidence_url) or inferred (we reasoned it: evidence_quote holds
--                       the reasoning). Only stated demand is open work; lines under the other two are archived.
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
-- demand_v              one row per demand line with its request, source (basis, channel, evidence, a short label),
--                       size, value, fills and progress.
-- company_summary_v     the company strip: persona, buys, open requests, repeat lines, deals, last contact.
--
-- Until intake writes requests itself (phase 3), a trigger keeps the shape whole: a new demand row without a
-- request gets a one-line request, and demand_status follows status and closed_reason unless it is set directly.
--
-- Apply only after a current backup and explicit approval, outside the 08:00 importer window. Every table it alters
-- is locked first, in one fixed order, so lock_timeout (3 seconds) covers all the waiting and no importer can hold one
-- table while this migration holds another: it gives up cleanly instead of queueing readers or deadlocking. Re-run it
-- when it fails on the timeout. Then run scripts/rebattery/demand_v2_backfill.py (preview first).
begin;
set local lock_timeout = '3s';

-- crm_people and crm_companies are only referenced (a foreign key from the new request table), but creating it still
-- takes a lock on them. Alphabetical order; do not reorder.
lock table buyer_interest, crm_bulk_listings, crm_companies, crm_people in access exclusive mode;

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

-- Where an ask comes from. stated: the buyer told us (email, form, call, WhatsApp, meeting). researched: we found it
-- (a news article, their website, a listing). inferred: we reasoned it from other facts. A person or an agent can set
-- it; this is the default from the channel.
create or replace function demand_basis_for_channel(channel text) returns text language sql immutable as $$
  select case when channel = 'research' then 'researched' else 'stated' end
$$;

-- The default basis of a request made for a demand line: the channel's, except that a line whose spec calls itself an
-- estimate (spec.basis = 'estimated') is researched. The one rule for the line trigger, the backfill and intake.
create or replace function demand_basis_for_line(channel text, spec jsonb) returns text language sql immutable as $$
  select case when spec->>'basis' = 'estimated' then 'researched' else demand_basis_for_channel(channel) end
$$;

-- Safe date from a free-text field of spec or context ("2026-12-01", or a timestamp starting with that): null when it
-- is not a date, so one bad value never aborts a write or the backfill.
create or replace function demand_date(value text) returns date language plpgsql immutable as $$
begin
  if value ~ '^\d{4}-\d{2}-\d{2}($|[T ])' then return left(value, 10)::date; end if;
  return null;
exception when others then return null;  -- a well-formed but impossible date such as 2026-13-45
end $$;

-- The buyer's own dates only: when they asked, when they confirmed, when they last answered.
create or replace function demand_last_confirmed(observed_on date, spec jsonb, context jsonb) returns date
language sql immutable as $$
  select greatest(observed_on, demand_date(spec->>'confirmed_on'), demand_date(context->>'latest_buyer_response_on'))
$$;

alter table crm_demand_requests add column if not exists basis text;
alter table crm_demand_requests add column if not exists evidence_checked_on date;  -- when a researched source was last checked
update crm_demand_requests set basis = demand_basis_for_channel(channel) where basis is null;
alter table crm_demand_requests alter column basis set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_demand_requests_basis_check') then
    alter table crm_demand_requests add constraint crm_demand_requests_basis_check check (
      basis in ('stated', 'researched', 'inferred'));
  end if;
end $$;

-- A new request names its evidence: researched needs a source link, inferred needs the reasoning. This is an
-- insert-only trigger, not a check constraint: a NOT VALID constraint is still checked on every update, so the 430
-- legacy research requests (many with no link) would make every later edit of them fail. Only a request written
-- directly is held to the rule. A request made for a line (made_from_listing_id set, by the line trigger or the
-- backfill) is not blocked: a legacy writer that leaves out source_url must not lose its whole insert, and the line
-- is archived as research anyway. The backfill's no_evidence hand-check list shows it.
create or replace function crm_demand_requests_new() returns trigger language plpgsql as $$
begin
  NEW.basis := coalesce(NEW.basis, demand_basis_for_channel(NEW.channel));
  if (NEW.basis = 'researched' and nullif(btrim(coalesce(NEW.evidence_url, '')), '') is null)
     or (NEW.basis = 'inferred' and nullif(btrim(coalesce(NEW.evidence_quote, '')), '') is null) then
    if NEW.made_from_listing_id is null then
      raise exception 'a % demand request needs %', NEW.basis,
        case NEW.basis when 'researched' then 'evidence_url (the page it was found on)' else 'evidence_quote (the reasoning)' end
        using errcode = 'check_violation';
    end if;
  end if;
  return NEW;
end $$;

drop trigger if exists crm_demand_requests_new on crm_demand_requests;
create trigger crm_demand_requests_new before insert on crm_demand_requests
  for each row execute function crm_demand_requests_new();

-- One W- code function: line and request codes come from the same space. (An earlier draft had a twin,
-- demand_request_ref_new; dropped so there is one rule.) Skips request codes, so a W- code names one request or one
-- line, never two different things. A migrated request takes its first line's code: that pair is the same ask.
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
drop function if exists demand_request_ref_new();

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

-- THE buyer's last word on a line, and the one re-confirm rule. Every reader (demand_v, the wants sync's last_seen, the
-- supply matches, the Monday digest, the screens) takes the date and the "due" flag from here, never from its own
-- expression. The date is the latest of: the line's first date (falls back to its creation date), the spec's and
-- context's confirmation dates, the stored last_confirmed_on (set on insert and by a paid deal) and a repeat
-- confirmation. It is never null, so "no last word" cannot happen: a line with no buyer date counts from when it was made.
create or replace function demand_last_word(l crm_bulk_listings) returns date language sql stable as $$
  select greatest(coalesce(l.observed_on, l.created_at::date, current_date),
    demand_last_confirmed(l.observed_on, l.spec, l.context), l.last_confirmed_on, l.repeat_confirmed_on)
$$;

-- How long a standing buyer's word stays fresh. Plan decision 6: 3 months, asked per buyer, not per line.
create or replace function demand_reconfirm_after() returns interval language sql immutable as $$
  select interval '3 months'
$$;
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
      -- moved_to_lot is the older name of offer_reply: the app labels both "Offer reply" and hides it from history
      when legacy_reason = 'moved_to_lot' then 'offer_reply'
      when legacy_reason in ('offer_reply', 'duplicate', 'moved_to_profile', 'recycling', 'supply', 'not_demand') then legacy_reason
      else 'other' end
$$;

-- Standing demand: Repeat, or a standing ask not yet reviewed for Repeat. Never closed by a deal or by age. The one
-- rule behind demand_v.standing, the paid-deal trigger (144) and the expiry job (scripts/rebattery/demand_lifecycle.py).
create or replace function demand_is_standing(repeat boolean, spec jsonb) returns boolean language sql immutable as $$
  select coalesce(repeat, false) or coalesce(spec->>'intent', '') = 'standing'
$$;

-- Keeps every demand row a line of a request until intake writes requests itself (phase 3):
--   insert without a request: a one-line request is made from the row (buyer, owner, channel, basis, evidence, asked on);
--   demand_status follows status and closed_reason, unless the writer sets demand_status or its reason in the same
--   statement. The legacy status is left as it is.
--   The guard at the end is the one place for "only stated demand is open": a line that ends up open under a
--   researched or inferred request is archived (research), whoever wrote it and however it got there.
--   an archived duplicate takes its keeper from context.duplicate_of, like the backfill.
create or replace function crm_bulk_listings_demand_v2() returns trigger language plpgsql as $$
declare legacy record; new_request text; request_ref text; line_channel text; line_basis text;
begin
  if NEW.kind <> 'demand' then return NEW; end if;
  if TG_OP = 'INSERT' or OLD.kind is distinct from 'demand' then
    -- crm_bulk_demand writes with "on conflict (id) do nothing": a row that already exists gets nothing made here
    if TG_OP = 'INSERT' and exists (select 1 from crm_bulk_listings where id = NEW.id) then return NEW; end if;
    line_channel := demand_channel_from_source(NEW.source_kind, NEW.source_label);
    line_basis := demand_basis_for_line(line_channel, NEW.spec);
    if NEW.demand_status is null then
      legacy := demand_status_from_legacy(NEW.status, NEW.closed_reason);
      NEW.demand_status := legacy.status; NEW.demand_status_reason := legacy.reason;
    end if;
    if NEW.last_confirmed_on is null then
      NEW.last_confirmed_on := demand_last_confirmed(NEW.observed_on, NEW.spec, NEW.context);
    end if;
    if NEW.request_id is null then
      -- the request takes the line's code unless another request already holds it
      request_ref := case when NEW.ref is not null and not exists (select 1 from crm_demand_requests where ref = NEW.ref)
                          then NEW.ref else demand_ref_new() end;
      insert into crm_demand_requests (ref, company_id, person_id, owner, channel, basis, channel_detail, evidence_url,
                                       evidence_quote, asked_on, needed_by, made_from_listing_id)
      values (request_ref, NEW.company_id, NEW.person_id,
              case when NEW.context->>'owner' in ('Alex', 'Ari', 'Sean') then NEW.context->>'owner' end,
              line_channel, line_basis, NEW.source_label, NEW.source_url, NEW.source_quote, NEW.observed_on,
              demand_date(NEW.spec->>'needed_by'), NEW.id)
      -- Not reached by a delete and re-insert of the same id: the delete trigger removes the request with its last
      -- line. It can still be reached when two statements insert the same new id at once (the second reuses the
      -- first's request, then loses the race on the line itself) and after a restore that skipped delete triggers.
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
  if NEW.demand_status_reason is distinct from 'duplicate' then
    NEW.duplicate_of := null;
  elsif NEW.duplicate_of is null and NEW.context->>'duplicate_of' is distinct from NEW.id then
    select id into NEW.duplicate_of from crm_bulk_listings where id = NEW.context->>'duplicate_of';
  end if;
  -- the guard: covers a new line, a direct write of open, a legacy writer reopening a closed line, and a move to
  -- another request. A closed line keeps its real outcome; only would-be open work is archived.
  if NEW.demand_status = 'open' and NEW.request_id is not null
     and exists (select 1 from crm_demand_requests where id = NEW.request_id and basis <> 'stated') then
    NEW.demand_status := 'archived'; NEW.demand_status_reason := 'research'; NEW.duplicate_of := null;
  end if;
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
-- A request that becomes researched or inferred takes its open lines out of work (the line trigger's guard does the
-- archiving). The other way does not reopen anything: a request changed back to stated leaves its lines archived,
-- and a person reopens the ones that are real demand.
create or replace function crm_demand_requests_basis_changed() returns trigger language plpgsql as $$
begin
  update crm_bulk_listings set demand_status = 'archived', demand_status_reason = 'research'
    where request_id = NEW.id and kind = 'demand' and demand_status = 'open';
  return NEW;
end $$;

drop trigger if exists crm_demand_requests_basis_changed on crm_demand_requests;
create trigger crm_demand_requests_basis_changed after update of basis on crm_demand_requests
  for each row when (OLD.basis is distinct from NEW.basis and NEW.basis <> 'stated')
  execute function crm_demand_requests_basis_changed();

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

-- kWh of one unit of a line, and the unit that figure counts (per). One rule for sizing (demand_v) and for converting
-- paid quantities (demand_line_paid): the catalogue product's kWh when the line counts that format or counts kWh,
-- else the line's own unit_kwh, else for a pack line the pack kWh in spec (kwh, or kwh_min = kwh_max). A kWh or MWh
-- line has no unit of its own: per says which count its catalogue or pack figure belongs to, so paid packs convert.
create or replace function demand_unit_kwh(qty_unit text, catalogue_format text, catalogue_kwh numeric, unit_kwh numeric,
                                           spec jsonb, out kwh numeric, out per text)
language sql immutable as $$
  with s as (
    select case when spec->>'kwh' ~ '^[0-9]+(\.[0-9]+)?$' then (spec->>'kwh')::numeric
                when spec->>'kwh_min' ~ '^[0-9]+(\.[0-9]+)?$' and spec->>'kwh_min' = spec->>'kwh_max'
                  then (spec->>'kwh_min')::numeric end as pack_kwh,
           catalogue_format || 's' as cat_unit)
  select case
      when catalogue_kwh > 0 and (qty_unit in ('kWh', 'MWh') or qty_unit = cat_unit) then catalogue_kwh
      when qty_unit in ('packs', 'modules', 'cells', 'systems') then coalesce(unit_kwh, case when qty_unit = 'packs' then pack_kwh end)
    end,
    case
      when catalogue_kwh > 0 and (qty_unit in ('kWh', 'MWh') or qty_unit = cat_unit) then cat_unit
      when qty_unit in ('packs', 'modules', 'cells', 'systems') then qty_unit
    end
  from s
$$;

-- What has been paid against one demand line: the deals (counterparty offers paid or complete that name the line on
-- either side) and their quantity in the line's unit, counting only quantities that convert.
create or replace function demand_line_paid(p_line text, out paid_qty numeric, out deals_paid int)
language sql stable as $$
  select sum(demand_offer_qty(o.terms, l.qty_unit, u.kwh, u.per)), count(o.id)::int
  from crm_bulk_listings l
  left join crm_product_catalogue c on c.id = l.catalogue_id
  cross join lateral demand_unit_kwh(l.qty_unit, c.format, c.kwh, l.unit_kwh, l.spec) u
  join crm_bulk_offers o on o.role = 'counterparty' and o.stage in ('paid', 'complete')
    and l.id in (o.bulk_listing_id, o.counterpart_id)
  where l.id = p_line
$$;

-- A short, plain label for where a request came from, so screens and Relay all say it the same way:
-- "Email: aag@r3robotics.ai", "Website form", "Researched: example.com", "Inferred".
create or replace function demand_source_label(basis text, channel text, channel_detail text, evidence_url text)
returns text language sql immutable as $$
  with p as (
    select lower(substring(evidence_url from '^(?:[A-Za-z][A-Za-z0-9+.-]*://)?(?:www\.)?([^/?#:@]+)')) as domain,
           substring(channel_detail from '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}') as address,
           case channel when 'website_form' then 'Website form' when 'typeform' then 'Typeform' when 'email' then 'Email'
             when 'call' then 'Call' when 'whatsapp' then 'WhatsApp' when 'marketplace' then 'Marketplace'
             when 'event' then 'Event' when 'referral' then 'Referral' when 'outbound' then 'Outbound'
             when 'meeting_notes' then 'Meeting' when 'research' then 'Research' when 'import' then 'Import'
             when 'manual' then 'Added by hand' end as name)
  select case
    when basis = 'researched' then 'Researched: ' || coalesce(domain, 'no source')
    when basis = 'inferred' then 'Inferred'
    when channel is null then case when basis = 'stated' then 'Stated, source not recorded' else 'Source not recorded' end
    else coalesce(name, 'Stated') || coalesce(': ' || coalesce(address,
           -- a free-text detail names the occasion for these channels; for the rest it is only a form or list name
           case when channel in ('call', 'meeting_notes', 'event', 'referral', 'outbound', 'manual')
                  and channel_detail !~* 'automatically' and lower(btrim(channel_detail)) <> lower(name)
                then left(btrim(channel_detail), 60) end), '')
  end from p
$$;

drop view if exists demand_v;
create view demand_v as
with lines as (
  select l.*,
    r.ref as request_ref, r.owner as request_owner, r.channel, r.channel_detail, r.basis, r.evidence_url,
    r.evidence_quote, r.evidence_checked_on, r.total_quantity, r.batch_rule, r.price_rule, r.follows_request_id,
    demand_last_word(l) as last_word,
    nullif(l.spec->>'max_price', '')::numeric as price_ceiling,
    -- the buyer's quantity only; a floor we set ourselves does not size a line
    case when coalesce(l.qty_source, 'buyer') = 'buyer' then coalesce(l.qty_max, l.qty_min) end as buyer_qty
  from crm_bulk_listings l
  left join crm_demand_requests r on r.id = l.request_id
  where l.kind = 'demand'
), sized as (
  select lines.*,
    case qty_unit
      when 'kWh' then buyer_qty
      when 'MWh' then buyer_qty * 1000
      -- a count converts only through the kWh of one unit of that same count
      else case when u.per = qty_unit then buyer_qty * u.kwh end
    end as est_kwh
  from lines
  left join crm_product_catalogue c on c.id = lines.catalogue_id
  cross join lateral demand_unit_kwh(lines.qty_unit, c.format, c.kwh, lines.unit_kwh, lines.spec) u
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
  -- where the request came from: stated or researched, the channel, and the evidence, one set per request
  v.basis, v.channel, v.channel_detail, v.evidence_url, v.evidence_quote, v.evidence_checked_on,
  demand_source_label(v.basis, v.channel, v.channel_detail, v.evidence_url) as source,
  v.source_label, v.source_url, v.source_quote,
  v.summary, v.total_quantity, v.batch_rule, v.price_rule,
  v.catalogue_id, v.product_family, v.generation, v.powertrain,
  v.spec->'makes' as makes, coalesce(v.spec->'models', to_jsonb(v.spec->>'model')) as models,
  v.spec->'part_numbers' as part_numbers, v.spec->'formats' as formats, v.spec->'chemistries' as chemistries,
  v.spec->>'kwh_min' as kwh_min, v.spec->>'kwh_max' as kwh_max, v.spec->>'min_soh' as min_soh,
  v.quantity as quantity_text, v.qty_min, v.qty_max, v.qty_unit, v.qty_source, v.part_lot_ok,
  v.price_ceiling, v.spec->>'price_currency' as price_currency, v.spec->>'price_unit' as price_unit,
  v.spec->>'price_terms' as price_terms, v.spec->>'price_destination' as price_destination,
  v.substitutes, v.spec->>'volume' as volume_per_month, v.spec->>'volume_unit' as volume_unit,
  v.observed_on as asked_on, v.last_word as last_confirmed_on, o.last_offered_on,
  -- an open standing line whose buyer has not spoken for demand_reconfirm_after(). Other lines are never due: a closed
  -- line needs no confirming and a one-off ask is not re-asked. The digest groups this per buyer.
  (v.demand_status = 'open' and demand_is_standing(v.repeat, v.spec)
    and v.last_word <= (current_date - demand_reconfirm_after())::date) as reconfirm_due,
  v.repeat, v.repeat_quote, v.repeat_confirmed_on,
  demand_is_standing(v.repeat, v.spec) as standing,
  v.demand_status, v.demand_status_reason, v.filled_short, v.duplicate_of,
  v.unit_kwh, v.est_kwh, round(v.est_value_eur, 0) as est_value_eur,
  case when v.est_kwh >= 400 or v.est_value_eur >= 20000 then 'bulk'
       -- small only when the kWh is known, and the value is known too or there is no price to value
       when v.est_kwh is not null and (v.est_value_eur is not null or v.price_ceiling is null) then 'small'
       -- one pack: no pack holds 400 kWh
       when v.qty_unit = 'packs' and v.buyer_qty <= 1 and v.price_ceiling is null then 'small'
       else 'unknown' end as size,
  round(f.paid_qty, 2) as filled_qty, coalesce(f.deals_paid, 0) as deals_paid,
  case when v.buyer_qty is not null and f.paid_qty is not null then round(greatest(v.buyer_qty - f.paid_qty, 0), 2) end as remaining_qty,
  bulk_listing_stage(v.id) as progress,
  v.status as legacy_status, v.closed_reason as legacy_closed_reason, v.lane as legacy_lane,
  v.created_at, v.updated_at
from valued v
left join crm_companies co on co.id = v.company_id
left join lateral demand_line_paid(v.id) f on true
left join offered o on o.line_id = v.id;

drop view if exists company_summary_v;
create view company_summary_v as
with per_line as (
  -- the formats a line buys: the spec's own list, else its counting unit, else its catalogue product's format
  select l.company_id, l.id, l.request_id, l.demand_status, l.repeat,
    coalesce(
      (select array_agg(f.value) from jsonb_array_elements_text(
         case when jsonb_typeof(l.spec->'formats') = 'array' then l.spec->'formats' end) f(value) where f.value <> ''),
      case when l.qty_unit in ('packs', 'modules', 'cells', 'systems') then array[l.qty_unit]
           when pc.format is not null then array[pc.format || 's'] end) as formats
  from crm_bulk_listings l
  left join crm_product_catalogue pc on pc.id = l.catalogue_id
  where l.kind = 'demand' and l.company_id is not null
), lines as (
  select company_id,
    count(*) filter (where demand_status = 'open') as open_lines,
    count(distinct request_id) filter (where demand_status = 'open') as open_requests,
    count(*) filter (where demand_status = 'open' and repeat) as repeat_lines,
    (select array_agg(distinct lower(x) order by lower(x)) from per_line p2, unnest(p2.formats) x
      where p2.company_id = per_line.company_id and p2.demand_status in ('open', 'filled')) as buys
  from per_line
  group by company_id
), deals as (
  select o.company_id, count(*) as deals_paid
  from crm_bulk_offers o
  where o.role = 'counterparty' and o.stage in ('paid', 'complete') and o.company_id is not null
  group by 1
)
select c.id, c.name, c.country, c.account_state, c.roles as types, c.persona, c.persona_source, c.what_they_do,
  l.buys,
  c.key_account, c.buyer_owner as owner, c.buyer_main_contact_id as main_contact_id,
  c.outreach_tier as d_tier, c.outreach_tier_reason as d_tier_reason,
  c.source, c.source_detail, c.buyer_can_receive_waste as can_receive_waste,
  c.buyer_workstream_status, c.buyer_exclusion_reason,
  -- last_heard_from_on and the deal values are kept on the live CRM outside these migrations; read them through jsonb
  -- (made once per company) so the view also builds on a database without them
  (cj.j->>'last_heard_from_on')::date as last_contact_on,
  case when c.outreach_tier = 'D1' or c.key_account then (cj.j->>'last_heard_from_on')::date + 21 end as next_check_in_on,
  coalesce(l.open_requests, 0) as open_requests, coalesce(l.open_lines, 0) as open_lines,
  coalesce(l.repeat_lines, 0) as repeat_lines,
  coalesce(d.deals_paid, 0) as deals_paid,
  (cj.j->>'deal_value_eur')::numeric as deal_value_eur, (cj.j->>'deal_value_gbp')::numeric as deal_value_gbp
from crm_companies c
cross join lateral (select to_jsonb(c) as j offset 0) cj  -- offset 0 keeps the planner from pasting it back in per column
left join lines l on l.company_id = c.id
left join deals d on d.company_id = c.id;

commit;
