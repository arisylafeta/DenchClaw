-- Demand v2, phase 3: a deal paid against a demand line fills it (CRM demand plan, 17 Dec 2026).
--
-- When an offer that links a demand line (the offer is on the line, or points to it as counterpart) moves to paid or
-- complete (an offer written already paid, as an import or a backfill does, or put back to paid when a listing reopens,
-- changes nothing):
--   a standing line (Repeat, or a standing ask not yet reviewed for Repeat) stays open; the deal is a fill on it and
--   the buyer's last confirmation moves to today;
--   any other open line closes as Filled (bought_from_us) once the paid quantity covers the buyer's quantity, or at
--   once when the buyer gave no quantity. Paid quantities count only in the line's own unit (demand_line_paid, 143);
--   a deal whose quantity cannot be told leaves a line with a quantity open. A part fill keeps the line open with its
--   remaining quantity (demand_v). The line is locked first, so two payments at once both count.
-- Needs migration 143 AND its backfill (scripts/rebattery/demand_v2_backfill.py --apply): the trigger does nothing for a
-- line whose demand_status is still null, so on a database where the backfill has not run no paid deal would fill
-- anything. Additive and idempotent; apply after a backup and explicit approval. The offers table is locked first so
-- lock_timeout covers the wait for creating the trigger.
begin;
set local lock_timeout = '3s';

lock table crm_bulk_offers in share row exclusive mode;

-- Refuse to run before the backfill: a line with no demand_status would never be filled by a paid deal.
do $$
declare missing bigint;
begin
  select count(*) into missing from crm_bulk_listings where kind = 'demand' and demand_status is null;
  if missing > 0 then
    raise exception 'run demand_v2_backfill.py --apply before 144: % demand rows have no demand_status', missing;
  end if;
end $$;

-- Lock order: this trigger locks an offer, then its line (for update below). crm_bulk_listing_close_repoint locks the
-- listing, then its offers. Two such writes at once can deadlock: rare, Postgres aborts one transaction, and the
-- write can be retried.
create or replace function crm_bulk_offers_fill_demand() returns trigger language plpgsql as $$
declare line record; paid numeric; wanted numeric;
begin
  if NEW.role <> 'counterparty' or NEW.stage not in ('paid', 'complete') then return NEW; end if;
  -- a deal moving forward to paid; a stage put back (reopening a listing restores lost offers) is no new payment
  if OLD.stage is not null and OLD.stage not in ('candidate', 'offered', 'negotiating', 'contract_out', 'signed', 'invoiced') then
    return NEW;
  end if;
  select l.id, demand_is_standing(l.repeat, l.spec) as standing, l.demand_status,
    l.qty_min, l.qty_max, l.qty_source into line
  from crm_bulk_listings l
  where l.kind = 'demand' and l.id in (NEW.bulk_listing_id, NEW.counterpart_id)
  order by (l.id = NEW.bulk_listing_id) desc limit 1
  for update;
  if line.id is null or line.demand_status is distinct from 'open' then return NEW; end if;
  if line.standing then
    update crm_bulk_listings set last_confirmed_on = greatest(coalesce(last_confirmed_on, current_date), current_date)
    where id = line.id;
    return NEW;
  end if;
  wanted := case when coalesce(line.qty_source, 'buyer') = 'buyer' then coalesce(line.qty_max, line.qty_min) end;
  select p.paid_qty into paid from demand_line_paid(line.id) p;
  -- no quantity asked: one paid deal fills it; a quantity asked but none that converts on the deals: it stays open
  if wanted is null or paid >= wanted then
    update crm_bulk_listings set status = 'closed', closed_reason = 'bought_from_us', updated_at = now()
    where id = line.id and status <> 'closed';
  end if;
  return NEW;
end $$;

drop trigger if exists crm_bulk_offers_fill_demand on crm_bulk_offers;
create trigger crm_bulk_offers_fill_demand after update of stage on crm_bulk_offers
  for each row execute function crm_bulk_offers_fill_demand();

commit;
