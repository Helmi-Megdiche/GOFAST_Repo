-- XA1 (FIN-07, automatic part): the reminders of an unpaid invoice at D+0, D+15 and D+30 after its DUE date, by e-mail and SMS.
--
-- * A step is sent once. A pass queues only the LATEST step reached: after an outage one reminder leaves, the missed ones never.
-- * At most once: the worker claims one message (`sending`), commits, then sends. Only a message the provider refused is tried again; one
--   whose outcome is unknown (a crash, a timeout) ends `failed`, never sent again.
-- * No address, phone or name is stored: they are read at the claim, and the rules (invoice and recipient) are checked again there.
--
-- RV-21: the app reads under RLS and writes nothing; the writers are the definers below, owned by fastgo_invoice_writer, EXECUTE to
-- fastgo_worker only. The clock is passed in (RV-08).
-- PROVISIONAL (XA1): what holds a reminder (TTN rejected, a credit note not issued yet, an open billing claim), the recipients (the company's
-- admins), three tries, and 15 minutes before an unanswered send is given up.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.invoice_reminder_messages (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references gestion.invoices (id),
  step smallint not null,
  account_id uuid not null references core.accounts (id),
  channel text not null,
  status text not null default 'queued',
  attempts integer not null default 0,
  last_try_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  constraint invoice_reminder_messages_once unique (invoice_id, step, account_id, channel),
  constraint invoice_reminder_messages_step check (step in (0, 15, 30)),
  constraint invoice_reminder_messages_channel check (channel in ('email', 'sms')),
  constraint invoice_reminder_messages_status check (status in ('queued', 'sending', 'sent', 'failed')),
  constraint invoice_reminder_messages_attempts check (attempts >= 0),
  constraint invoice_reminder_messages_sent check ((status = 'sent') = (sent_at is not null))
);
create index invoice_reminder_messages_queued on gestion.invoice_reminder_messages (created_at, id) where status = 'queued';

-- ---- RV-21: the finance staff read (DR25), the app writes nothing, nobody deletes ---------------------------------------------------
alter table gestion.invoice_reminder_messages enable row level security;
alter table gestion.invoice_reminder_messages force row level security;
revoke all on gestion.invoice_reminder_messages from public;
grant select (invoice_id, step, channel, status, sent_at) on gestion.invoice_reminder_messages to fastgo_app;
create policy invoice_reminder_messages_select on gestion.invoice_reminder_messages for select to fastgo_app
  using (core.staff_reads_finance());
grant select, insert on gestion.invoice_reminder_messages to fastgo_invoice_writer;
grant update (status, attempts, last_try_at, sent_at) on gestion.invoice_reminder_messages to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.invoice_reminder_messages for all to fastgo_invoice_writer using (true) with check (true);

grant select (email, email_verified_at, notify_email, notify_sms, locale, phone_verified_at) on core.accounts to fastgo_invoice_writer;
grant select ("role") on core.company_members to fastgo_invoice_writer;

-- ---- the two rules, each in one place ------------------------------------------------------------------------------------------------
-- May this invoice be reminded now?
create function gestion.invoice_remindable(p_invoice uuid) returns boolean
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select exists (
    select 1 from gestion.invoices i
     where i.id = p_invoice and i.due_on is not null and i.due_millimes > 0
       and not exists (select 1 from gestion.ttn_submissions t where t.invoice_id = i.id and t.status = 'rejected')
       and not exists (select 1 from gestion.credit_notes c where c.invoice_id = i.id and c.status in ('proposed', 'approved'))
       and not exists (select 1 from gestion.invoice_lines l join core.tickets k on k.order_id = l.order_id
                        where l.invoice_id = i.id and k.category = 'billing' and k.status in ('open', 'to_complete')))
$$;

-- Who is written to for a company, on which channel. A removed membership is already hidden by the writer's RLS policy (0076).
create function gestion.invoice_reminder_recipients(p_company uuid)
  returns table (account_id uuid, channel text, address text, locale text)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select a.id, c.channel, c.address, a.locale
    from core.company_members m
    join core.accounts a on a.id = m.account_id
   cross join lateral (values
          ('email', a.email, a.email_verified_at is not null and a.notify_email),
          ('sms', a.phone_e164, a.phone_verified_at is not null and a.notify_sms)) c (channel, address, wanted)
   where m.company_id = p_company and m.removed_at is null and m."role" = 'admin' and a.status = 'active'
     and c.address is not null and c.wanted
$$;

-- ---- the steps of the worker ---------------------------------------------------------------------------------------------------------
create function gestion.invoice_reminders_queue(p_at timestamptz) returns integer
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_today date;
  v_queued integer;
begin
  if p_at is null then
    raise exception 'the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  v_today := (p_at at time zone 'Africa/Tunis')::date;
  -- The outcome of a send that never answered is unknown: it is given up, never sent again.
  update gestion.invoice_reminder_messages m set status = 'failed'
   where m.status = 'sending' and m.last_try_at < p_at - interval '15 minutes';

  insert into gestion.invoice_reminder_messages (invoice_id, step, account_id, channel, created_at)
  select d.id, d.step, r.account_id, r.channel, p_at
    from (select i.id, i.company_id,
                 case when v_today - i.due_on >= 30 then 30 when v_today - i.due_on >= 15 then 15 else 0 end as step
            from gestion.invoices i
           where i.due_on <= v_today and i.due_millimes > 0) d
   cross join lateral gestion.invoice_reminder_recipients(d.company_id) r
   where gestion.invoice_remindable(d.id)
     and not exists (select 1 from gestion.invoice_reminder_messages m where m.invoice_id = d.id and m.step >= d.step)
  on conflict do nothing;
  get diagnostics v_queued = row_count;
  return v_queued;
end $$;

-- One message, at most one try in the pass that began at `p_pass`. A message that may not leave now stays queued.
create function gestion.invoice_reminder_claim(p_pass timestamptz, p_at timestamptz)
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

-- What the send gave: `sent`; `refused`, the provider did not take the message, so it may be tried again (three tries); `unknown`, it may have
-- left, so it is given up. `sent` is also recorded on a row already given up (the send was only slow).
create function gestion.invoice_reminder_done(p_id uuid, p_outcome text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  if p_at is null or p_outcome is null or p_outcome not in ('sent', 'refused', 'unknown') then
    raise exception 'the outcome or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  if p_outcome = 'sent' then
    update gestion.invoice_reminder_messages m set status = 'sent', sent_at = p_at
     where m.id = p_id and m.status in ('sending', 'failed');
  else
    update gestion.invoice_reminder_messages m
       set status = case when p_outcome = 'refused' and m.attempts < 3 then 'queued' else 'failed' end
     where m.id = p_id and m.status = 'sending';
  end if;
end $$;

revoke execute on function gestion.invoice_remindable(uuid) from public;
revoke execute on function gestion.invoice_reminder_recipients(uuid) from public;
revoke execute on function gestion.invoice_reminders_queue(timestamptz) from public;
revoke execute on function gestion.invoice_reminder_claim(timestamptz, timestamptz) from public;
revoke execute on function gestion.invoice_reminder_done(uuid, text, timestamptz) from public;
grant execute on function gestion.invoice_reminders_queue(timestamptz) to fastgo_worker;
grant execute on function gestion.invoice_reminder_claim(timestamptz, timestamptz) to fastgo_worker;
grant execute on function gestion.invoice_reminder_done(uuid, text, timestamptz) to fastgo_worker;

grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.invoice_remindable(uuid) owner to fastgo_invoice_writer;
alter function gestion.invoice_reminder_recipients(uuid) owner to fastgo_invoice_writer;
alter function gestion.invoice_reminders_queue(timestamptz) owner to fastgo_invoice_writer;
alter function gestion.invoice_reminder_claim(timestamptz, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.invoice_reminder_done(uuid, text, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
