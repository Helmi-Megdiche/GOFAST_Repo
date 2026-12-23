-- Slice RA1 (LIV-01, BO-11, DR19, DR20, #189): in production, Logistique or Admin create a driver and open the registration of their phone;
-- at first launch the driver gets an SMS code, enrols the phone and picks the PIN. Numbered 0106 (0104 is held by another PR).
--
-- * `core.driver_phone_registrations`: at most one open registration per driver. No right at all for the app, the worker, the read-only
--   login or PUBLIC: only the definers below, owned by `fastgo_driver_writer`, read or write it (RV-21).
-- * A removed phone may be registered again: `device_hash` is unique among the phones in use only. Every reader by hash
--   (driver_device_hint, driver_sign_in_row) filters `removed_at is null`.
-- * Staff definers read the actor's STORED role (RV-19): logistics and admin write (DR19); management and operations also read.
-- * `core.driver_enrol` and `core.driver_create_account` (the staging command) are unchanged, still for staging only.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the phones in use -----------------------------------------------------------------------------------------------------------------
alter table core.driver_devices drop constraint driver_devices_hash_unique;
create unique index driver_devices_hash_active on core.driver_devices (device_hash) where removed_at is null;

-- ---- the open registrations -------------------------------------------------------------------------------------------------------------
create table core.driver_phone_registrations (
  driver_id uuid primary key references core.accounts (id),
  opened_by uuid not null references core.accounts (id),
  opened_at timestamptz not null,
  expires_at timestamptz not null,
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  constraint driver_phone_registrations_lifetime check (expires_at > opened_at)
);
alter table core.driver_phone_registrations enable row level security;
alter table core.driver_phone_registrations force row level security;
revoke all on core.driver_phone_registrations from public;

-- ---- what the writer may read and write --------------------------------------------------------------------------------------------------
grant select, delete on core.driver_phone_registrations to fastgo_driver_writer;
grant insert (driver_id, opened_by, opened_at, expires_at) on core.driver_phone_registrations to fastgo_driver_writer;
grant update (opened_by, opened_at, expires_at, failed_attempts) on core.driver_phone_registrations to fastgo_driver_writer;
create policy driver_writer_all on core.driver_phone_registrations for all to fastgo_driver_writer using (true) with check (true);

-- The name and the phone of a driver (the list, the taken-phone check), and the change of a driver's number (a driver account only).
grant select (full_name, phone_e164) on core.accounts to fastgo_driver_writer;
grant update (phone_e164) on core.accounts to fastgo_driver_writer;
-- Only while a Logistique or Admin acts: for a driver's session, and with no session, this role still changes no account (0033).
create policy driver_writer_update_driver on core.accounts for update to fastgo_driver_writer
  using (role = 'driver' and core.actor_has('logistics', 'admin')) with check (role = 'driver' and core.actor_has('logistics', 'admin'));

grant select (platform) on core.driver_devices to fastgo_driver_writer;
grant select (driver_id, vehicle_kind, insurance_until, inspection_until) on core.driver_profiles to fastgo_driver_writer;
create policy driver_writer_select on core.driver_profiles for select to fastgo_driver_writer using (true);
grant select (driver_id, zone_id) on core.driver_zones to fastgo_driver_writer;
create policy driver_writer_select on core.driver_zones for select to fastgo_driver_writer using (true);

-- ---- the definers, created by their owner ------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The caller of a staff definer: the STORED role of an active account (RV-19), never a parameter. Only the definers call it.
create function core.driver_staff_actor(p_roles text[]) returns text
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = core.app_user_id() and a.status = 'active';
  if not found or not (v_role = any (p_roles)) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  return v_role;
end $$;

-- DR19: a driver account with no phone enrolled. A taken phone is 23505 (the check first; the unique constraint for a race).
create function core.create_driver(p_name text, p_phone text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_id uuid;
begin
  if p_name is null or btrim(p_name) = '' or p_phone is null then
    raise exception 'a driver has a name and a phone' using errcode = 'check_violation';
  end if;
  if exists (select 1 from core.accounts a where a.phone_e164 = p_phone) then
    raise exception 'phone taken' using errcode = 'unique_violation';
  end if;
  insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', btrim(p_name), p_phone)
  returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.account.created', 'account', v_id::text, '{}'::jsonb);
  return v_id;
end $$;

-- DR19: opens (or opens again) the registration. The registration row, when there is one, is locked first, then the account:
-- the order of driver_register_device, whose insert of the phone locks the account row through its foreign key.
create function core.open_driver_registration(p_driver uuid, p_phone text, p_at timestamptz, p_until timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_phone text;
begin
  if p_driver is null or p_phone is null or p_at is null or p_until is null then
    raise exception 'driver, phone and times are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.driver_phone_registrations r where r.driver_id = p_driver for update;
  select a.phone_e164 into v_phone from core.accounts a
   where a.id = p_driver and a.role = 'driver' and a.status = 'active' for update;
  if not found then raise exception 'driver not found' using errcode = 'no_data_found'; end if;
  if exists (select 1 from core.driver_devices d where d.driver_id = p_driver and d.removed_at is null) then
    raise exception 'the driver has an enrolled phone' using errcode = '55000', hint = 'activePhone';
  end if;
  -- RV-23: an account with no phone yet takes the new one.
  if v_phone is distinct from p_phone then
    if exists (select 1 from core.accounts a where a.phone_e164 = p_phone) then
      raise exception 'phone taken' using errcode = 'unique_violation';
    end if;
    update core.accounts set phone_e164 = p_phone, updated_at = p_at where id = p_driver;
  end if;
  insert into core.driver_phone_registrations (driver_id, opened_by, opened_at, expires_at)
    values (p_driver, core.app_user_id(), p_at, p_until)
    on conflict (driver_id) do update
      set opened_by = excluded.opened_by, opened_at = excluded.opened_at, expires_at = excluded.expires_at, failed_attempts = 0;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.phone.registrationOpened', 'account', p_driver::text,
            jsonb_build_object('driver_id', p_driver, 'phone_changed', v_phone is distinct from p_phone));
end $$;

-- DR19 (BO-11): the rows of the drivers list (p_id null) or one driver. Active accounts with a phone only (a closed one is erased).
-- The papers: the date is the last valid day, judged on today in Africa/Tunis (R302, as core.driver_block_reasons).
create function core.driver_list_rows(p_id uuid, p_after_name text, p_after_id uuid, p_limit integer, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text,
                 vehicle_kind text, zones uuid[], insurance_until text, inspection_until text, insurance text, inspection text,
                 phone_registration_until timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_limit is null then
    raise exception 'p_limit and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select a.id, coalesce(a.full_name, ''), a.phone_e164, coalesce(u.on_duty, false), dv.last_seen_at, dv.platform,
           p.vehicle_kind,
           coalesce((select array_agg(z.zone_id order by z.zone_id) from core.driver_zones z where z.driver_id = a.id), '{}'::uuid[]),
           to_char(p.insurance_until, 'YYYY-MM-DD'), to_char(p.inspection_until, 'YYYY-MM-DD'),
           case when p.insurance_until is null then 'missing' when p.insurance_until < v_today then 'expired' else 'ok' end,
           case when p.inspection_until is null then 'missing' when p.inspection_until < v_today then 'expired' else 'ok' end,
           -- no phone in use (dv.id is null) and not past its end, else null
           case when dv.id is null and r.expires_at > p_at then r.expires_at end
      from core.accounts a
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
      left join core.driver_phone_registrations r on r.driver_id = a.id
      left join lateral (select x.id, x.last_seen_at, x.platform from core.driver_devices x
                          where x.driver_id = a.id and x.removed_at is null
                          order by x.last_seen_at desc nulls last, x.id limit 1) dv on true
     where a.role = 'driver' and a.status = 'active' and a.phone_e164 is not null
       and (p_id is null or a.id = p_id)
       and (p_after_id is null or (coalesce(a.full_name, ''), a.id) > (p_after_name, p_after_id))
     order by coalesce(a.full_name, ''), a.id
     limit p_limit;
end $$;

-- ---- the first launch (no session, no actor) ------------------------------------------------------------------------------------------------
-- Is a registration open for this number? (Whether the SMS leaves. The API answers the same either way.)
create function core.driver_registration_open(p_phone text, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.accounts a join core.driver_phone_registrations r on r.driver_id = a.id
     where a.phone_e164 = p_phone and a.role = 'driver' and a.status = 'active' and r.expires_at > p_at
       and not exists (select 1 from core.driver_devices d where d.driver_id = a.id and d.removed_at is null))
$$;

-- One wrong code for this number: counted atomically; the p_max-th closes the registration and is audited. Nothing open: nothing.
create function core.driver_registration_wrong_code(p_phone text, p_at timestamptz, p_max integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_driver uuid;
  v_count integer;
begin
  if p_phone is null or p_at is null or p_max is null then
    raise exception 'phone, time and limit are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.driver_phone_registrations r set failed_attempts = r.failed_attempts + 1
    from core.accounts a
   where a.id = r.driver_id and a.phone_e164 = p_phone and a.role = 'driver' and r.expires_at > p_at
  returning r.driver_id, r.failed_attempts into v_driver, v_count;
  if v_driver is null or v_count < p_max then return; end if;
  delete from core.driver_phone_registrations where driver_id = v_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'driver.phone.registrationClosed', 'account', v_driver::text,
            jsonb_build_object('driver_id', v_driver, 'reason', 'tooManyCodes'));
end $$;

-- The API has checked the SMS code. The driver enrolled, or NULL when no registration is open (nothing written). The registration
-- row is locked first (as in open_driver_registration): of two calls at once the second finds no registration.
create function core.driver_register_device(p_phone text, p_hash text, p_pin_hash text, p_platform text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_driver uuid;
  v_until timestamptz;
  v_device uuid;
begin
  if p_phone is null or p_hash is null or p_pin_hash is null or p_platform is null or p_at is null
     or p_platform not in ('android', 'ios') then
    raise exception 'phone, hashes, platform and time are required' using errcode = 'invalid_parameter_value';
  end if;
  select a.id into v_driver from core.accounts a where a.phone_e164 = p_phone and a.role = 'driver';
  if not found then return null; end if;
  select r.expires_at into v_until from core.driver_phone_registrations r where r.driver_id = v_driver for update;
  if not found or v_until <= p_at then return null; end if;
  -- under the lock, read again: still active, still this number (a reopening may have moved it while this call waited)
  if not exists (select 1 from core.accounts a
                  where a.id = v_driver and a.role = 'driver' and a.status = 'active' and a.phone_e164 = p_phone) then
    return null;
  end if;
  if exists (select 1 from core.driver_devices d where d.driver_id = v_driver and d.removed_at is null) then return null; end if;
  -- A hash another phone in use holds is 23505 (driver_devices_hash_active).
  insert into core.driver_devices (driver_id, device_hash, pin_hash) values (v_driver, p_hash, p_pin_hash)
  returning id into v_device;
  update core.driver_devices set platform = p_platform where id = v_device;
  delete from core.driver_phone_registrations where driver_id = v_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'driver.device.enrolled', 'driver_device', v_device::text,
            jsonb_build_object('driver_id', v_driver, 'via', 'sms'));
  return v_driver;
end $$;

revoke execute on function core.driver_staff_actor(text[]) from public;
revoke execute on function core.create_driver(text, text) from public;
revoke execute on function core.open_driver_registration(uuid, text, timestamptz, timestamptz) from public;
revoke execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz) from public;
revoke execute on function core.driver_registration_open(text, timestamptz) from public;
revoke execute on function core.driver_registration_wrong_code(text, timestamptz, integer) from public;
revoke execute on function core.driver_register_device(text, text, text, text, timestamptz) from public;
grant execute on function core.create_driver(text, text) to fastgo_app;
grant execute on function core.open_driver_registration(uuid, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz) to fastgo_app;
grant execute on function core.driver_registration_open(text, timestamptz) to fastgo_app;
grant execute on function core.driver_registration_wrong_code(text, timestamptz, integer) to fastgo_app;
grant execute on function core.driver_register_device(text, text, text, text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
