-- Demand v2, phase 3: the wants sync keeps history (CRM demand plan, 17 Dec 2026: "Matching and ranking", decisions 4 and 5).
--
-- buyer_interest is the table matching reads. Until now buyer_interest_sync_demand_row() dropped a want when its
-- request closed (or kept a lapsed ask at every level). From this migration a line follows its demand line (143):
--
--   open line, not standing    kind ask, as before
--   standing line              kind standing (Repeat, or a standing ask not yet reviewed: demand_v.standing). Mastered, so it
--                              merges with the buyer's dossier line for the same product, and it never lapses by age
--   filled line                kind bought, "asked before" (below)
--   not filled line            kind ask, "asked before" (below). Reason not_a_fit keeps its 180 day Said line for a broad product
--   archived line              dropped, except an offer reply, which stays the 180 day Said line (117)
--
-- "Asked before" is the same kind with closed_on set (a new column: the day the request closed, which never moves on a
-- re-sync). It is written only for an exact product, a part number or a make and a model (key level part, pack, model
-- or cell), and expires_on is closed_on plus 18 months. A broad line (chemistry and format, or a make alone) names no
-- product to ask again about and is not kept. No new kind: ask and bought already say what the buyer did, closed_on says
-- it is history, and every reader already hides a line whose expires_on has passed.
--
-- Declines (kind declined, written from offers by buyer_interest_sync_offer_row) and buyer_interest_suppressed are not
-- touched: the demand sync never writes or deletes them, and a standing line honours a suppressed ask for its source.
--
-- buyer_interest_asked_before_until(closed_on) is the one place the 18 months live. buyer_interest_age_demand_lines() is the
-- nightly sweep: readers already ignore an expired line, the sweep deletes it. The nightly demand check (demand-tracker.ts,
-- checkOpenWants "all") calls it; there is no cron entry here.
--
-- A line under a researched or inferred request header is dropped, never written as a want. The request's basis column
-- (143) decides it, through demand_basis_is_stated() below, which the matches read too. The backfill (143 and its
-- script) already makes a legacy spec.basis "estimated" a researched request (143's trigger does the same for a new
-- line), so this sync repeats no such rule: apply 143, run the backfill, then 144 and 145.
-- A standing or Said line is one row per buyer and product, so two lines naming the same product share it and it keeps the
-- first writer's demand_id. When that writer closes, buyer_interest_hand_over() gives the row to another live line that
-- merged into it instead of deleting it.
-- Standing, the buyer's last confirmation and dates come from demand_is_standing, demand_last_confirmed and demand_date (143).
-- A sync failure still goes to buyer_interest_sync_errors through the trigger and never breaks the parent write.
-- Existing lines are not touched until their request is synced again: run scripts/rebattery/backfill_buyer_interest.py
-- (preview first, --i-have-approval on production) to bring them in line. Needs migration 143. Additive and idempotent;
-- apply after a backup and explicit approval, outside the 08:00 importer window.
begin;
set local lock_timeout = '3s';

alter table buyer_interest add column if not exists closed_on date;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'buyer_interest_closed_on_check') then
    alter table buyer_interest add constraint buyer_interest_closed_on_check check (
      closed_on is null or (kind in ('ask', 'bought') and demand_id is not null));
  end if;
end $$;
create index if not exists buyer_interest_closed_expiry_idx on buyer_interest (expires_on) where closed_on is not null;

-- The one test for "the buyer said it": a request without a basis is an old stated row. Used by the wants sync and by
-- the matches (demand_v.basis through this function), so no reader repeats it.
create or replace function demand_basis_is_stated(basis text) returns boolean language sql immutable as $$
  select coalesce(basis, 'stated') = 'stated'
$$;

-- The buyer's last word on a line: its first date, the spec's confirmation, the line's last confirmation and a repeat
-- confirmation. The wants sync (last_seen) and the supply matches (standing freshness) both read this one function, so
-- the 3 month rule is judged on one date. demand_v.last_confirmed_on is only the stored column (143 sets it once, on
-- insert), so it is not read for this.
create or replace function demand_last_word(l crm_bulk_listings) returns date language sql stable as $$
  select greatest(coalesce(l.observed_on, l.created_at::date, current_date),
    demand_last_confirmed(l.observed_on, l.spec, l.context), l.last_confirmed_on, l.repeat_confirmed_on)
$$;

-- A standing or Said row shared by several lines belongs to the first writer. Before that writer's lines are deleted,
-- give each mastered row that another live line still backs to that line. "Backs": the other line merged into the row
-- (its ref is in source_refs), is the buyer's own words (stated), and is still open and standing (a standing row), or
-- closed as an offer reply or not a fit (a Said row). Rows named in p_keep_kinds / p_keep_keys stay with the writer.
create or replace function buyer_interest_hand_over(p_demand_id text, p_keep_kinds text[], p_keep_keys text[]) returns void
language plpgsql as $$
declare
  moving record;
  heir text;
begin
  for moving in
    select b.id, b.company_id, b.kind, b.source_refs from buyer_interest b
     where b.demand_id = p_demand_id and b.ownership = 'mastered' and b.kind in ('standing', 'interest')
       and not exists (select 1 from unnest(p_keep_kinds, p_keep_keys) w(k, pk) where w.k = b.kind and w.pk = b.product_key)
  loop
    select l.id into heir
      from crm_bulk_listings l
      left join crm_demand_requests r on r.id = l.request_id
      cross join lateral demand_status_from_legacy(l.status, l.closed_reason) legacy
     where l.kind = 'demand' and l.id <> p_demand_id and l.company_id = moving.company_id
       and ('crm:' || l.id) = any(moving.source_refs)
       and demand_basis_is_stated(r.basis)
       and case moving.kind
         when 'standing' then coalesce(l.demand_status, legacy.status) = 'open' and demand_is_standing(l.repeat, l.spec)
         else l.closed_reason = 'offer_reply'
           or (coalesce(l.demand_status, legacy.status) = 'not_filled'
               and coalesce(l.demand_status_reason, legacy.reason) = 'not_a_fit')
       end
     order by l.id limit 1;
    if heir is not null then
      update buyer_interest set demand_id = heir,
        source_refs = array_remove(array_remove(source_refs, 'crm:' || p_demand_id),
          (select source_id from crm_bulk_listings where id = p_demand_id))
       where id = moving.id;
    end if;
  end loop;
end $$;

-- How long a closed request is remembered as "asked before".
create or replace function buyer_interest_asked_before_until(p_closed_on date) returns date
language sql immutable as $$
  select (p_closed_on + interval '18 months')::date
$$;

create or replace function buyer_interest_sync_demand_row(p_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
declare
  row_ crm_bulk_listings%rowtype;
  fact_sets jsonb[];
  product_sets jsonb[];
  set_keys text[];
  stated_total int;
  facts jsonb;
  set_key text;
  i int;
  line_kind text;
  line_reason text;
  v2_status text;
  v2_reason text;
  basis_ text;
  is_standing boolean;
  class_ text;
  closed_d date;
  until_d date;
  kinds text[] := '{}';
  write_kinds text[] := '{}';
  write_keys text[] := '{}';
  level_ text;
  first_d date;
  last_d date;
  qty numeric;
  unit text;
  price_v numeric;
  currency_v text;
  price_unit_v text;
  price_basis_v text;
  needed date;
  expiry date;
  refs text[];
  extra_facts jsonb;
  extra_sets jsonb[];
  broad_spec jsonb;
begin
  -- One writer per source: the trigger and the backfill queue here, and each reads the row after the lock is
  -- granted, so the last one in always writes the newest facts. FOR KEY SHARE re-reads the current row version
  -- without blocking an ordinary UPDATE, so a writer holding the row cannot deadlock with a sync waiting here.
  perform pg_advisory_xact_lock(hashtext('demand:' || p_id));
  select * into row_ from crm_bulk_listings where id = p_id and kind = 'demand' for key share;
  if row_.id is null then
    -- Deleted, or no longer a demand row: its lines no longer describe a buyer's wish.
    perform buyer_interest_hand_over(p_id, '{}', '{}');
    delete from buyer_interest where demand_id = p_id;
    return;
  end if;

  -- A buyer we cannot name a company for cannot hold a line; the api resolves the company on write.
  if row_.company_id is null then
    perform buyer_interest_hand_over(row_.id, '{}', '{}');
    delete from buyer_interest where demand_id = row_.id;
    return;
  end if;

  first_d := coalesce(row_.observed_on, row_.created_at::date, current_date);
  -- The buyer's own dates only: the spec's confirmation, the line's last confirmation and a repeat confirmation.
  last_d := demand_last_word(row_);

  qty := buyer_interest_number(row_.spec->'volume');
  unit := nullif(btrim(coalesce(row_.spec->>'volume_unit', '')), '');
  price_v := buyer_interest_number(row_.spec->'max_price');
  currency_v := nullif(btrim(coalesce(row_.spec->>'price_currency', '')), '');
  price_unit_v := nullif(btrim(coalesce(row_.spec->>'price_unit', '')), '');
  price_basis_v := case when price_v is null then null else 'target' end;
  needed := demand_date(row_.spec->>'needed_by');
  refs := array_remove(array[row_.source_id, 'crm:' || row_.id]::text[], null);

  -- What the line is now, in the v2 words (143). A row whose status was never set reads through its legacy fields.
  select d.status, d.reason into v2_status, v2_reason
    from demand_status_from_legacy(row_.status, row_.closed_reason) d;
  v2_status := coalesce(row_.demand_status, v2_status);
  v2_reason := coalesce(row_.demand_status_reason, v2_reason);
  is_standing := demand_is_standing(row_.repeat, row_.spec);

  -- A request the buyer did not state (researched or inferred, the request header's basis) is never a want of theirs:
  -- no ask, standing or asked-before line. Researched interest reaches matching as kind inferred, by its own path.
  select r.basis into basis_ from crm_demand_requests r where r.id = row_.request_id;
  if not demand_basis_is_stated(basis_) then
    delete from buyer_interest where demand_id = row_.id and ownership = 'synced';
    return;
  end if;

  if v2_status = 'open' then
    class_ := case when is_standing then 'standing' else 'open' end;
    expiry := case when is_standing then null else needed end;
  elsif v2_status = 'filled' then
    class_ := 'closed_bought';
  elsif v2_status = 'not_filled' then
    -- The request was not a fit for the marketplace: the buyer still said they want this product. An exact product
    -- is asked before; a broad one stays the 180 day Said line it has always been.
    class_ := case when v2_reason = 'not_a_fit' then 'closed_not_a_fit' else 'closed_ask' end;
  elsif row_.closed_reason = 'offer_reply' then
    -- Archived as demand, but the buyer replied to our offer and said they want this product: a Said line.
    class_ := 'said';
  else
    -- Never demand (duplicate, moved to profile, research, supply, recycling, other): drop the lines.
    perform buyer_interest_hand_over(row_.id, '{}', '{}');
    delete from buyer_interest where demand_id = row_.id;
    return;
  end if;

  -- When the request closed: the date a line already holds (it never moves on a re-sync, so the 18 months run from the
  -- close), else the status change the activity log recorded, else the row's last edit.
  if class_ in ('closed_bought', 'closed_ask', 'closed_not_a_fit') then
    select min(closed_on) into closed_d from buyer_interest where demand_id = row_.id and closed_on is not null;
    if closed_d is null then
      select max(coalesce(a.occurred_at, a.created_at))::date into closed_d from crm_bulk_listing_activity a
       where a.bulk_listing_id = row_.id and a.kind = 'status' and a.data->>'status' = 'closed';
    end if;
    closed_d := least(current_date, coalesce(closed_d, row_.updated_at::date, current_date));
    until_d := buyer_interest_asked_before_until(closed_d);
  end if;

  select fs.facts, fs.stated_total into fact_sets, stated_total
  from buyer_interest_fact_sets(buyer_interest_text_facts(row_.spec, row_.context, row_.summary) || row_.spec,
    row_.context, '{}'::jsonb, 12, null, true) fs;

  -- "any" in the text: the maker, cell maker and cell format it names are examples. The line above is the broad one;
  -- the specific line (the stated example) is an extra.
  extra_facts := buyer_interest_text_facts_all(row_.spec, row_.context, row_.summary);
  if buyer_interest_text_says_any(concat_ws(' ', row_.summary, row_.spec->>'product_family'))
     and extra_facts <> '{}'::jsonb then
    select coalesce(array_agg(f), '{}') into extra_sets
      from buyer_interest_fact_sets(extra_facts || row_.spec, row_.context, '{}'::jsonb, 12, null, true) fs,
           unnest(fs.facts) f
     where not (f = any(fact_sets));
    fact_sets := fact_sets || extra_sets;
  end if;

  -- "any pack" with named makes or models (132): they are examples. The broad line for the format (and the
  -- chemistry, when the spec states one as a requirement) is written next to the make and model lines.
  if buyer_interest_text_says_any(concat_ws(' ', row_.summary, row_.spec->>'product_family'))
     and (row_.spec ? 'makes' or row_.spec ? 'make' or row_.spec ? 'models' or row_.spec ? 'model'
          or row_.spec ? 'part_numbers' or row_.spec ? 'cell_makers' or row_.spec ? 'cell_maker') then
    broad_spec := row_.spec - 'makes' - 'make' - 'models' - 'model' - 'part_numbers' - 'part_number'
      - 'cell_makers' - 'cell_maker';
    -- A chemistry the text only prefers ("NMC preferred") is not a requirement: it stays out of the key.
    if lower(concat_ws(' ', row_.summary, row_.spec->>'product_family')) ~ '\yprefer(s|red|ably|ence)?\y' then
      broad_spec := broad_spec - 'chemistries' - 'chemistry';
    end if;
    select coalesce(array_agg(f), '{}') into extra_sets
      from buyer_interest_fact_sets(broad_spec, row_.context, '{}'::jsonb, 12, null, true) fs,
           unnest(fs.facts) f
     where buyer_interest_states_product(f)
       and not (buyer_interest_product_key(f) = any(select buyer_interest_product_key(x) from unnest(fact_sets) x));
    fact_sets := fact_sets || extra_sets;
  end if;

  -- p_models: a request that names several models writes a line per model (and per kWh); see buyer_interest_fact_sets.
  -- A row that states no product at all is not a want: it is not written, only recorded for a person to fix.
  select coalesce(array_agg(fact), '{}'), coalesce(array_agg(buyer_interest_product_key(fact)), '{}')
    into product_sets, set_keys from unnest(fact_sets) fact
   where buyer_interest_states_product(fact);
  delete from buyer_interest_sync_errors where operation = 'no_product_facts' and source_id = row_.id;
  if cardinality(product_sets) = 0 then
    perform buyer_interest_hand_over(row_.id, '{}', '{}');
    delete from buyer_interest where demand_id = row_.id;
    insert into buyer_interest_sync_errors (source_table, source_id, operation, message)
    values ('crm_bulk_listings', row_.id, 'no_product_facts',
      format('states no product fact (make, chemistry, format, part or kWh): %s',
        left(coalesce(nullif(btrim(coalesce(row_.summary, '')), ''), row_.source_id, row_.id), 120)));
    return;
  end if;

  -- The kind each stated product is written as. A closed request is asked before only for an exact product (a part
  -- number, or a make and model): a broad line (chemistry and format, or a make alone) names no product to ask again
  -- about. NULL means the product is not written.
  for i in 1..cardinality(product_sets) loop
    level_ := buyer_interest_key_level(set_keys[i]);
    kinds[i] := case class_
      when 'open' then 'ask'
      when 'standing' then 'standing'
      when 'said' then 'interest'
      when 'closed_bought' then case when level_ <> 'broad' and until_d >= current_date then 'bought' end
      when 'closed_ask' then case when level_ <> 'broad' and until_d >= current_date then 'ask' end
      when 'closed_not_a_fit' then case when level_ = 'broad' then 'interest' when until_d >= current_date then 'ask' end
    end;
    if kinds[i] is not null then
      write_kinds := write_kinds || kinds[i];
      write_keys := write_keys || set_keys[i];
    end if;
  end loop;

  -- Anything else on this source is stale: an old chemistry, a dropped make, or an outcome the row has since
  -- superseded. A shared standing or Said row that another live line backs goes to that line first.
  perform buyer_interest_hand_over(row_.id, write_kinds, write_keys);
  delete from buyer_interest b
  where b.demand_id = row_.id
    and not exists (select 1 from unnest(write_kinds, write_keys) w(k, pk) where w.k = b.kind and w.pk = b.product_key);

  for i in 1..cardinality(product_sets) loop
    facts := product_sets[i];
    set_key := set_keys[i];
    line_kind := kinds[i];
    if line_kind is null then
      continue;
    end if;
    if exists (select 1 from buyer_interest_suppressed s where s.company_id = row_.company_id
        and (s.kind = line_kind or (line_kind = 'standing' and s.kind = 'ask'))
        and s.product_key = set_key and (s.source_ref is null or s.source_ref in ('crm:' || row_.id, row_.id))) then
      continue;  -- removed in a cleanup from this source: a re-sync does not bring the line back
    end if;
    if line_kind in ('standing', 'interest') then
      -- Mastered kinds merge with the buyer's existing line for the same product instead of duplicating it.
      insert into buyer_interest (id, company_id, person_id, kind, ownership, product_key, product_key_level,
        make, model, raw_product, format, chemistry, kwh_min, kwh_max, first_seen, last_seen, quantity, quantity_unit,
        quantity_basis, price, price_currency, price_unit, price_basis, source_refs, expires_on, demand_id)
      values ('bi_' || replace(gen_random_uuid()::text, '-', ''), row_.company_id, row_.person_id, line_kind, 'mastered',
        set_key, buyer_interest_key_level(set_key),
        facts->>'make', facts->>'model', buyer_interest_raw_product(facts),
        buyer_interest_format(facts->>'format'),
        buyer_interest_chemistry(facts->>'chemistry'), buyer_interest_number(facts->'kwh_min'),
        buyer_interest_number(facts->'kwh_max'), first_d, last_d, qty, unit,
        case when qty is null then 'not_stated' else 'stated' end,
        price_v, currency_v, price_unit_v, price_basis_v, refs,
        case when line_kind = 'interest' then first_d + 180 end, row_.id)
      on conflict (company_id, product_key, kind) where ownership = 'mastered' do update set
        person_id = coalesce(excluded.person_id, buyer_interest.person_id),
        first_seen = least(buyer_interest.first_seen, excluded.first_seen),
        last_seen = greatest(buyer_interest.last_seen, excluded.last_seen),
        expires_on = case when buyer_interest.expires_on is null then null
          else greatest(buyer_interest.expires_on, excluded.expires_on) end,
        -- A line this request wrote follows the request's quantity and price; one a person or a dossier owns keeps its own.
        quantity = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.quantity, buyer_interest.quantity) else buyer_interest.quantity end,
        quantity_unit = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.quantity_unit, buyer_interest.quantity_unit) else buyer_interest.quantity_unit end,
        quantity_basis = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.quantity_basis, buyer_interest.quantity_basis) else buyer_interest.quantity_basis end,
        price = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.price, buyer_interest.price) else buyer_interest.price end,
        price_currency = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.price_currency, buyer_interest.price_currency) else buyer_interest.price_currency end,
        price_unit = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.price_unit, buyer_interest.price_unit) else buyer_interest.price_unit end,
        price_basis = case when buyer_interest.demand_id = excluded.demand_id then coalesce(excluded.price_basis, buyer_interest.price_basis) else buyer_interest.price_basis end,
        source_refs = (select array_agg(distinct ref order by ref) from unnest(buyer_interest.source_refs || excluded.source_refs) ref),
        updated_at = now();
      continue;
    end if;
    insert into buyer_interest (id, company_id, person_id, kind, ownership, product_key, product_key_level,
      make, model, raw_product, format, chemistry, kwh_min, kwh_max, first_seen, last_seen, quantity, quantity_unit,
      quantity_basis, price, price_currency, price_unit, price_basis, source_refs, expires_on, demand_id,
      decline_reason, closed_on)
    values ('bi_' || replace(gen_random_uuid()::text, '-', ''), row_.company_id, row_.person_id, line_kind, 'synced',
      set_key, buyer_interest_key_level(set_key),
      facts->>'make', facts->>'model', buyer_interest_raw_product(facts),
      buyer_interest_format(facts->>'format'),
      buyer_interest_chemistry(facts->>'chemistry'), buyer_interest_number(facts->'kwh_min'),
      buyer_interest_number(facts->'kwh_max'), first_d, last_d, qty, unit,
      case when qty is null then 'not_stated' else 'stated' end,
      price_v, currency_v, price_unit_v, price_basis_v, refs,
      case when class_ = 'open' then expiry else until_d end, row_.id, line_reason,
      case when class_ = 'open' then null else closed_d end)
    on conflict (kind, demand_id, product_key) where demand_id is not null do update set
      company_id = excluded.company_id,
      person_id = coalesce(excluded.person_id, buyer_interest.person_id),
      product_key_level = excluded.product_key_level,
      make = coalesce(excluded.make, buyer_interest.make),
      model = coalesce(excluded.model, buyer_interest.model),
      raw_product = coalesce(excluded.raw_product, buyer_interest.raw_product),
      format = coalesce(excluded.format, buyer_interest.format),
      chemistry = coalesce(excluded.chemistry, buyer_interest.chemistry),
      kwh_min = coalesce(excluded.kwh_min, buyer_interest.kwh_min),
      kwh_max = coalesce(excluded.kwh_max, buyer_interest.kwh_max),
      first_seen = least(buyer_interest.first_seen, excluded.first_seen),
      last_seen = greatest(buyer_interest.last_seen, excluded.last_seen),
      quantity = coalesce(excluded.quantity, buyer_interest.quantity),
      quantity_unit = coalesce(excluded.quantity_unit, buyer_interest.quantity_unit),
      quantity_basis = coalesce(excluded.quantity_basis, buyer_interest.quantity_basis),
      price = coalesce(excluded.price, buyer_interest.price),
      price_currency = coalesce(excluded.price_currency, buyer_interest.price_currency),
      price_unit = coalesce(excluded.price_unit, buyer_interest.price_unit),
      price_basis = coalesce(excluded.price_basis, buyer_interest.price_basis),
      source_refs = (select array_agg(distinct ref order by ref) from unnest(buyer_interest.source_refs || excluded.source_refs) ref),
      expires_on = excluded.expires_on,
      closed_on = excluded.closed_on,
      decline_reason = coalesce(excluded.decline_reason, buyer_interest.decline_reason),
      updated_at = now();
  end loop;

  if stated_total > cardinality(product_sets) then
    insert into buyer_interest_sync_errors (source_table, source_id, operation, message)
    values ('crm_bulk_listings', row_.id, 'truncated',
      format('kept %s of %s stated combinations', cardinality(product_sets), stated_total));
  end if;
end $function$;

-- The nightly sweep: a closed line past its 18 months is deleted. Only demand-synced history is touched, never a
-- decline, a standing line or a line a person wrote. Returns how many lines went.
create or replace function buyer_interest_age_demand_lines(p_today date default current_date) returns integer
language plpgsql as $$
declare gone integer;
begin
  delete from buyer_interest where closed_on is not null and expires_on < p_today;
  get diagnostics gone = row_count;
  return gone;
end $$;

commit;
