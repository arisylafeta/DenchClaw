-- REB-763 made 'local' an external (team-visible, ownerless) session source in conversation-access.ts,
-- but the ownerless-origin check still rejected it, so every chat list failed with
-- conversation_access_unavailable once a local session was indexed (3 Dec 2026). Applied to live 3 Dec 14:58 UTC.
begin;
alter table hermes_security.conversation_access drop constraint if exists conversation_access_check1;
alter table hermes_security.conversation_access add constraint conversation_access_check1 check (
  (owner_id is not null and creator_id is not null)
  or (owner_id is null and creator_id is null and visibility = 'team'
      and origin in ('discord','whatsapp','cli','tui','telegram','slack','signal','matrix','mattermost','sms','email','cron','webhook','local')));
commit;
