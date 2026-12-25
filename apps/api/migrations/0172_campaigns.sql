-- YB1 (BO-18): SMS and e-mail campaigns to the customers who agreed to offers. PROVISIONAL: the cahier only names them.
--
-- * A campaign (`core.campaigns`) is born `draft`; management approves it, never the person who prepared it; it can be stopped, for good.
--   Content never changes, nothing is deleted.
-- * Who may be written to is one function, `core.campaign_reachable`. The queue reads it, and the claim reads it again just before the send.
-- * At most once, as the invoice reminders (0130, 0159): the worker claims one message (`sending`), commits, then sends.
-- * The way out: each claim stores the SHA-256 of a new token. `core.campaign_opt_out` finds the message by it.
-- * No address, phone or token is stored. The clock is passed in (RV-08).
-- RV-21: the app reads the campaigns under RLS and writes nothing; it never reads a message. The writers are definers: fastgo_invoice_writer
-- (as 0131), and fastgo_account_writer for the way out, which already writes customer accounts.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.campaigns (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  audience text not null,
  sms jsonb,
  email jsonb,
  starts_on date not null,
  ends_on date not null,
  status text not null default 'draft',
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  stopped_by uuid references core.accounts (id),
  stopped_at timestamptz,
  -- When the people were taken (the sending began).
  queued_at timestamptz,
  -- Past its last day, some people were not reached.
  cut_short boolean not null default false,
  constraint campaigns_name check (char_length(name) between 1 and 80),
  constraint campaigns_audience check (audience in ('all', 'individuals', 'merchants')),
  -- RV-23: NULL passes a CHECK, so each NULL is written on purpose.
  constraint campaigns_channels check ((sms is not null or email is not null)
    and (sms is null or jsonb_typeof(sms) = 'object') and (email is null or jsonb_typeof(email) = 'object')),
  constraint campaigns_dates check (ends_on >= starts_on),
  constraint campaigns_status check (status in ('draft', 'approved', 'stopped')),
  constraint campaigns_approval check ((approved_at is null) = (approved_by is null)
    and (status <> 'draft' or approved_by is null) and (status <> 'approved' or approved_by is not null)),
  constraint campaigns_stop check ((stopped_at is not null) = (status = 'stopped') and (stopped_at is null) = (stopped_by is null)),
  constraint campaigns_other_approver check (approved_by is null or approved_by <> created_by)
);
create index campaigns_created on core.campaigns (created_at desc, id desc);

create table core.campaign_messages (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references core.campaigns (id),
  account_id uuid not null references core.accounts (id),
  channel text not null,
  status text not null default 'queued',
  attempts integer not null default 0,
  last_try_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  -- SHA-256 of the token of the last claim.
  token_hash bytea unique,
  opted_out_at timestamptz,
  constraint campaign_messages_once unique (campaign_id, account_id, channel),
  constraint campaign_messages_channel check (channel in ('sms', 'email')),
  constraint campaign_messages_status check (status in ('queued', 'sending', 'sent', 'failed', 'skipped')),
  constraint campaign_messages_attempts check (attempts >= 0),
  constraint campaign_messages_sent check ((status = 'sent') = (sent_at is not null))
);
create index campaign_messages_queued on core.campaign_messages (attempts, created_at, campaign_id, id) where status = 'queued';
create index campaign_messages_sending on core.campaign_messages (last_try_at) where status = 'sending';
create index campaign_messages_counts on core.campaign_messages (campaign_id, channel, status);

create function core.campaigns_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'BO-18: a campaign is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.approved_by is not null or new.approved_at is not null or new.stopped_by is not null
       or new.stopped_at is not null or new.queued_at is not null or new.cut_short then
      raise exception 'BO-18: a campaign is born draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.name, new.audience, new.sms, new.email, new.starts_on, new.ends_on, new.created_by, new.created_at)
     is distinct from
     (old.id, old.name, old.audience, old.sms, old.email, old.starts_on, old.ends_on, old.created_by, old.created_at) then
    raise exception 'BO-18: the content of a campaign never changes' using errcode = 'restrict_violation';
  end if;
  if new.status is distinct from old.status then
    if not ((old.status = 'draft' and new.status = 'approved')
            or (old.status in ('draft', 'approved') and new.status = 'stopped'
                and new.approved_by is not distinct from old.approved_by and new.approved_at is not distinct from old.approved_at))
       or new.queued_at is distinct from old.queued_at or new.cut_short is distinct from old.cut_short then
      raise exception 'BO-18: a campaign only goes from draft to approved, then to stopped' using errcode = 'restrict_violation';
    end if;
  elsif (new.approved_by, new.approved_at, new.stopped_by, new.stopped_at)
        is distinct from (old.approved_by, old.approved_at, old.stopped_by, old.stopped_at)
     or (new.queued_at is distinct from old.queued_at and (old.queued_at is not null or old.status <> 'approved'))
     or (old.cut_short and not new.cut_short) then
    raise exception 'BO-18: this change of a campaign is not allowed' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger campaigns_guard before insert or update or delete on core.campaigns
  for each row execute function core.campaigns_guard();
create trigger campaigns_no_truncate before truncate on core.campaigns
  for each statement execute function core.campaigns_guard();

-- ---- RV-21 -----------------------------------------------------------------------------------------------------------------------------
select core.protect('core.campaigns', 'select', false);
create policy campaigns_select on core.campaigns for select to fastgo_app
  using ((select core.actor_has('management', 'operations', 'admin')));

grant select, insert on core.campaigns to fastgo_invoice_writer;
grant update (status, approved_by, approved_at, stopped_by, stopped_at, queued_at, cut_short) on core.campaigns to fastgo_invoice_writer;
create policy campaign_writer_all on core.campaigns for all to fastgo_invoice_writer using (true) with check (true);

alter table core.campaign_messages enable row level security;
alter table core.campaign_messages force row level security;
revoke all on core.campaign_messages from public;
grant select, insert on core.campaign_messages to fastgo_invoice_writer;
grant update (status, attempts, last_try_at, sent_at, token_hash) on core.campaign_messages to fastgo_invoice_writer;
create policy campaign_writer_all on core.campaign_messages for all to fastgo_invoice_writer using (true) with check (true);
grant select (id, account_id, token_hash, opted_out_at), update (opted_out_at) on core.campaign_messages to fastgo_account_writer;
create policy opt_out_select on core.campaign_messages for select to fastgo_account_writer using (true);
create policy opt_out_update on core.campaign_messages for update to fastgo_account_writer using (true) with check (true);

-- fastgo_invoice_writer already reads the rest of what core.campaign_reachable needs.
grant select (notify_offers) on core.accounts to fastgo_invoice_writer;
grant update (notify_offers) on core.accounts to fastgo_account_writer;

-- The kind `campaign` of the e-mail count (0159, 0164).
alter table core.email_sends drop constraint email_sends_kind;
alter table core.email_sends add constraint email_sends_kind check (kind in ('code', 'invitation', 'notice', 'receipt', 'campaign'));

-- ---- who may be written to, in one place --------------------------------------------------------------------------------------------
-- Customers only (never staff or drivers), active, not suspended, who agreed to offers; SMS and e-mail each need the proof and the switch.
-- A member of a suspended or closed company is in no audience. No SET clause on purpose: the planner inlines it.
create function core.campaign_reachable(p_audience text)
  returns table (account_id uuid, channel text, address text, locale text)
  language sql stable as $$
  select a.id, c.channel, c.address, a.locale
    from core.accounts a
   cross join lateral (values
          ('sms', a.phone_e164, a.phone_verified_at is not null and a.notify_sms),
          ('email', a.email, a.email_verified_at is not null and a.notify_email)) c (channel, address, wanted)
   where a.notify_offers and a.kind in ('customer', 'merchant') and a.status = 'active' and a.suspended_at is null
     and c.wanted and c.address is not null
     and not exists (select 1 from core.company_members m join core.companies k on k.id = m.company_id
                      where m.account_id = a.id and m.removed_at is null and (k.status <> 'active' or k.suspended_at is not null))
     -- individuals: private customers in no company; merchants: active members of a company.
     and ((p_audience in ('all', 'individuals') and a.kind = 'customer'
             and not exists (select 1 from core.company_members m where m.account_id = a.id and m.removed_at is null))
       or (p_audience in ('all', 'merchants')
             and exists (select 1 from core.company_members m where m.account_id = a.id and m.removed_at is null)))
$$;

-- What audit keeps of a campaign (R805). The texts stay in the row, which never changes and is never deleted.
create function core.campaign_summary(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core as $$
  select jsonb_build_object('name', c.name, 'audience', c.audience, 'sms', c.sms is not null, 'email', c.email is not null,
                            'starts_on', c.starts_on, 'ends_on', c.ends_on, 'status', c.status)
    from core.campaigns c where c.id = p_id
$$;

-- ---- the steps of the staff ----------------------------------------------------------------------------------------------------------
-- Errors the API maps: P0002 unknown, 42501 wrong role, CN001 + hint preparedBySelf, 55000 + hint notDraft / alreadyStopped / alreadyOver,
-- 22023 + hint pastDate / invalid (detail: the field).

create function core.create_campaign(p_name text, p_audience text, p_sms jsonb, p_email jsonb, p_starts date, p_ends date,
                                     p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_id uuid;
begin
  if p_at is null or p_starts is null or p_ends is null then
    raise exception 'p_at, p_starts and p_ends are required' using errcode = 'null_value_not_allowed';
  end if;
  v_actor := core.contract_actor('operations', 'admin');
  if p_ends < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the end day is in the past' using errcode = '22023', hint = 'pastDate', detail = 'ends_on';
  end if;
  if p_ends < p_starts then raise exception 'it ends before it starts' using errcode = '22023', hint = 'invalid', detail = 'ends_on'; end if;
  insert into core.campaigns (name, audience, sms, email, starts_on, ends_on, created_by, created_at)
    values (p_name, p_audience, p_sms, p_email, p_starts, p_ends, v_actor, p_at)
    returning id into v_id;
  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'campaignPrepared', 'campaign', v_id::text,
            jsonb_build_object('before', null, 'after', core.campaign_summary(v_id)));
  return v_id;
end $$;

create function core.approve_campaign(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_author uuid;
  v_status text;
  v_ends date;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select c.created_by into v_author from core.campaigns c where c.id = p_id;
  if not found then raise exception 'campaign not found' using errcode = 'no_data_found'; end if;
  -- CC4: before the state and before anything is written.
  if v_author = v_actor then raise exception 'the person who prepared it cannot approve' using errcode = 'CN001', hint = 'preparedBySelf'; end if;
  select c.status, c.ends_on into v_status, v_ends from core.campaigns c where c.id = p_id for update;
  if v_status <> 'draft' then raise exception 'the campaign is not a draft' using errcode = '55000', hint = 'notDraft'; end if;
  if v_ends < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the last day is over' using errcode = '22023', hint = 'pastDate', detail = 'ends_on';
  end if;
  v_before := core.campaign_summary(p_id);
  update core.campaigns set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'campaignApproved', 'campaign', p_id::text,
            jsonb_build_object('before', v_before, 'after', core.campaign_summary(p_id)));
  return p_id;
end $$;

create function core.stop_campaign(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_status text;
  v_ends date;
  v_queued boolean;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin', 'management');
  select c.status, c.ends_on, c.queued_at is not null into v_status, v_ends, v_queued
    from core.campaigns c where c.id = p_id for update;
  if not found then raise exception 'campaign not found' using errcode = 'no_data_found'; end if;
  if v_status = 'stopped' then raise exception 'the campaign is already stopped' using errcode = '55000', hint = 'alreadyStopped'; end if;
  -- An approved campaign whose last day is over, or with nothing left to send, has nothing to stop. A draft can always be stopped.
  if v_status = 'approved' and (v_ends < (p_at at time zone 'Africa/Tunis')::date
       or (v_queued and not exists (select 1 from core.campaign_messages m
                                     where m.campaign_id = p_id and m.status in ('queued', 'sending')))) then
    raise exception 'the campaign is over' using errcode = '55000', hint = 'alreadyOver';
  end if;
  v_before := core.campaign_summary(p_id);
  update core.campaigns set status = 'stopped', stopped_by = v_actor, stopped_at = p_at where id = p_id;
  update core.campaign_messages set status = 'skipped' where campaign_id = p_id and status = 'queued';
  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'campaignStopped', 'campaign', p_id::text,
            jsonb_build_object('before', v_before, 'after', core.campaign_summary(p_id)));
  return p_id;
end $$;

-- ---- what the staff read: counts, never a person ------------------------------------------------------------------------------------
create function core.campaign_counts(p_ids uuid[])
  returns table (id uuid, channel text, waiting integer, sent integer, failed integer, skipped integer, opt_outs integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform core.contract_actor('management', 'operations', 'admin');
  return query
    select m.campaign_id, m.channel,
           count(*) filter (where m.status in ('queued', 'sending'))::integer,
           count(*) filter (where m.status = 'sent')::integer,
           count(*) filter (where m.status = 'failed')::integer,
           count(*) filter (where m.status = 'skipped')::integer,
           -- people of the whole campaign, the same on both rows
           (select count(distinct o.account_id)::integer from core.campaign_messages o
             where o.campaign_id = m.campaign_id and o.opted_out_at is not null)
      from core.campaign_messages m where m.campaign_id = any (p_ids)
     group by m.campaign_id, m.channel;
end $$;

create function core.campaign_reach(p_audience text) returns table (people integer, sms integer, email integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.contract_actor('management', 'operations', 'admin');
  return query
    select count(distinct r.account_id)::integer,
           count(*) filter (where r.channel = 'sms')::integer,
           count(*) filter (where r.channel = 'email')::integer
      from core.campaign_reachable(p_audience) r;
end $$;

-- ---- the steps of the worker ---------------------------------------------------------------------------------------------------------
-- Gives up the sends that never answered, skips what may not leave any more and, with p_snapshot (the sending hours), takes the people of
-- the campaigns whose days have come. The campaign row is written before its messages, as in stop_campaign.
create function core.campaigns_prepare(p_at timestamptz, p_snapshot boolean) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_today date;
  v record;
begin
  if p_at is null or p_snapshot is null then raise exception 'the time is missing' using errcode = 'invalid_parameter_value'; end if;
  v_today := (p_at at time zone 'Africa/Tunis')::date;
  -- The outcome of a send that never answered is unknown: it is given up, never sent again.
  update core.campaign_messages m set status = 'failed' where m.status = 'sending' and m.last_try_at < p_at - interval '15 minutes';

  update core.campaigns c set cut_short = true
   where not c.cut_short and c.status = 'approved' and c.ends_on < v_today
     and exists (select 1 from core.campaign_messages m where m.campaign_id = c.id and m.status = 'queued');
  update core.campaign_messages m set status = 'skipped'
    from core.campaigns c
   where c.id = m.campaign_id and m.status = 'queued' and (c.status = 'stopped' or c.ends_on < v_today);

  update core.campaign_messages m set status = 'skipped'
    from core.campaigns c
   where c.id = m.campaign_id and m.status = 'queued'
     and not exists (select 1 from core.campaign_reachable(c.audience) r where r.account_id = m.account_id and r.channel = m.channel);

  if not p_snapshot then return; end if;
  for v in
    select c.id, c.audience, c.sms is not null as has_sms, c.email is not null as has_email from core.campaigns c
     where c.status = 'approved' and c.queued_at is null and v_today between c.starts_on and c.ends_on
     order by c.created_at, c.id for update skip locked
  loop
    insert into core.campaign_messages (campaign_id, account_id, channel, created_at)
      select v.id, r.account_id, r.channel, p_at from core.campaign_reachable(v.audience) r
       where (r.channel = 'sms' and v.has_sms) or (r.channel = 'email' and v.has_email)
      on conflict do nothing;
    update core.campaigns set queued_at = p_at where id = v.id;
  end loop;
end $$;

-- One message, at most one try in the pass that began at `p_pass`. The person is checked again here: one who may no longer be written to is
-- skipped. p_token_hash is that of the way out of this send. p_email / p_sms false: the pass takes no more of that channel.
create function core.campaign_claim(p_pass timestamptz, p_at timestamptz, p_email boolean, p_sms boolean, p_token_hash bytea)
  returns table (id uuid, channel text, address text, locale text, sms jsonb, email jsonb)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v record;
  v_to record;
begin
  if p_pass is null or p_at is null or p_email is null or p_sms is null or p_token_hash is null then
    raise exception 'the time or the token is missing' using errcode = 'invalid_parameter_value';
  end if;
  loop
    select m.id, m.account_id, m.channel, c.audience, c.sms, c.email into v
      from core.campaign_messages m join core.campaigns c on c.id = m.campaign_id
     where m.status = 'queued' and (m.last_try_at is null or m.last_try_at < p_pass)
       and (p_email or m.channel <> 'email') and (p_sms or m.channel <> 'sms')
       and c.status = 'approved' and (p_at at time zone 'Africa/Tunis')::date between c.starts_on and c.ends_on
     -- the least tried first: a message that keeps being refused never stands before the others
     order by m.attempts, m.created_at, m.campaign_id, m.id
     limit 1
       for update of m skip locked;
    if not found then return; end if;
    select r.address, r.locale into v_to from core.campaign_reachable(v.audience) r
     where r.account_id = v.account_id and r.channel = v.channel;
    exit when found;
    update core.campaign_messages m set status = 'skipped' where m.id = v.id;
  end loop;
  update core.campaign_messages m
     set status = 'sending', attempts = m.attempts + 1, last_try_at = p_at, token_hash = p_token_hash
   where m.id = v.id;
  return query select v.id, v.channel, v_to.address, v_to.locale, v.sms, v.email;
end $$;

-- What the send gave: `sent`; `refused`, the provider did not take the message, so it may be tried again (three tries); `held`, nothing left
-- and it is not the message's fault (no try counted); `unknown`, it may have left, so it is given up. A message of a campaign stopped in the
-- meantime is not queued again. `sent` is also recorded on a row already given up (the send was only slow).
create function core.campaign_done(p_id uuid, p_outcome text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_again text;
begin
  if p_at is null or p_outcome is null or p_outcome not in ('sent', 'refused', 'unknown', 'held') then
    raise exception 'the outcome or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  if p_outcome = 'sent' then
    update core.campaign_messages m set status = 'sent', sent_at = p_at where m.id = p_id and m.status in ('sending', 'failed');
    return;
  end if;
  select case when c.status = 'approved' then 'queued' else 'skipped' end into v_again
    from core.campaign_messages m join core.campaigns c on c.id = m.campaign_id where m.id = p_id;
  update core.campaign_messages m
     set status = case when p_outcome = 'held' then v_again when p_outcome = 'refused' and m.attempts < 3 then v_again else 'failed' end,
         attempts = case when p_outcome = 'held' then greatest(m.attempts - 1, 0) else m.attempts end
   where m.id = p_id and m.status = 'sending';
end $$;

-- ---- the way out ---------------------------------------------------------------------------------------------------------------------
-- False for a token that was never stored. Used again, it withdraws an agreement given since. Notices about orders are not touched.
create function core.campaign_opt_out(p_token_hash bytea, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v record;
begin
  if p_token_hash is null or p_at is null then
    raise exception 'the token or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  select m.id, m.account_id into v from core.campaign_messages m where m.token_hash = p_token_hash;
  if not found then return false; end if;
  update core.accounts set notify_offers = false where id = v.account_id and status = 'active';
  update core.campaign_messages m set opted_out_at = p_at where m.id = v.id and m.opted_out_at is null;
  return true;
end $$;

revoke execute on function core.campaigns_guard() from public;
revoke execute on function core.campaign_reachable(text) from public;
revoke execute on function core.campaign_summary(uuid) from public;
revoke execute on function core.create_campaign(text, text, jsonb, jsonb, date, date, timestamptz) from public;
revoke execute on function core.approve_campaign(uuid, timestamptz) from public;
revoke execute on function core.stop_campaign(uuid, timestamptz) from public;
revoke execute on function core.campaign_counts(uuid[]) from public;
revoke execute on function core.campaign_reach(text) from public;
revoke execute on function core.campaigns_prepare(timestamptz, boolean) from public;
revoke execute on function core.campaign_claim(timestamptz, timestamptz, boolean, boolean, bytea) from public;
revoke execute on function core.campaign_done(uuid, text, timestamptz) from public;
revoke execute on function core.campaign_opt_out(bytea, timestamptz) from public;
grant execute on function core.campaign_reachable(text) to fastgo_invoice_writer;
grant execute on function core.campaign_summary(uuid) to fastgo_invoice_writer;
grant execute on function core.create_campaign(text, text, jsonb, jsonb, date, date, timestamptz) to fastgo_app;
grant execute on function core.approve_campaign(uuid, timestamptz) to fastgo_app;
grant execute on function core.stop_campaign(uuid, timestamptz) to fastgo_app;
grant execute on function core.campaign_counts(uuid[]) to fastgo_app;
grant execute on function core.campaign_reach(text) to fastgo_app;
grant execute on function core.campaign_opt_out(bytea, timestamptz) to fastgo_app;
grant execute on function core.campaigns_prepare(timestamptz, boolean) to fastgo_worker;
grant execute on function core.campaign_claim(timestamptz, timestamptz, boolean, boolean, bytea) to fastgo_worker;
grant execute on function core.campaign_done(uuid, text, timestamptz) to fastgo_worker;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer, fastgo_account_writer;
alter function core.create_campaign(text, text, jsonb, jsonb, date, date, timestamptz) owner to fastgo_invoice_writer;
alter function core.approve_campaign(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.stop_campaign(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.campaign_counts(uuid[]) owner to fastgo_invoice_writer;
alter function core.campaign_reach(text) owner to fastgo_invoice_writer;
alter function core.campaigns_prepare(timestamptz, boolean) owner to fastgo_invoice_writer;
alter function core.campaign_claim(timestamptz, timestamptz, boolean, boolean, bytea) owner to fastgo_invoice_writer;
alter function core.campaign_done(uuid, text, timestamptz) owner to fastgo_invoice_writer;
alter function core.campaign_opt_out(bytea, timestamptz) owner to fastgo_account_writer;
revoke create on schema core from fastgo_invoice_writer, fastgo_account_writer;
