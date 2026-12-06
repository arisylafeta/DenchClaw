-- Relay in Alex's Claude chat: "ok" approves the exact version of a draft he saw (lib/relay-chat-act.ts). Send from the
-- chat only sends drafts whose approved version is still the current one; any change (an edit, a redraft) drops it.
-- approved_note records an "ok anyway" over the checker's notes. Additive and idempotent.
alter table relay_draft add column if not exists approved_version text;
alter table relay_draft add column if not exists approved_at timestamptz;
alter table relay_draft add column if not exists approved_note text;
