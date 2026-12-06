-- Demand tracker: every buyer want is a demand row with a short reference and a lane, and its matches are saved.
--
-- ref   'W-' plus random hex, unique among listings that have one. Never a running number. Set by a trigger on every
--       new demand row, whoever writes it (the importer through crm_bulk_demand, the app, Matcha), and backfilled here
--       for the demand rows that exist. Alex and Claude use it to name a want in chat ("W-7f3a: offer the 62 kWh").
-- lane  'bulk' or 'one_off'. Null on a demand row means bulk: every row written before this migration passed the
--       bulk gate or was entered by hand as a trade-size ask. The importer writes 'one_off' for a real buyer's request
--       that is too small for the bulk gate. Bulk Trades shows bulk only; the Demand page shows both.
--
-- crm_demand_matches  the supply a want was matched to, one row per want and candidate (the Matches key:
--       listing:<id>, stock:<id>, trade:<id>, supply:<id>, group:...). A fresh check upserts what it still finds and
--       marks what it no longer finds as gone, so the Demand page can show New and Sold elsewhere. Status follows the
--       want's outreach: suggested, offered, declined, bought, gone. Read by the Demand page and Relay's chat tools.
--
-- Additive and idempotent. Apply only after a current backup and explicit approval, outside the 08:00 importer window:
-- the trigger and column changes take a lock on crm_bulk_listings, and lock_timeout gives up after 3 seconds instead
-- of queueing every reader and writer behind an open importer transaction. Re-run it when it fails on the timeout.
begin;
set local lock_timeout = '3s';

alter table crm_bulk_listings add column if not exists ref text;
alter table crm_bulk_listings add column if not exists lane text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listings_lane_check') then
    alter table crm_bulk_listings add constraint crm_bulk_listings_lane_check check (lane is null or lane in ('bulk', 'one_off'));
  end if;
end $$;
create unique index if not exists crm_bulk_listings_ref_key on crm_bulk_listings (ref) where ref is not null;

-- Four hex characters give 65,536 codes; after a few clashes the code grows rather than looping for long.
create or replace function demand_ref_new() returns text language plpgsql volatile as $$
declare candidate text; tries int := 0;
begin
  loop
    tries := tries + 1;
    candidate := 'W-' || substr(md5(gen_random_uuid()::text), 1, case when tries > 20 then 6 else 4 end);
    exit when not exists (select 1 from crm_bulk_listings where ref = candidate);
  end loop;
  return candidate;
end $$;

create or replace function crm_bulk_listings_demand_ref() returns trigger language plpgsql as $$
begin
  if NEW.kind = 'demand' and NEW.ref is null then
    NEW.ref := demand_ref_new();
  end if;
  return NEW;
end $$;

drop trigger if exists crm_bulk_listings_demand_ref on crm_bulk_listings;
create trigger crm_bulk_listings_demand_ref before insert on crm_bulk_listings
  for each row execute function crm_bulk_listings_demand_ref();

-- One at a time, so each new code is checked against the ones already given.
do $$ declare listing_id text; begin
  for listing_id in select id from crm_bulk_listings where kind = 'demand' and ref is null order by created_at, id loop
    update crm_bulk_listings set ref = demand_ref_new() where id = listing_id;
  end loop;
end $$;

create table if not exists crm_demand_matches (
  demand_id text not null references crm_bulk_listings(id) on delete cascade,
  match_key text not null,
  item_kind text not null check (item_kind in ('listing', 'stock', 'trade', 'supply', 'group')),
  label text not null,
  detail text,
  fit text,
  -- What this candidate covers of the want, in packs or units, when both are stated.
  covers integer check (covers is null or covers >= 0),
  needed integer check (needed is null or needed >= 0),
  price text,
  rank integer,
  status text not null default 'suggested' check (status in ('suggested', 'offered', 'declined', 'bought', 'gone')),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  gone_at timestamptz,
  primary key (demand_id, match_key)
);
create index if not exists crm_demand_matches_live_idx on crm_demand_matches (demand_id) where status <> 'gone';

-- When a want was last checked, so the page can say "Last checked 6 hours ago" before a fresh check returns.
create table if not exists crm_demand_match_runs (
  demand_id text primary key references crm_bulk_listings(id) on delete cascade,
  checked_at timestamptz not null default now(),
  found integer not null default 0,
  added integer not null default 0,
  gone integer not null default 0
);

commit;
