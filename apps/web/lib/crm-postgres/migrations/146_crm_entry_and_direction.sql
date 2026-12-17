-- CRM entry and message direction (CRM demand plan, 17 Dec 2026): "How records get into the CRM" and "Activity".
--
-- 1. Direction on every email and WhatsApp activity row. crm_bulk_listing_activity keeps its direction only inside
--    data (41 of 417 mail and WhatsApp rows), so it gets a direction column (inbound or outbound). The rows say which
--    message they describe (ref_id, or a message id inside data); the direction is that message's own direction, which
--    the mail and WhatsApp sync set from the sender against our own addresses. Backfill uses that join only: a row
--    that names no stored message stays null, because a direction typed into data has been wrong before. New rows
--    take the message's direction, else the direction or state the writer stated.
--    crm_interactions already carries Sent, Received or Internal on every email row, and WhatsApp is not written there.
-- 2. Prospect to Active. A company in account_state 'prospect' becomes 'active' on its first inbound email or
--    WhatsApp. Every inbound passes through an insert on mail_message (Gmail sync and Postmark inbound) or
--    whatsapp_message, so the rule is a trigger on those two tables; it also fires when the direction or the sender
--    is filled in later. Archived companies are never moved. Only the buyer's own inbound word counts: nothing here
--    touches last_confirmed_on on a demand line, which only a person or a deal confirms.
-- Needs migrations 050 (mail), 143 (account_state) and the WhatsApp tables. Additive and idempotent; no existing
-- company is changed. Apply after a backup and explicit approval.
begin;
set local lock_timeout = '3s';

alter table crm_bulk_listing_activity add column if not exists direction text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_bulk_listing_activity_direction_check') then
    alter table crm_bulk_listing_activity add constraint crm_bulk_listing_activity_direction_check
      check (direction in ('inbound', 'outbound'));
  end if;
end $$;

-- The direction of the stored message an activity row describes, or null when it names none or the copies disagree
-- (the same Gmail id sits in two mailboxes, one that sent it and one that received it).
create or replace function crm_activity_direction(p_kind text, p_ref_kind text, p_ref_id text, p_data jsonb)
returns text language sql stable as $$
  select case p_kind
    when 'mail' then coalesce(
      (select m.direction from mail_message m where p_ref_kind = 'email' and m.id = p_ref_id),
      (select m.direction from mail_message m where m.id = p_data->>'source_message_id'),
      (select case when count(distinct m.direction) = 1 then min(m.direction) end
         from mail_message m where m.gmail_message_id = p_data->>'gmail_message_id'))
    when 'whatsapp' then coalesce(
      (select w.direction from whatsapp_message w where w.id = p_data->>'whatsapp_message_id'),
      (select w.direction from whatsapp_message w
        where p_data->>'source_ref' like 'whatsapp:message:%' and w.id = substr(p_data->>'source_ref', 18)))
  end
$$;

create or replace function crm_activity_set_direction() returns trigger language plpgsql as $$
begin
  if NEW.direction is null and NEW.kind in ('mail', 'whatsapp') then
    NEW.direction := coalesce(
      crm_activity_direction(NEW.kind, NEW.ref_kind, NEW.ref_id, NEW.data),
      case when NEW.data->>'direction' in ('inbound', 'outbound') then NEW.data->>'direction' end,
      case NEW.data->>'state' when 'received' then 'inbound' when 'sent' then 'outbound' end);
  end if;
  return NEW;
end $$;

drop trigger if exists crm_activity_set_direction on crm_bulk_listing_activity;
create trigger crm_activity_set_direction before insert on crm_bulk_listing_activity
  for each row execute function crm_activity_set_direction();

-- Backfill: the direction is worked out once per row (the lookup is not cheap), only where it is still null, so a
-- second run changes nothing. The fallback by gmail_message_id has no index that starts with that column (the unique
-- one leads with the mailbox owner), so it gets one: mail_message is about 33k rows in the sandbox copy and 417 mail
-- and WhatsApp activity rows need a lookup, and the trigger above uses the same lookup on every new row.
create index if not exists mail_message_gmail_message_idx on mail_message(gmail_message_id)
  where gmail_message_id is not null;

with d as (
  select a.id, crm_activity_direction(a.kind, a.ref_kind, a.ref_id, a.data) as direction
    from crm_bulk_listing_activity a
   where a.kind in ('mail', 'whatsapp') and a.direction is null)
update crm_bulk_listing_activity a set direction = d.direction
  from d where d.id = a.id and d.direction in ('inbound', 'outbound');

-- Prospect to Active. The where clause is the whole rule: archived and active companies are not touched.
create or replace function crm_company_activate(p_company_ids text[]) returns void language sql as $$
  update crm_companies set account_state = 'active', updated_at = now()
   where id = any(p_company_ids) and account_state = 'prospect'
$$;

create or replace function crm_mail_inbound_activates_company() returns trigger language plpgsql as $$
begin
  perform crm_company_activate(array(
    select p.company_id from crm_people p
     where p.company_id is not null and (p.id = NEW.from_person_id or lower(p.email) = lower(NEW.from_email))));
  return NEW;
end $$;

drop trigger if exists crm_mail_inbound_activates_company on mail_message;
create trigger crm_mail_inbound_activates_company after insert or update of direction, from_person_id, from_email
  on mail_message for each row when (NEW.direction = 'inbound')
  execute function crm_mail_inbound_activates_company();

-- The sender is the message's own identity; a one-to-one chat has no sender identity on some rows, so the chat's.
create or replace function crm_whatsapp_inbound_activates_company() returns trigger language plpgsql as $$
begin
  perform crm_company_activate(array(
    select coalesce(l.company_id, p.company_id)
      from whatsapp_identity_link l left join crm_people p on p.id = l.person_id
     where l.valid_to is null and coalesce(l.company_id, p.company_id) is not null
       and l.identity_id = coalesce(NEW.sender_identity_id, (select t.identity_id from whatsapp_thread t where t.id = NEW.thread_id))));
  return NEW;
end $$;

drop trigger if exists crm_whatsapp_inbound_activates_company on whatsapp_message;
create trigger crm_whatsapp_inbound_activates_company after insert or update of direction, sender_identity_id
  on whatsapp_message for each row when (NEW.direction = 'inbound')
  execute function crm_whatsapp_inbound_activates_company();

commit;
