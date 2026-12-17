import "server-only";
import { queryPg } from "./postgres";
import { sinceLastReply, type WaChat } from "./relay-whatsapp-core";

/**
 * WhatsApp on Alex's morning list: his one-to-one chats where the other person wrote last, in the last three weeks, and
 * nobody has answered since (on WhatsApp, or by email to the same person). Each with who it is when the CRM knows (a
 * linked contact, else a CRM person with that phone number) and their messages since Alex last wrote. Read only; WhatsApps
 * are never sent from here.
 */
export async function whatsappWaiting(days = 21): Promise<WaChat[]> {
  const chats = await queryPg<{ thread_id: string; phone: string | null; display_name: string | null; email: string | null; full_name: string | null; company: string | null; waiting_since: string }>(
    `with t as (
       select t.id, t.identity_id, max(m.occurred_at) filter (where m.direction = 'inbound') as last_in,
              max(m.occurred_at) filter (where m.direction = 'outbound') as last_out
         from whatsapp_thread t join whatsapp_message m on m.thread_id = t.id and m.deleted_at is null
        where t.kind = 'direct' group by t.id, t.identity_id)
     select t.id as thread_id, i.e164 as phone, nullif(i.display_name, '') as display_name, p.email, p.full_name, c.name as company,
            (select min(m.occurred_at) from whatsapp_message m where m.thread_id = t.id and m.direction = 'inbound' and m.deleted_at is null
               and m.occurred_at > coalesce(t.last_out, '-infinity'::timestamptz))::text as waiting_since
       from t join whatsapp_identity i on i.id = t.identity_id
       left join lateral (
         select p.* from crm_people p
          where p.id in (select l.person_id from whatsapp_identity_link l where l.identity_id = i.id and (l.valid_to is null or l.valid_to > now()) and l.person_id is not null)
             or (i.e164 is not null and length(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g')) >= 9
                 and right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 9) = right(regexp_replace(i.e164, '[^0-9]', '', 'g'), 9))
          order by (p.id in (select l.person_id from whatsapp_identity_link l where l.identity_id = i.id)) desc limit 1) p on true
       left join crm_companies c on c.id = p.company_id
      where t.last_in > coalesce(t.last_out, '-infinity'::timestamptz) and t.last_in > now() - make_interval(days => $1)
        and coalesce(lower(p.email), '') not like '%@rebattery.io'
        -- answered by email since their last WhatsApp
        and not (p.email is not null and exists (select 1 from mail_message o where o.direction = 'outbound' and o.state = 'accepted'
              and coalesce(o.sent_at, o.accepted_at) > t.last_in and lower(p.email) = any(select lower(a) from unnest(o.to_emails) a)))
      order by t.last_in desc limit 40`, [days]);
  if (!chats.length) return [];
  const rows = await queryPg<{ thread_id: string; at: string; inbound: boolean; text: string | null; file: boolean }>(
    `select thread_id, occurred_at::text as at, direction = 'inbound' as inbound, body as text, attachment is not null and attachment::text <> 'null' as file
       from whatsapp_message where thread_id = any($1) and deleted_at is null and occurred_at > now() - interval '60 days' order by occurred_at`,
    [chats.map((c) => c.thread_id)]);
  const byThread = new Map<string, typeof rows>();
  for (const r of rows) byThread.set(r.thread_id, [...(byThread.get(r.thread_id) ?? []), r]);
  return chats.map((c) => ({
    thread_id: c.thread_id, phone: c.phone, name: c.full_name ?? c.display_name, email: c.email?.toLowerCase() ?? null, company: c.company,
    waiting_since: c.waiting_since, messages: sinceLastReply(byThread.get(c.thread_id) ?? []),
  })).filter((c) => c.messages.length);
}
