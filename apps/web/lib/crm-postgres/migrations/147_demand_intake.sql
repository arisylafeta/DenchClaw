-- Demand v2, phase 3 (intake): every intake path writes one request header plus one line per product.
-- Plan: "CRM buyer and demand data: architecture plan", agreed by Alex and Ari on 17 Dec 2026.
--
-- Until now each ask became one crm_bulk_listings row and migration 143's trigger gave it a one-line request. Intake
-- (the importer, the website form, Relay, the inbox check) now calls one function instead, so the rules for refs,
-- line numbers, the channel list and the catalogue live in one place that Python and TypeScript share:
--
--   demand_request_create(header jsonb, lines jsonb) returns jsonb
--       one request and its lines, in one call. Header keys: company_id, person_id, total_quantity, batch_rule,
--       price_rule, needed_by, conditions, channel, channel_detail, evidence_url, evidence_quote, owner, asked_on,
--       follows_request_id, basis, evidence_checked_on, source_key. basis is stated (the buyer told us), researched
--       (we found it: evidence_url required) or inferred (we reasoned it: evidence_quote holds the reasoning); a
--       researched or inferred request without that evidence is refused, and its lines are archived (reason research).
--       It defaults to researched for the research channel, else stated. What the header leaves out comes from line 1 (buyer, channel from the source,
--       evidence, asked on, needed by, total quantity from the quantity text); owner defaults to Alex at intake.
--       source_key makes a re-import idempotent: the same key returns the request it made, and adds nothing.
--       Result: {request_id, request_ref, created, lines: [{id, ref, line_no}]}.
--   demand_request_add_line(request_id, line jsonb) returns jsonb
--       one more line on an existing request (the next line_no), e.g. a second proposal from the same email.
--
-- A line is the columns of the crm_bulk_demand view as before (buyer, wants, quantity, kind, volume, max_price, spec ...),
-- so legacy fields are filled exactly as the old insert filled them, plus "v2": {qty_min, qty_max, qty_unit,
-- qty_source, catalogue_id, product_family, generation, powertrain, unit_kwh, part_lot_ok, substitutes} and "lane".
-- A request's volume is its quantity when the writer gave no min and max (the backfill's rule). qty_source is
-- 'buyer' only when the writer says so. A catalogue_id that is not in the catalogue is dropped; generation and
-- powertrain come from the catalogue product when the line gives none. Repeat is never set here: it needs a person.
--
-- Request and line 1 share one W- code (the same ask), later lines get their own. The 143 trigger does not make a
-- second request: it only does so for a line with no request_id.
--
-- Needs crm_demand_requests.basis and evidence_checked_on from migration 143 (extended on feat/crm-demand-v2-data).
--
-- Additive only. bulk_demand_view_write now builds its spec from bulk_demand_moved_spec, so the view and the new
-- function map a row the same way; its behaviour is unchanged.
begin;
set local lock_timeout = '3s';

alter table crm_demand_requests add column if not exists source_key text;
create unique index if not exists crm_demand_requests_source_key_key on crm_demand_requests (source_key)
  where source_key is not null;

-- The spec keys the crm_bulk_demand view keeps in typed columns, as spec values (the inverse of bulk_listing_demand_rest).
create or replace function bulk_demand_moved_spec(r crm_bulk_demand) returns jsonb language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object('intent', coalesce(r.kind, 'standing'),
    'basis', case when coalesce(r.kind, 'standing') = 'standing' then coalesce(r.basis, 'stated') else r.basis end,
    'needed_by', r.needed_by, 'volume', r.volume, 'volume_unit', r.volume_unit, 'max_price', r.max_price,
    'price_currency', r.price_currency, 'price_unit', r.price_unit, 'price_basis', r.price_basis, 'fee_eur', r.fee_eur,
    'reputation', r.reputation, 'qualify_question', r.qualify_question, 'qualify_asked_on', r.qualify_asked_on,
    'qualify_entered_on', r.qualify_entered_on, 'product_family', r.product_family, 'confirmed_on', r.confirmed_on,
    'supply_match_hash', r.supply_match_hash, 'priority', case when r.priority then true end))
$$;

create or replace function bulk_demand_view_write() returns trigger language plpgsql as $$
declare moved jsonb; begin
  if TG_OP = 'DELETE' then delete from crm_bulk_listings where id = OLD.id and kind = 'demand'; return OLD; end if;
  moved := bulk_demand_moved_spec(NEW);
  if TG_OP = 'INSERT' then
    insert into crm_bulk_listings (id, kind, party, company_id, person_id, contact, email, summary, quantity, location, note, status,
      closed_reason, observed_on, source_kind, source_id, source_thread, source_label, source_url, source_quote, match_hash, spec, context,
      created_at, updated_at)
    values (NEW.id, 'demand', NEW.buyer, NEW.company_id, NEW.person_id, NEW.contact, NEW.email, NEW.wants, NEW.quantity, NEW.location, NEW.note,
      coalesce(NEW.status, 'open'), NEW.closed_reason, NEW.observed_on, NEW.source_kind, NEW.source_id, NEW.source_thread, NEW.source_label,
      NEW.source_url, NEW.source_quote, NEW.match_hash, coalesce(NEW.spec, '{}'::jsonb) || moved, coalesce(NEW.context, '{}'::jsonb),
      coalesce(NEW.created_at, now()), coalesce(NEW.updated_at, now()))
    on conflict (id) do nothing;  -- lets 'insert ... on conflict do nothing' through the view behave as before
    return NEW;
  end if;
  update crm_bulk_listings set id = NEW.id, party = NEW.buyer, company_id = NEW.company_id, person_id = NEW.person_id, contact = NEW.contact,
    email = NEW.email, summary = NEW.wants, quantity = NEW.quantity, location = NEW.location, note = NEW.note, status = NEW.status,
    closed_reason = NEW.closed_reason, observed_on = NEW.observed_on, source_kind = NEW.source_kind, source_id = NEW.source_id,
    source_thread = NEW.source_thread, source_label = NEW.source_label, source_url = NEW.source_url, source_quote = NEW.source_quote,
    match_hash = NEW.match_hash, spec = coalesce(NEW.spec, '{}'::jsonb) || moved, context = coalesce(NEW.context, '{}'::jsonb),
    created_at = NEW.created_at, updated_at = NEW.updated_at
  where id = OLD.id and kind = 'demand';
  return NEW;
end $$;

-- One line on a request. p_ref is the line's W- code, or null for a new one. Locks the request, so two writers adding
-- lines to it get distinct line numbers.
create or replace function demand_line_insert(p_request_id text, p_ref text, p_line jsonb) returns jsonb
language plpgsql as $$
declare
  r crm_bulk_demand := jsonb_populate_record(null::crm_bulk_demand, p_line);
  v2 jsonb := coalesce(p_line->'v2', '{}'::jsonb);
  line_id text := coalesce(nullif(p_line->>'id', ''), 'btd_' || gen_random_uuid());
  line_ref text; next_no integer; cat crm_product_catalogue;
  qmin numeric := (v2->>'qty_min')::numeric; qmax numeric := (v2->>'qty_max')::numeric;
  qunit text := nullif(v2->>'qty_unit', ''); qsource text := nullif(v2->>'qty_source', '');
  moved jsonb; req_basis text;
begin
  if nullif(btrim(coalesce(r.buyer, '')), '') is null or nullif(btrim(coalesce(r.wants, '')), '') is null then
    raise exception 'a demand line needs a buyer and a wants line';
  end if;
  select basis into req_basis from crm_demand_requests where id = p_request_id for update;
  if not found then raise exception 'no demand request %', p_request_id; end if;
  select coalesce(max(line_no), 0) + 1 into next_no from crm_bulk_listings where request_id = p_request_id;
  line_ref := coalesce(p_ref, demand_ref_new());
  moved := bulk_demand_moved_spec(r);
  -- a request's structured volume is its quantity when the writer gave no min and max
  if qmin is null and qmax is null and moved->>'intent' = 'request' and r.volume > 0
     and r.volume_unit in ('packs', 'modules', 'cells', 'kWh', 'MWh', 'systems', 'tonnes') then
    qmin := r.volume; qmax := r.volume; qunit := r.volume_unit;
    qsource := case when moved->>'basis' = 'estimated' then 'us' else 'buyer' end;
  end if;
  if qmin is null and qmax is null then qunit := null; qsource := null; end if;
  select * into cat from crm_product_catalogue where id = nullif(v2->>'catalogue_id', '');
  insert into crm_bulk_listings (id, kind, party, company_id, person_id, contact, email, summary, quantity, location, note,
    status, closed_reason, observed_on, source_kind, source_id, source_thread, source_label, source_url, source_quote,
    match_hash, spec, context, created_at, updated_at, lane, ref, request_id, line_no, qty_min, qty_max, qty_unit,
    qty_source, catalogue_id, product_family, generation, powertrain, unit_kwh, part_lot_ok, substitutes)
  values (line_id, 'demand', r.buyer, r.company_id, r.person_id, r.contact, r.email, r.wants, r.quantity, r.location, r.note,
    case when coalesce(req_basis, 'stated') <> 'stated' then 'closed' else coalesce(r.status, 'open') end,
    case when coalesce(req_basis, 'stated') <> 'stated' then 'research_profile' else r.closed_reason end, r.observed_on, r.source_kind, r.source_id, r.source_thread, r.source_label,
    r.source_url, r.source_quote, r.match_hash, coalesce(r.spec, '{}'::jsonb) || moved, coalesce(r.context, '{}'::jsonb),
    coalesce(r.created_at, now()), coalesce(r.updated_at, now()), nullif(p_line->>'lane', ''), line_ref, p_request_id,
    next_no, qmin, qmax, qunit, qsource, cat.id, nullif(v2->>'product_family', ''),
    coalesce(nullif(v2->>'generation', ''), cat.generation), coalesce(nullif(v2->>'powertrain', ''), cat.powertrain),
    (v2->>'unit_kwh')::numeric, (v2->>'part_lot_ok')::boolean, nullif(v2->>'substitutes', ''));
  return jsonb_build_object('id', line_id, 'ref', line_ref, 'line_no', next_no);
end $$;

create or replace function demand_request_lines(p_request_id text) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', ref, 'line_no', line_no) order by line_no), '[]'::jsonb)
  from crm_bulk_listings where request_id = p_request_id
$$;

create or replace function demand_request_create(p_header jsonb, p_lines jsonb) returns jsonb
language plpgsql as $$
declare
  h jsonb := coalesce(p_header, '{}'::jsonb);
  first_line crm_bulk_demand;
  skey text := nullif(h->>'source_key', '');
  req crm_demand_requests;
  line jsonb; ref0 text; result jsonb := '[]'::jsonb; req_basis text; req_channel text;
begin
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'a demand request needs at least one line';
  end if;
  if skey is not null then
    -- the same source, imported again: the request it made, nothing added
    perform pg_advisory_xact_lock(hashtext('demand_request:' || skey));
    select * into req from crm_demand_requests where crm_demand_requests.source_key = skey;
    if found then
      return jsonb_build_object('request_id', req.id, 'request_ref', req.ref, 'created', false,
                                'lines', demand_request_lines(req.id));
    end if;
  end if;
  first_line := jsonb_populate_record(null::crm_bulk_demand, p_lines->0);
  req_channel := coalesce(nullif(h->>'channel', ''), demand_channel_from_source(first_line.source_kind, first_line.source_label));
  req_basis := coalesce(nullif(h->>'basis', ''), case when req_channel = 'research' then 'researched' else 'stated' end);
  if req_basis not in ('stated', 'researched', 'inferred') then raise exception 'basis % is not stated, researched or inferred', req_basis; end if;
  if req_basis = 'researched' and coalesce(nullif(h->>'evidence_url', ''), first_line.source_url) is null then
    raise exception 'a researched request needs evidence_url';
  end if;
  if req_basis = 'inferred' and coalesce(nullif(h->>'evidence_quote', ''), first_line.source_quote) is null then
    raise exception 'an inferred request needs evidence_quote (the reasoning)';
  end if;
  ref0 := demand_ref_new();
  insert into crm_demand_requests (ref, company_id, person_id, total_quantity, batch_rule, price_rule, needed_by, conditions,
      channel, channel_detail, evidence_url, evidence_quote, owner, follows_request_id, asked_on, source_key,
      basis, evidence_checked_on)
  values (ref0,
    coalesce(nullif(h->>'company_id', ''), first_line.company_id), coalesce(nullif(h->>'person_id', ''), first_line.person_id),
    coalesce(nullif(h->>'total_quantity', ''), first_line.quantity), nullif(h->>'batch_rule', ''), nullif(h->>'price_rule', ''),
    coalesce((h->>'needed_by')::date, first_line.needed_by), nullif(h->>'conditions', ''),
    req_channel,
    coalesce(nullif(h->>'channel_detail', ''), first_line.source_label),
    coalesce(nullif(h->>'evidence_url', ''), first_line.source_url),
    coalesce(nullif(h->>'evidence_quote', ''), first_line.source_quote),
    coalesce(nullif(h->>'owner', ''), 'Alex'), nullif(h->>'follows_request_id', ''),
    coalesce((h->>'asked_on')::date, first_line.observed_on), skey,
    req_basis, (h->>'evidence_checked_on')::date)
  returning * into req;
  for line in select value from jsonb_array_elements(p_lines) loop
    result := result || demand_line_insert(req.id, case when jsonb_array_length(result) = 0 then ref0 end, line);
  end loop;
  return jsonb_build_object('request_id', req.id, 'request_ref', req.ref, 'created', true, 'lines', result);
end $$;

create or replace function demand_request_add_line(p_request_id text, p_line jsonb) returns jsonb
language sql as $$ select demand_line_insert(p_request_id, null, p_line) $$;

commit;
