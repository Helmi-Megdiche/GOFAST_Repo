-- #733: a ceiling of SMS a day for the whole platform, as 0159 does for the e-mails. PROVISIONAL (not in the cahier).
--
-- * `core.sms_sends` holds no phone, no text and no row id: the kind and the time only. The worker alone reads and writes it.
-- * A full ceiling raises the `smsHeld` alert of 0195 (`core.sms_held_alert`, reason `quota`): no new kind, no new definer.

create table core.sms_sends (
  id uuid primary key default gen_random_uuid(),
  kind text not null constraint sms_sends_kind check (kind in ('code', 'notice', 'campaign')),
  sent_at timestamptz not null
);
create index sms_sends_sent_at on core.sms_sends (sent_at);
alter table core.sms_sends enable row level security;
alter table core.sms_sends force row level security;
revoke all on core.sms_sends from public;
grant select, insert, delete on core.sms_sends to fastgo_worker;
create policy worker_all on core.sms_sends for all to fastgo_worker using (true) with check (true);
