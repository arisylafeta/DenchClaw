-- Deleting a person or company ran ON DELETE SET NULL against the frozen Bulk Trades tables.
-- Their statement-level freeze trigger fired even when no frozen row referenced the record,
-- so every People/Company delete failed. Check insert/update/delete per row instead: an
-- untouched frozen table no longer blocks deletes, while any real write to it still fails.
-- Truncate stays statement-level. Repairs still use: set local bulk.allow_frozen_write = 'on'.
begin;
set local lock_timeout = '5s';

create or replace function reject_frozen_bulk_trades_row_write() returns trigger language plpgsql as $$
begin
  if current_setting('bulk.allow_frozen_write', true) = 'on' then
    return coalesce(new, old);
  end if;
  raise exception '% is frozen: Bulk Trades was retired on 22 Oct 2026. Write to the Trades Preview tables (crm_bulk_listings, crm_bulk_listing_fields, crm_bulk_offers, crm_bulk_listing_activity, crm_bulk_thread_links).', tg_table_name
    using errcode = 'read_only_sql_transaction';
end $$;

do $$
declare t text;
begin
  for t in
    select c.relname from pg_trigger g join pg_class c on c.oid = g.tgrelid
     where g.tgname = c.relname || '_frozen' and not g.tgisinternal
  loop
    execute format('drop trigger if exists %I on %I', t || '_frozen', t);
    execute format('create trigger %I before insert or update or delete on %I for each row execute function reject_frozen_bulk_trades_row_write()', t || '_frozen', t);
  end loop;
end $$;

commit;
