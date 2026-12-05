-- Relay's checker (scripts/rebattery/relay_check_drafts.py): a second model reads each unsent draft against the email,
-- the person's history and the stock, and records what a careful reader would flag before Alex approves it. The result
-- belongs to one version of the draft (checked_version = the draft's mail updated_at); an edit makes it out of date.
-- Additive and idempotent.
alter table relay_draft add column if not exists checks jsonb;
alter table relay_draft add column if not exists checked_version text;
