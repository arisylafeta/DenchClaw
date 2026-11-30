-- Last Heard From rebuilt (30 Nov 2026): the last time they got in touch with us.
--   crm_company_contact: genuine two-way contact per company. Human inbound email (auto-replies, out-of-office notices and bounces
--   excluded), inbound WhatsApp, received interactions, Bulk Trades activity logged as a received mail/whatsapp or a call, held
--   meetings, and offer touches by call/whatsapp/phone/meeting. Campaign link clicks (scanner traffic) and auction views are NOT contact.
--   last_heard_from_on = latest of: that contact, platform account sign-UP date (not later sign-ins), marketplace sourcing request or
--   saved search, platform enquiry, bid or offer (Trades Preview offer with an amount, auction offer). Blank = never.
--   D2/D3 "convo" now reads crm_company_contact, so an auto-reply no longer makes a company D2. Idempotent.
begin;

create or replace view crm_company_contact as
with human as (
  select m.id, m.sent_at, m.company_id, m.from_person_id from mail_message m
  where m.direction = 'inbound' and m.crm_visible and m.campaign_id is null and m.sent_at is not null
    and coalesce(m.from_email, '') !~* '@rebattery\.io$'
    and coalesce(m.subject, '') !~* '^\s*((re|fw|fwd):\s*)*(automatic reply|automatyczna|auto-?reply|autoreply|out of office|abwesenheit|undeliverable|delivery status|mail delivery|returned mail|failure notice|delivery has failed)'
    and coalesce(m.body_text, m.body_preview, '') !~* 'out of (the )?office|outside of our office hours|automatic reply|auto-?reply|automatyczna odpowied|richiesta è stata ricevuta|delivery has failed|undeliverable|mailer-daemon'
), ev as (
  select h.company_id, h.sent_at ts from human h where h.company_id is not null
  union all select p.company_id, h.sent_at from human h join crm_people p on p.id = h.from_person_id where p.company_id is not null
  union all select coalesce(wl.company_id, wp.company_id), m.occurred_at from whatsapp_message m
    join whatsapp_identity_link wl on wl.identity_id = m.sender_identity_id and wl.valid_to is null
    left join crm_people wp on wp.id = wl.person_id
    where m.direction = 'inbound' and m.deleted_at is null
  union all select ci.company_id, ci.occurred_at from crm_interactions ci where ci.direction = 'Received' and ci.company_id is not null
    and (ci.email_message_id is null or ci.email_message_id in (select id from human))
  union all select p.company_id, ci.occurred_at from crm_interactions ci join crm_people p on p.id = ci.person_id
    where ci.direction = 'Received' and p.company_id is not null
    and (ci.email_message_id is null or ci.email_message_id in (select id from human))
  union all select l.company_id, a.occurred_at from crm_bulk_listing_activity a join crm_bulk_listings l on l.id = a.bulk_listing_id
    where l.company_id is not null and (a.kind = 'call' or (a.kind in ('mail', 'whatsapp')
      and (a.data->>'direction' = 'inbound' or a.data->>'state' = 'received')))
  union all select p.company_id, a.occurred_at from crm_bulk_listing_activity a join crm_people p on p.id = a.person_id
    where p.company_id is not null and (a.kind = 'call' or (a.kind in ('mail', 'whatsapp')
      and (a.data->>'direction' = 'inbound' or a.data->>'state' = 'received')))
  union all select p.company_id, e.start_at from crm_calendar_events e
    join crm_calendar_event_attendees a on a.event_id = e.id join crm_people p on p.id = a.person_id
    where p.company_id is not null and e.start_at < now()
  union all select o.company_id, o.last_touch_on::timestamptz from crm_bulk_offers o
    where o.company_id is not null and o.last_touch_on is not null and o.last_touch_via ~* '(whatsapp|call|phone|meeting)'
)
select company_id, max(ts) as last_contact_at from ev where company_id is not null and ts is not null group by company_id;

create or replace function crm_refresh_last_heard() returns void language plpgsql as $f$
begin
  perform set_config('rebattery.last_heard_refresh', 'on', true);
  with signup as (
    select p.company_id, max(pa.auth_created_at) ts
    from crm_platform_accounts pa join crm_people p on p.id = pa.person_id
    where pa.review_status <> 'rejected' and p.company_id is not null and pa.auth_created_at is not null group by 1
  ), enq as (
    select p.company_id, max(q.created_at) ts, min(q.created_at) first_ts
    from crm_platform_enquiries q join crm_people p on lower(p.email) = q.email where p.company_id is not null group by 1
  ), offers as (
    select company_id, max(ts) ts from (
      select e.company_id, e.last_bid_at ts from crm_buyer_engagement e where e.last_bid_at is not null
      union all select p.company_id, ap.last_activity_at from crm_bulk_trade_auction_people ap
        join crm_people p on p.id = ap.person_id where ap.offer_count > 0 and p.company_id is not null
    ) x group by 1
  ), plat as (
    select p.company_id, max(pa.last_sign_in_at) last_in
    from crm_platform_accounts pa join crm_people p on p.id = pa.person_id
    where pa.review_status <> 'rejected' and p.company_id is not null and pa.last_sign_in_at is not null group by 1
  ), mailfirst as (
    select company_id, min(ts) first_mail from (
      select m.company_id, m.sent_at ts from mail_message m
        where m.crm_visible and m.campaign_id is null and m.company_id is not null and m.sent_at is not null
      union all select p.company_id, m.sent_at from mail_message m join crm_people p on p.id = m.person_id
        where m.crm_visible and m.campaign_id is null and p.company_id is not null and m.sent_at is not null
    ) x group by 1
  ), firstc as (
    select company_id, min(ts) first_ts from (
      select company_id, first_ts ts from enq
      union all select company_id, first_mail from mailfirst
      union all select p.company_id, pa.auth_created_at from crm_platform_accounts pa join crm_people p on p.id = pa.person_id
        where pa.review_status <> 'rejected' and p.company_id is not null and pa.auth_created_at is not null
      union all select ci.company_id, ci.occurred_at from crm_interactions ci where ci.company_id is not null and ci.occurred_at is not null
      union all select l.company_id, a.occurred_at from crm_bulk_listing_activity a join crm_bulk_listings l on l.id = a.bulk_listing_id
        where a.kind in ('mail', 'whatsapp', 'call') and l.company_id is not null
      union all select coalesce(wl.company_id, wp.company_id), min(m.occurred_at) from whatsapp_message m
        join whatsapp_identity_link wl on wl.identity_id = m.sender_identity_id and wl.valid_to is null
        left join crm_people wp on wp.id = wl.person_id
        where m.deleted_at is null and coalesce(wl.company_id, wp.company_id) is not null group by 1
    ) y where ts is not null group by 1
  ), calc as (
    select c.id,
      (greatest(cc.last_contact_at, su.ts, en.ts, off.ts) at time zone 'UTC')::date as d,
      (pl.last_in at time zone 'UTC')::date as plat_d,
      (least(fc.first_ts, greatest(cc.last_contact_at, su.ts, en.ts, off.ts)) at time zone 'UTC')::date as first_d
    from crm_companies c
    left join crm_company_contact cc on cc.company_id = c.id
    left join signup su on su.company_id = c.id
    left join enq en on en.company_id = c.id
    left join offers off on off.company_id = c.id
    left join plat pl on pl.company_id = c.id
    left join firstc fc on fc.company_id = c.id
  )
  update crm_companies c set last_heard_from_on = calc.d, last_platform_active_on = calc.plat_d, first_contact_on = calc.first_d,
    days_since_heard_from = case when calc.d is null then null else greatest(current_date - calc.d, 0) end
  from calc
  where c.id = calc.id
    and (c.last_heard_from_on is distinct from calc.d or c.last_platform_active_on is distinct from calc.plat_d
      or c.first_contact_on is distinct from calc.first_d
      or c.days_since_heard_from is distinct from case when calc.d is null then null else greatest(current_date - calc.d, 0) end);
end $f$;

CREATE OR REPLACE FUNCTION public.crm_refresh_buyer_outreach_tiers()
 RETURNS TABLE(tier text, companies bigint)
 LANGUAGE plpgsql
AS $tier$
begin
  perform set_config('rebattery.outreach_tier_refresh', 'on', true);

  perform crm_refresh_last_heard();

  drop table if exists outreach_tier_calc;
  create temp table outreach_tier_calc on commit drop as
  with pool as (
    select c.*, (coalesce(c.relationship_stage, '') = 'Excluded'
                 or coalesce(c.buyer_workstream_status, '') = 'Excluded') as is_excluded
    from crm_companies c
    where coalesce(c.domain, '') <> 'rebattery.io' and c.name <> 'ReBattery'
      and (
        c.customer
        or crm_company_is_buyer_purpose(c)
        or upper(coalesce(c.platform_role, '')) = 'BUYER'
        or c.buyer_tier is not null
        or c.buyer_stage in ('Responded', 'In conversation', 'Qualified', 'Bidding', 'Customer')
        or (coalesce(c.platform_role, '') = '' and (
          c.buyer_stage is not null
          or exists (select 1 from buyer_interest i where i.company_id = c.id
                     and i.kind in ('ask', 'bought', 'interest', 'standing', 'saved_search'))
          or exists (select 1 from crm_bulk_offers o where o.company_id = c.id and o.role = 'counterparty')
          or exists (select 1 from crm_bulk_listings l where l.company_id = c.id and l.kind = 'demand')))
      )
  ), facts as (
    select p.id, p.is_excluded,
      coalesce(p.source in ('Inbound', 'Supabase import', 'Email mining', 'Referral'), false) as is_inbound,
      coalesce(p.customer or p.buyer_stage = 'Customer'
        or exists (select 1 from crm_bulk_offers o where o.company_id = p.id and o.role = 'counterparty'
                   and o.stage in ('signed', 'invoiced', 'paid', 'complete'))
        or exists (select 1 from crm_bulk_listings l where l.company_id = p.id and l.kind = 'demand'
                   and l.closed_reason = 'bought_from_us')
        or exists (select 1 from crm_bulk_listings l join crm_bulk_offers o on o.bulk_listing_id = l.id
                   where l.kind = 'supply' and l.company_id = p.id and o.role = 'counterparty'
                   and o.stage in ('signed', 'invoiced', 'paid', 'complete')), false) as transacted,
      exists (select 1 from crm_people pe where pe.company_id = p.id
              and (coalesce(pe.email, '') <> '' or coalesce(pe.phone, '') <> '')) as has_contact,
      coalesce(p.country, '') <> '' as has_location,
      coalesce(exists (select 1 from crm_company_contact cc where cc.company_id = p.id)
        or exists (select 1 from buyer_interest i where i.company_id = p.id
                   and array_to_string(i.source_refs, ' ') like '%whatsapp:%'), false) as convo,
      coalesce(e.last_in_at is not null or coalesce(e.meetings, 0) > 0
        or p.buyer_stage in ('Responded', 'In conversation', 'Qualified', 'Bidding', 'Customer')
        or p.relationship_stage in ('Engaged', 'Active')
        or exists (select 1 from whatsapp_message m
                   join whatsapp_identity_link wl on wl.identity_id = m.sender_identity_id and wl.valid_to is null
                   left join crm_people wp on wp.id = wl.person_id
                   where m.direction = 'inbound' and coalesce(wl.company_id, wp.company_id) = p.id)
        or exists (select 1 from crm_bulk_listing_activity a join crm_people ap on ap.id = a.person_id
                   where ap.company_id = p.id and a.kind in ('whatsapp', 'call'))
        or exists (select 1 from crm_bulk_offers o where o.company_id = p.id
                   and o.last_touch_via ~* '(whatsapp|call|phone|meeting)')
        or exists (select 1 from buyer_interest i where i.company_id = p.id
                   and array_to_string(i.source_refs, ' ') like '%whatsapp:%'), false) as spoken
    from pool p left join crm_buyer_engagement e on e.company_id = p.id
  )
  select f.id,
    case when transacted then 'D1'
         when is_excluded then 'D5'
         when convo and has_contact and has_location then 'D2'
         when convo or is_inbound then 'D3'
         when has_contact and has_location then 'D4'
         else 'D5' end as new_tier,
    case when transacted then 'Customer: transacted with us'
         when is_excluded then 'Excluded from outreach'
         else concat_ws('; ',
           nullif(concat_ws(', ', case when convo then 'replied' when is_inbound then 'inbound enquiry, no logged conversation' end, case when has_contact then 'contact' end,
             case when has_location then 'location' end), ''),
           'missing ' || nullif(concat_ws(', ', case when not convo then 'reply' end,
             case when not has_contact then 'contact' end, case when not has_location then 'location' end), ''))
    end as new_reason
  from facts f;

  update crm_companies c set customer = true
  from outreach_tier_calc t where c.id = t.id and t.new_tier = 'D1' and not c.customer;

  update crm_companies c set outreach_tier = t.new_tier, outreach_tier_reason = t.new_reason
  from outreach_tier_calc t
  where c.id = t.id and not c.outreach_tier_manual
    and (c.outreach_tier is distinct from t.new_tier or c.outreach_tier_reason is distinct from t.new_reason);

  update crm_companies c set outreach_tier = null, outreach_tier_reason = null
  where c.outreach_tier is not null and not c.outreach_tier_manual
    and not exists (select 1 from outreach_tier_calc t where t.id = c.id);

  perform crm_refresh_active_deal();
  perform set_config('rebattery.outreach_tier_refresh', 'off', true);
  return query select c.outreach_tier, count(*) from crm_companies c
    where c.outreach_tier is not null group by 1 order by 1;
end $tier$;


select * from crm_refresh_buyer_outreach_tiers();

insert into crm_data_migrations (id) values ('143_last_heard_inbound_rule') on conflict do nothing;

commit;
