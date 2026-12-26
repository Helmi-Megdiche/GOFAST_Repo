-- ZA8 (BO-18, #603): the campaigns before a real SMS and e-mail provider. PROVISIONAL (team choice).
--
-- * `core.campaign_sms_pause`: the growing pause of the SMS while the provider takes nothing. In the database, so that a restart does not
--   start the count again. At most one row; the worker alone reads and writes it.
-- * `smsHeld` joins the alert kinds (the list of 0187, one more): one alert a Tunis day and reason, for Exploitation.
-- * `core.offer_consents`: when a person agreed to offers or withdrew, and where. Only added to, and kept after the account closes (proof of
--   consent). No backfill: earlier agreements have no known date. Written by a trigger, so that no path can forget it.
-- * `core.campaign_opt_out` says where the withdrawal came from.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the pause of the SMS ------------------------------------------------------------------------------------------------------------
create table core.campaign_sms_pause (
  id boolean primary key default true constraint campaign_sms_pause_one check (id),
  pauses integer not null constraint campaign_sms_pause_count check (pauses >= 1),
  paused_until timestamptz not null
);
alter table core.campaign_sms_pause enable row level security;
alter table core.campaign_sms_pause force row level security;
revoke all on core.campaign_sms_pause from public;
grant select, insert, update, delete on core.campaign_sms_pause to fastgo_worker;
create policy worker_all on core.campaign_sms_pause for all to fastgo_worker using (true) with check (true);

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding',
         'driverUnavailable',
         'emailsHeld',
         'ttnLookupRefused',
         'smsHeld'));
drop policy order_writer_insert on gestion.staff_alerts;
create policy order_writer_insert on gestion.staff_alerts for insert to fastgo_order_writer
  with check (kind in ('emailsHeld', 'smsHeld'));

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.sms_held_alert(p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null or p_reason is null or p_reason not in ('quota', 'refused', 'down') then
    raise exception 'the reason or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, details, dedupe_key, created_at)
  values ('smsHeld', 'R904', 'operations', 'sms', jsonb_build_object('reason', p_reason),
          'sms:held:' || p_reason || ':' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
  on conflict do nothing;
end $$;
revoke execute on function core.sms_held_alert(text, timestamptz) from public;
grant execute on function core.sms_held_alert(text, timestamptz) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the date of each agreement ------------------------------------------------------------------------------------------------------
create table core.offer_consents (
  id bigint generated always as identity primary key,
  account_id uuid not null references core.accounts (id),
  agreed boolean not null,
  source text not null constraint offer_consents_source
    check (source in ('profile', 'message_link', 'one_click', 'account_closed', 'other')),
  -- when the choice was made, as the path that knows it says
  at timestamptz not null,
  -- the database's own clock: a row dated otherwise shows
  recorded_at timestamptz not null default now()
);
create index offer_consents_account on core.offer_consents (account_id, id desc);

create function core.offer_consents_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'BO-18: a consent row is only added' using errcode = 'restrict_violation';
end $$;
create trigger offer_consents_guard before update or delete on core.offer_consents
  for each row execute function core.offer_consents_guard();
create trigger offer_consents_no_truncate before truncate on core.offer_consents
  for each statement execute function core.offer_consents_guard();

alter table core.offer_consents enable row level security;
alter table core.offer_consents force row level security;
revoke all on core.offer_consents from public;
grant select on core.offer_consents to fastgo_app;
-- the rows of the accounts the caller reads: the sub-query runs under their own RLS
create policy offer_consents_select on core.offer_consents for select to fastgo_app
  using (exists (select 1 from core.accounts a where a.id = account_id));
grant insert on core.offer_consents to fastgo_account_writer;
create policy account_writer_insert on core.offer_consents for insert to fastgo_account_writer with check (true);

-- `app.offers_source` and `app.offers_at` are set by the path that knows them, for its transaction.
create function core.offer_consents_record() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.status = 'closed' then
    -- the close of an account that agreed is its withdrawal; a closed account says nothing afterwards
    if tg_op = 'UPDATE' and old.status <> 'closed' and old.notify_offers then
      insert into core.offer_consents (account_id, agreed, source, at)
        values (new.id, false, 'account_closed', coalesce(new.closed_at, now()));
    end if;
  elsif (tg_op = 'INSERT' and new.notify_offers) or (tg_op = 'UPDATE' and new.notify_offers is distinct from old.notify_offers) then
    insert into core.offer_consents (account_id, agreed, source, at)
      values (new.id, new.notify_offers, coalesce(nullif(current_setting('app.offers_source', true), ''), 'other'),
              coalesce(nullif(current_setting('app.offers_at', true), '')::timestamptz, now()));
  end if;
  return null;
end $$;
create trigger offer_consents_record after insert or update of notify_offers, status on core.accounts
  for each row execute function core.offer_consents_record();

revoke execute on function core.offer_consents_guard() from public;
revoke execute on function core.offer_consents_record() from public;

-- ---- the way out says where it came from ---------------------------------------------------------------------------------------------
grant create on schema core to fastgo_account_writer;
alter function core.offer_consents_record() owner to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

drop function core.campaign_opt_out(bytea, timestamptz);
-- 0172's function with `p_source`, kept with the withdrawal. The default serves the old api while a deploy replaces it.
create function core.campaign_opt_out(p_token_hash bytea, p_at timestamptz, p_source text default 'message_link') returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v record;
begin
  if p_token_hash is null or p_at is null or p_source is null or p_source not in ('message_link', 'one_click') then
    raise exception 'the token, the time or the source is missing' using errcode = 'invalid_parameter_value';
  end if;
  select m.id, m.account_id into v from core.campaign_messages m where m.token_hash = p_token_hash;
  if not found then return false; end if;
  perform set_config('app.offers_source', p_source, true), set_config('app.offers_at', p_at::text, true);
  update core.accounts set notify_offers = false where id = v.account_id and status = 'active';
  perform set_config('app.offers_source', '', true), set_config('app.offers_at', '', true);
  update core.campaign_messages m set opted_out_at = p_at where m.id = v.id and m.opted_out_at is null;
  return true;
end $$;
revoke execute on function core.campaign_opt_out(bytea, timestamptz, text) from public;
grant execute on function core.campaign_opt_out(bytea, timestamptz, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;
