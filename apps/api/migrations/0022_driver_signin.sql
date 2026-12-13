-- GH-205 DA1 (LIV-01, DR19, DR20): the driver's phones and PIN sign-in. Plan 7626258071, update 7626422080, plan OK (Helmi) 7628183384.
-- Numbered 0022 (0017–0021 are reserved by open branches); renumbered at the merge if needed.
--
-- * `core.driver_devices`: one row per enrolled phone. The phone's `device_id` (a random v4 UUID it holds) is kept only as an HMAC
--   (`device_hash`, key = the API's AUTH_SECRET), the PIN only as an Argon2id hash, one PIN per phone. One ACTIVE phone per driver
--   (team decision #189): a partial unique index; dropping it later allows several phones.
-- * `core.driver_duty`: whether the driver is available (LIV-02). Read here (`DriverMe.on_duty`), written by DA2.
-- * `core.accounts.first_name`: generated from `full_name` (first word), so it never drifts and the account close (R105) empties it.
-- * The app login writes neither table (RV-21). Pre-session reads (device hint, sign-in row, session check) are definers owned by
--   `fastgo_public_reader`, as `session_account`. Writes (remove, touch, enrol) are definers owned by the new NOLOGIN
--   `fastgo_driver_writer`, which DA2/DA3 reuse.
-- * Enrolment is not in the contract (G-30; #189: Logistics registers the phone in the back-office, then an SMS code, then the PIN, a
--   later PR). Until then `core.driver_create_account` and `core.driver_enrol` are executable by the migrator login only, for the staging
--   command `driver:enrol`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- first_name (Ala, 11 Dec) ---------------------------------------------------------------------------------------------------
-- NULL when full_name is NULL (closed account) or blank. btrim and split_part are immutable, as a generated column needs.
alter table core.accounts add column first_name text
  generated always as (nullif(split_part(btrim(full_name), ' ', 1), '')) stored;
grant select (first_name) on core.accounts to fastgo_app;
grant select (first_name) on core.accounts to fastgo_readonly;

-- ---- the phones -------------------------------------------------------------------------------------------------------------------
create table core.driver_devices (
  id uuid primary key default gen_random_uuid(),
  driver_id uuid not null references core.accounts (id),
  device_hash text not null,
  pin_hash text not null,
  label text,
  enrolled_at timestamptz not null default now(),
  last_seen_at timestamptz,
  removed_at timestamptz,
  constraint driver_devices_hash_unique unique (device_hash),
  constraint driver_devices_hash_shape check (device_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint driver_devices_label check (label is null or (label = btrim(label) and char_length(label) between 1 and 80)),
  -- RV-23: each side says what NULL means (not seen yet, not removed).
  constraint driver_devices_seen_after check (last_seen_at is null or last_seen_at >= enrolled_at),
  constraint driver_devices_removed_after check (removed_at is null or removed_at >= enrolled_at)
);
-- Team decision #189: one active phone per driver. Drop this index to allow several (Ala's wish for later).
create unique index driver_devices_one_active on core.driver_devices (driver_id) where removed_at is null;
create index driver_devices_list on core.driver_devices (enrolled_at desc, id desc) where removed_at is null;

-- The owner of a phone is a driver: the stored role, read when the row is written (RV-19).
create function core.driver_devices_driver_check() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if not exists (select 1 from core.accounts a where a.id = new.driver_id and a.role = 'driver') then
    raise exception 'a device belongs to a driver account' using errcode = 'check_violation';
  end if;
  return new;
end $$;
revoke execute on function core.driver_devices_driver_check() from public;
-- Owned by fastgo_driver_writer (below): accounts forces row-level security even for its owner, the migrator, which has no policy there.
create trigger driver_devices_driver before insert or update of driver_id on core.driver_devices
  for each row execute function core.driver_devices_driver_check();

-- The app reads: a driver their own active phones; Logistique and Admin every active phone (DR19, DR20). Never the hashes.
select core.protect('core.driver_devices', 'select', false);
select core.hide_hashes_from_app('core.driver_devices');
create policy driver_devices_select on core.driver_devices for select to fastgo_app
  using (removed_at is null
         and ((driver_id = core.app_user_id() and core.actor_has('driver')) or core.actor_has('logistics', 'admin')));

-- ---- availability (written by DA2) ------------------------------------------------------------------------------------------------
create table core.driver_duty (
  driver_id uuid primary key references core.accounts (id),
  on_duty boolean not null default false,
  since timestamptz,
  -- RV-23: on duty always has its start.
  constraint driver_duty_since check (not on_duty or since is not null)
);
select core.protect('core.driver_duty', 'select', false);
create policy driver_duty_select on core.driver_duty for select to fastgo_app
  using ((driver_id = core.app_user_id() and core.actor_has('driver')) or core.actor_has('logistics', 'admin'));

-- ---- pre-session reads, owned by fastgo_public_reader ------------------------------------------------------------------------------
grant select (id, driver_id, device_hash, pin_hash, removed_at) on core.driver_devices to fastgo_public_reader;
create policy public_reader_select on core.driver_devices for select to fastgo_public_reader using (true);
grant select (driver_id, on_duty) on core.driver_duty to fastgo_public_reader;
create policy public_reader_select on core.driver_duty for select to fastgo_public_reader using (true);
-- (fastgo_public_reader reads every column of core.accounts since 0005: first_name included.)

-- The device behind a phone, before any session: only a phone that is not removed, of an active driver. Unknown, removed, or not an
-- active driver all answer no row (one 404, getDriverDevice and createDriverSession).
create function core.driver_device_hint(p_hash text)
  returns table (device_id uuid, driver_id uuid, first_name text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select d.id, d.driver_id, a.first_name
    from core.driver_devices d join core.accounts a on a.id = d.driver_id
   where d.device_hash = p_hash and d.removed_at is null and a.role = 'driver' and a.status = 'active'
$$;

-- The sign-in row: the PIN hash is compared by the API (Argon2id), never in SQL; `valid_from` binds the session like the password
-- sign-in. No row: as above.
create function core.driver_sign_in_row(p_hash text)
  returns table (device_id uuid, driver_id uuid, pin_hash text, first_name text, valid_from text, on_duty boolean)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select d.id, d.driver_id, d.pin_hash, a.first_name, extract(epoch from a.sessions_valid_from)::text, coalesce(u.on_duty, false)
    from core.driver_devices d
    join core.accounts a on a.id = d.driver_id
    left join core.driver_duty u on u.driver_id = d.driver_id
   where d.device_hash = p_hash and d.removed_at is null and a.role = 'driver' and a.status = 'active'
$$;

-- Every request of a driver session: is its phone still enrolled to that driver? (Removing a phone ends its sessions, 401.)
create function core.driver_device_active(p_device uuid, p_driver uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.driver_devices d where d.id = p_device and d.driver_id = p_driver and d.removed_at is null)
$$;

-- DriverMe: the signed-in driver. Only the caller's own row (the actor set by the request), whatever id the API passes.
create function core.driver_me(p_driver uuid)
  returns table (first_name text, on_duty boolean)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select a.first_name, coalesce(u.on_duty, false)
    from core.accounts a left join core.driver_duty u on u.driver_id = a.id
   where a.id = p_driver and p_driver = core.app_user_id() and a.role = 'driver'
$$;

-- ---- writes, owned by fastgo_driver_writer -----------------------------------------------------------------------------------------
grant usage on schema core, gestion to fastgo_driver_writer;
grant insert on gestion.audit_events to fastgo_driver_writer;
create policy driver_writer_insert on gestion.audit_events for insert to fastgo_driver_writer with check (true);
grant select (id, role, status) on core.accounts to fastgo_driver_writer;
create policy driver_writer_select on core.accounts for select to fastgo_driver_writer using (true);
grant insert (kind, role, full_name, phone_e164) on core.accounts to fastgo_driver_writer;
create policy driver_writer_insert on core.accounts for insert to fastgo_driver_writer with check (kind = 'staff' and role = 'driver');
grant select (id, driver_id, removed_at, last_seen_at, enrolled_at) on core.driver_devices to fastgo_driver_writer;
grant insert (driver_id, device_hash, pin_hash, label, enrolled_at) on core.driver_devices to fastgo_driver_writer;
grant update (removed_at, last_seen_at) on core.driver_devices to fastgo_driver_writer;
create policy driver_writer_select on core.driver_devices for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on core.driver_devices for insert to fastgo_driver_writer with check (removed_at is null);
create policy driver_writer_update on core.driver_devices for update to fastgo_driver_writer using (true) with check (true);

-- DELETE /v1/devices/{id} (DR20). The caller's stored role decides (RV-19): a driver removes their own phone, Logistique and Admin
-- any; anyone else 42501. Unknown, or another driver's phone for a driver: no_data_found (404). Already removed: 'alreadyRemoved'
-- (replay by state, 204 again, nothing written), checked after the "own" rule so a driver learns nothing about another's phone.
create function core.remove_driver_device(p_id uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_owner uuid;
  v_removed timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found or v_role not in ('driver', 'logistics', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  select d.driver_id, d.removed_at into v_owner, v_removed from core.driver_devices d where d.id = p_id for update;
  if not found or (v_role = 'driver' and v_owner <> v_actor) then
    raise exception 'device not found' using errcode = 'no_data_found';
  end if;
  if v_removed is not null then return 'alreadyRemoved'; end if;
  update core.driver_devices set removed_at = greatest(p_at, enrolled_at) where id = p_id;
  -- DR20: who removed which phone of which driver, staff or the driver (p.54 "révocation à distance").
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'driver.device.removed', 'driver_device', p_id::text, jsonb_build_object('driver_id', v_owner));
  return 'removed';
end $$;

-- last_seen_at: at most once a minute per phone (no write on every request). Only a phone that is still enrolled to that driver.
create function core.touch_driver_device(p_device uuid, p_driver uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  update core.driver_devices set last_seen_at = greatest(p_at, enrolled_at)
   where id = p_device and driver_id = p_driver and removed_at is null
     and (last_seen_at is null or last_seen_at < p_at - interval '1 minute')
$$;

-- Staging only, until the enrolment PR (G-30, #189). Executable by the migrator login alone (the `driver:enrol` command). Refuses a
-- non-driver or closed account, and a driver who already has an active phone (the index would refuse it too; this says why).
create function core.driver_enrol(p_driver uuid, p_hash text, p_pin_hash text, p_label text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
begin
  -- Staging only (supervisor on #205, 13 Dec): a database setting set by hand on staging, read from the catalog (a session SET cannot
  -- turn it on): `alter database <db> set fastgo.staging_enrol = on`. Production never has it.
  if not exists (select 1 from pg_catalog.pg_db_role_setting s join pg_catalog.pg_database d on d.oid = s.setdatabase
                  where d.datname = current_database() and s.setrole = 0 and 'fastgo.staging_enrol=on' = any (s.setconfig)) then
    raise exception 'driver enrolment by command is for staging only (fastgo.staging_enrol is off)' using errcode = 'insufficient_privilege';
  end if;
  if not exists (select 1 from core.accounts a where a.id = p_driver and a.role = 'driver' and a.status = 'active') then
    raise exception 'not an active driver account' using errcode = 'check_violation';
  end if;
  if exists (select 1 from core.driver_devices d where d.driver_id = p_driver and d.removed_at is null) then
    raise exception 'this driver already has an active phone: remove it first (one phone per driver, #189)' using errcode = 'unique_violation';
  end if;
  insert into core.driver_devices (driver_id, device_hash, pin_hash, label) values (p_driver, p_hash, p_pin_hash, p_label)
  returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'driver.device.enrolled', 'driver_device', v_id::text, jsonb_build_object('driver_id', p_driver, 'via', 'operator'));
  return v_id;
end $$;

-- Staging only, like driver_enrol: a driver account to enrol a phone for (the back-office creates drivers later, DR19). Name and phone
-- are checked by the accounts table (R101 phone format, unique).
create function core.driver_create_account(p_full_name text, p_phone text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
begin
  -- Staging only (supervisor on #205, 13 Dec): a database setting set by hand on staging, read from the catalog (a session SET cannot
  -- turn it on): `alter database <db> set fastgo.staging_enrol = on`. Production never has it.
  if not exists (select 1 from pg_catalog.pg_db_role_setting s join pg_catalog.pg_database d on d.oid = s.setdatabase
                  where d.datname = current_database() and s.setrole = 0 and 'fastgo.staging_enrol=on' = any (s.setconfig)) then
    raise exception 'driver enrolment by command is for staging only (fastgo.staging_enrol is off)' using errcode = 'insufficient_privilege';
  end if;
  if p_full_name is null or btrim(p_full_name) = '' then
    raise exception 'a driver has a name' using errcode = 'check_violation';
  end if;
  insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', btrim(p_full_name), p_phone)
  returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'driver.account.created', 'account', v_id::text, jsonb_build_object('via', 'operator'));
  return v_id;
end $$;

-- ---- execute rights and owners --------------------------------------------------------------------------------------------------
revoke execute on function core.driver_device_hint(text) from public;
revoke execute on function core.driver_sign_in_row(text) from public;
revoke execute on function core.driver_device_active(uuid, uuid) from public;
revoke execute on function core.driver_me(uuid) from public;
revoke execute on function core.remove_driver_device(uuid, timestamptz) from public;
revoke execute on function core.touch_driver_device(uuid, uuid, timestamptz) from public;
revoke execute on function core.driver_enrol(uuid, text, text, text) from public;
revoke execute on function core.driver_create_account(text, text) from public;
grant execute on function core.driver_device_hint(text) to fastgo_app;
grant execute on function core.driver_sign_in_row(text) to fastgo_app;
grant execute on function core.driver_device_active(uuid, uuid) to fastgo_app;
grant execute on function core.driver_me(uuid) to fastgo_app;
grant execute on function core.remove_driver_device(uuid, timestamptz) to fastgo_app;
grant execute on function core.touch_driver_device(uuid, uuid, timestamptz) to fastgo_app;

grant create on schema core to fastgo_public_reader;
alter function core.driver_device_hint(text) owner to fastgo_public_reader;
alter function core.driver_sign_in_row(text) owner to fastgo_public_reader;
alter function core.driver_device_active(uuid, uuid) owner to fastgo_public_reader;
alter function core.driver_me(uuid) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
grant create on schema core to fastgo_driver_writer;
alter function core.remove_driver_device(uuid, timestamptz) owner to fastgo_driver_writer;
alter function core.touch_driver_device(uuid, uuid, timestamptz) owner to fastgo_driver_writer;
alter function core.driver_enrol(uuid, text, text, text) owner to fastgo_driver_writer;
alter function core.driver_devices_driver_check() owner to fastgo_driver_writer;
alter function core.driver_create_account(text, text) owner to fastgo_driver_writer;
revoke create on schema core from fastgo_driver_writer;
-- Granted by the new owner: a grant the migrator gave itself as owner would vanish with the ownership. The role switch is local to the
-- migration's transaction (set_config(..., true)), never a bare SET.
select set_config('role', 'fastgo_driver_writer', true);
grant execute on function core.driver_enrol(uuid, text, text, text) to fastgo_migrator;
grant execute on function core.driver_create_account(text, text) to fastgo_migrator;
select set_config('role', 'none', true);
