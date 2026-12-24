-- CLX4 (R904, CMD-06, ADM5, FIN-07): the e-mails leave through a provider whose free plan has a daily limit, so they are counted before they leave.
--
-- * Past the limit the provider may hold a message in its own queue and give no error: a sign-in code would arrive too late. PROVISIONAL (team
--   choice): a rolling 24 hours, and a share of the limit per kind, so that a code is the last to wait.
-- * `core.email_sends` holds no address and no row id: the kind and the time only. The worker alone reads and writes it.
-- * `emailsHeld` joins the alert kinds (the list of 0154, one more): one alert a Tunis day and reason, for Exploitation.
-- * A held reminder e-mail (FIN-07) goes back to the queue with its try, and the pass goes on with the SMS only.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.email_sends (
  id uuid primary key default gen_random_uuid(),
  kind text not null constraint email_sends_kind check (kind in ('code', 'invitation', 'notice')),
  sent_at timestamptz not null
);
create index email_sends_sent_at on core.email_sends (sent_at);
alter table core.email_sends enable row level security;
alter table core.email_sends force row level security;
revoke all on core.email_sends from public;
grant select, insert, delete on core.email_sends to fastgo_worker;
create policy worker_all on core.email_sends for all to fastgo_worker using (true) with check (true);

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding',
         'driverUnavailable',
         'emailsHeld'));
grant insert (kind, rule, recipient_role, entity, details, dedupe_key, created_at) on gestion.staff_alerts to fastgo_order_writer;
create policy order_writer_insert on gestion.staff_alerts for insert to fastgo_order_writer with check (kind = 'emailsHeld');

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.email_held_alert(p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null or p_reason is null or p_reason not in ('quota', 'refused', 'down') then
    raise exception 'the reason or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, details, dedupe_key, created_at)
  values ('emailsHeld', 'R904', 'operations', 'mail', jsonb_build_object('reason', p_reason),
          'mail:held:' || p_reason || ':' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
  on conflict do nothing;
end $$;
revoke execute on function core.email_held_alert(text, timestamptz) from public;
grant execute on function core.email_held_alert(text, timestamptz) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the reminders of the unpaid invoices (FIN-07) ----------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

drop function gestion.invoice_reminder_claim(timestamptz, timestamptz);
-- 0130's claim with `p_email`: false gives an SMS only, for a pass whose e-mails are held. The default keeps 0130's answer.
create function gestion.invoice_reminder_claim(p_pass timestamptz, p_at timestamptz, p_email boolean default true)
  returns table (id uuid, channel text, address text, locale text, number text, due_millimes bigint, due_on text, overdue boolean)
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
#variable_conflict use_column
declare
  v record;
begin
  if p_pass is null or p_at is null then
    raise exception 'the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  -- One statement tests the rules and reads what is sent, so the two never differ. The invoice is locked too: what is due is the value
  -- behind the lock, and an invoice being paid at this moment is skipped until the next pass.
  select m.id, m.channel, r.address, r.locale, i.number, i.due_millimes, i.due_on into v
    from gestion.invoice_reminder_messages m
    join gestion.invoices i on i.id = m.invoice_id
   cross join lateral gestion.invoice_reminder_recipients(i.company_id) r
   where m.status = 'queued' and (m.last_try_at is null or m.last_try_at < p_pass)
     and (p_email or m.channel = 'sms')
     and r.account_id = m.account_id and r.channel = m.channel
     and i.due_millimes > 0 and gestion.invoice_remindable(m.invoice_id)
     and not exists (select 1 from gestion.invoice_reminder_messages l where l.invoice_id = m.invoice_id and l.step > m.step)
   order by m.created_at, m.id
   limit 1
     for update of m, i skip locked;
  if not found then
    return;
  end if;
  update gestion.invoice_reminder_messages m set status = 'sending', attempts = m.attempts + 1, last_try_at = p_at where m.id = v.id;
  return query select v.id, v.channel, v.address, v.locale, v.number, v.due_millimes, to_char(v.due_on, 'YYYY-MM-DD'),
                      (p_at at time zone 'Africa/Tunis')::date > v.due_on;
end $$;
revoke execute on function gestion.invoice_reminder_claim(timestamptz, timestamptz, boolean) from public;
grant execute on function gestion.invoice_reminder_claim(timestamptz, timestamptz, boolean) to fastgo_worker;

-- 0130's function with one more outcome, `held`: nothing left and it is not the message's fault, so it is queued again with its try given back.
-- What the send gave: `sent`; `refused`, the provider did not take the message, so it may be tried again (three tries); `unknown`, it may have
-- left, so it is given up. `sent` is also recorded on a row already given up (the send was only slow).
create or replace function gestion.invoice_reminder_done(p_id uuid, p_outcome text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  if p_at is null or p_outcome is null or p_outcome not in ('sent', 'refused', 'unknown', 'held') then
    raise exception 'the outcome or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  if p_outcome = 'sent' then
    update gestion.invoice_reminder_messages m set status = 'sent', sent_at = p_at
     where m.id = p_id and m.status in ('sending', 'failed');
  elsif p_outcome = 'held' then
    update gestion.invoice_reminder_messages m set status = 'queued', attempts = greatest(m.attempts - 1, 0)
     where m.id = p_id and m.status = 'sending';
  else
    update gestion.invoice_reminder_messages m
       set status = case when p_outcome = 'refused' and m.attempts < 3 then 'queued' else 'failed' end
     where m.id = p_id and m.status = 'sending';
  end if;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
