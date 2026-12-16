-- GH-290 (BO-06, BO-07, R301, R302, R304): assign a driver with the papers, the zones, the presence and the cash checked, and a phone assignment.
-- Plan: issue #290. Numbered 0044: main's highest is 0042 when this PR opens (rule of 14 Dec: above the highest on main; another lane may take 0043).
--
-- Parts: (1) the driver's profile and the presence setting, (2) what the definers of dispatch may read, (3) the definers, (4) ownership.
-- The reasons are the codes of the contract's `DispatchDriverReason`, in its order. NOT here (slice 6, `POST /v1/positions`): `positionLost`,
-- `callOnly` and the device platform (R305). NOT here: R303 (the offer timeout and the 3 refusals), slice 5.

-- ---- (1) the profile of a driver (R302) -----------------------------------------------------------------------------------------------
-- A driver never set up has no row and no zone: every assignment is refused for them (`zoneNotCovered`, `insuranceExpired`, `inspectionExpired`).
-- `insurance_until` and `inspection_until` are the LAST valid day, a calendar date in Africa/Tunis. NULL means missing, which counts as expired.
-- Staff type them until BO-11 (#62) stores the documents of the driver.
create table core.driver_profiles (
  driver_id uuid primary key references core.accounts (id),
  vehicle_kind text,
  insurance_until date,
  inspection_until date,
  -- RV-23: NULL passes (the vehicle is not set yet); the list is GOFAST's (reponses-gofast.md), the contract's `VehicleKind`.
  constraint driver_profiles_vehicle_kind check (vehicle_kind in ('scooter', 'moto', 'voiture', 'utilitaire_leger'))
);
create table core.driver_zones (
  driver_id uuid not null references core.accounts (id),
  zone_id uuid not null references core.zones (id),
  primary key (driver_id, zone_id)
);
create index driver_zones_zone on core.driver_zones (zone_id);

-- DR19: Direction and Opérations read, Logistique and Admin read and write (stored role of the session, as the other staff policies).
select core.protect('core.driver_profiles', 'select, insert, update', false);
select core.protect('core.driver_zones', 'select, insert, delete', false);
create policy driver_profiles_select on core.driver_profiles for select to fastgo_app
  using (core.actor_has('management', 'operations', 'logistics', 'admin'));
create policy driver_profiles_insert on core.driver_profiles for insert to fastgo_app
  with check (core.actor_has('logistics', 'admin'));
create policy driver_profiles_update on core.driver_profiles for update to fastgo_app
  using (core.actor_has('logistics', 'admin')) with check (core.actor_has('logistics', 'admin'));
create policy driver_zones_select on core.driver_zones for select to fastgo_app
  using (core.actor_has('management', 'operations', 'logistics', 'admin'));
create policy driver_zones_insert on core.driver_zones for insert to fastgo_app
  with check (core.actor_has('logistics', 'admin'));
create policy driver_zones_delete on core.driver_zones for delete to fastgo_app
  using (core.actor_has('logistics', 'admin'));

-- G-40 (DA2: never `on_duty` alone). PROVISIONAL (team decision G-40, provisional, admin-editable later): a driver is present when a request of his
-- phone is more recent than this many seconds. It must stay well above the interval at which the app sends positions (slice 6).
alter table core.pricing_settings
  add column driver_presence_seconds integer not null default 300,
  add constraint pricing_settings_driver_presence_seconds check (driver_presence_seconds > 0);

-- The event says how the mission was given: `app` (offered, the driver answers) or `phone` (the dispatcher called, the driver accepted).
-- NULL on every other event. The app login cannot write it (every event is written by a definer, 0028).
alter table core.status_events
  add column via text,
  add constraint status_events_via check (via in ('app', 'phone'));

-- ---- (2) what the definers of dispatch (fastgo_order_writer) read ---------------------------------------------------------------------
grant select (driver_id, on_duty) on core.driver_duty to fastgo_order_writer;
create policy order_writer_select on core.driver_duty for select to fastgo_order_writer using (true);
-- assign_mission locks the duty row FOR SHARE (as accept_mission, 0033): a lock needs UPDATE on one column, and the policy never lets a write
-- through (WITH CHECK false), the same pair as `order_writer_lock` (0016).
grant update (since) on core.driver_duty to fastgo_order_writer;
create policy order_writer_lock on core.driver_duty for update to fastgo_order_writer using (true) with check (false);
grant select (driver_id, removed_at, last_seen_at) on core.driver_devices to fastgo_order_writer;
create policy order_writer_select on core.driver_devices for select to fastgo_order_writer using (true);
grant select on core.driver_profiles, core.driver_zones to fastgo_order_writer;
create policy order_writer_select on core.driver_profiles for select to fastgo_order_writer using (true);
create policy order_writer_select on core.driver_zones for select to fastgo_order_writer using (true);
grant select (driver_presence_seconds) on core.pricing_settings to fastgo_order_writer;
-- The pickup délégation of the order: its own zone, else the zone of the pickup address (as accept_mission, 0033).
grant select (departure_zone_id, pickup_address_id) on core.orders to fastgo_order_writer;
grant select (id, zone_id) on core.addresses to fastgo_order_writer;
create policy order_writer_select on core.addresses for select to fastgo_order_writer using (true);
-- A phone assignment inserts the mission already accepted.
grant insert (accepted_at) on core.missions to fastgo_order_writer;
grant select (accepted_at) on core.missions to fastgo_order_writer;
grant insert (via) on core.status_events to fastgo_order_writer;

-- ---- (3) the definers -------------------------------------------------------------------------------------------------------------------
-- The reasons that block a driver for an order (R302), in the contract's order. Internal: the app has no EXECUTE.
--   offDuty           not on duty (no row is "off").
--   notAvailable      on duty, but no non-removed phone of the driver made a request within `driver_presence_seconds` before p_at. Never on duty alone.
--                     Positions (`position_at`) come with slice 6: when they do, a recent position counts as presence too.
--   zoneNotCovered    the pickup délégation is not in the driver's zones (an order with no zone is not covered).
--   insuranceExpired  the date is missing or before today in Africa/Tunis (p_at).
--   inspectionExpired the same for the technical inspection.
create function core.driver_block_reasons(p_driver uuid, p_order uuid, p_at timestamptz) returns text[]
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_reasons text[] := '{}';
  v_on boolean;
  v_window integer;
  v_zone uuid;
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_insurance date;
  v_inspection date;
begin
  select d.on_duty into v_on from core.driver_duty d where d.driver_id = p_driver;
  if not coalesce(v_on, false) then
    v_reasons := array_append(v_reasons, 'offDuty');
  else
    select s.driver_presence_seconds into v_window from core.pricing_settings s;
    if not exists (select 1 from core.driver_devices dv
                    where dv.driver_id = p_driver and dv.removed_at is null and dv.last_seen_at is not null
                      and dv.last_seen_at >= p_at - make_interval(secs => v_window)) then
      v_reasons := array_append(v_reasons, 'notAvailable');
    end if;
  end if;
  select coalesce(o.departure_zone_id, a.zone_id) into v_zone
    from core.orders o left join core.addresses a on a.id = o.pickup_address_id where o.id = p_order;
  if v_zone is null or not exists (select 1 from core.driver_zones z where z.driver_id = p_driver and z.zone_id = v_zone) then
    v_reasons := array_append(v_reasons, 'zoneNotCovered');
  end if;
  select p.insurance_until, p.inspection_until into v_insurance, v_inspection from core.driver_profiles p where p.driver_id = p_driver;
  if v_insurance is null or v_insurance < v_today then v_reasons := array_append(v_reasons, 'insuranceExpired'); end if;
  if v_inspection is null or v_inspection < v_today then v_reasons := array_append(v_reasons, 'inspectionExpired'); end if;
  return v_reasons;
end $$;

-- lock_assign of 0028, plus the reasons of the driver at p_at (the API clock, RV-08). Empty when the person is not an eligible driver.
drop function core.lock_assign(uuid, uuid);
create function core.lock_assign(p_order uuid, p_driver uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
  v_eligible boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v := core.lock_order(p_order, 'assign');
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  v_eligible := found;
  return v || jsonb_build_object(
    'driver_eligible', v_eligible,
    'driver_reasons', case when v_eligible then to_jsonb(core.driver_block_reasons(p_driver, p_order, p_at)) else '[]'::jsonb end,
    'active_mission', (select jsonb_build_object('id', m.id, 'status', m.status) from core.missions m
                        where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null));
end $$;

-- assign_mission of 0028, plus: the way (`app` proposes, `phone` creates the mission accepted and moves the order to `assigned` in the same
-- step, as accept_mission of 0033 does), the staff reason as the note of the events, the reasons of the driver checked again under the lock
-- (errcode DR302, the first reason in the hint), and R304: for a `cashPickup` order, cash_blocked after the insert (errcode DR304, hint
-- `cashCeiling` or `cashNotRemitted`); a raise rolls the whole call back, so nothing is written.
drop function core.assign_mission(uuid, uuid, text, timestamptz);
create function core.assign_mission(p_order uuid, p_driver uuid, p_order_status text, p_via text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_at timestamptz;
  v_mission uuid;
  v_reasons text[];
  v_cash text;
  v_mission_status text;
begin
  if p_via is null or p_via not in ('app', 'phone') then
    raise exception 'via refused: %', p_via using errcode = 'invalid_parameter_value';
  end if;
  perform core.assert_order_actor(p_order, 'assign');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_order_status or v_status <> 'confirmed' then
    raise exception 'state conflict: order %', v_status using errcode = 'serialization_failure';
  end if;
  -- The driver row is locked after the order and mission rows (lock order for the driver routes, #49/#50); lock_assign already holds it.
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  if not found then raise exception 'driver not eligible' using errcode = 'invalid_parameter_value'; end if;
  -- Then the duty row FOR SHARE (same order as accept_mission, 0033: order, missions, account, duty): `set_driver_duty` takes it FOR UPDATE, so
  -- a driver going off duty either committed before this read or waits for this transaction. No row: off duty, refused below.
  perform 1 from core.driver_duty d where d.driver_id = p_driver for share;
  perform 1 from core.missions m
   where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'state conflict: order already has an active pickup mission' using errcode = 'serialization_failure'; end if;
  v_at := core.history_time(p_order, p_at);
  -- R302 again, under the lock: the duty, the phone, the papers and the zones may have changed since lock_assign.
  v_reasons := core.driver_block_reasons(p_driver, p_order, v_at);
  if cardinality(v_reasons) > 0 then
    raise exception 'driver not assignable: %', v_reasons[1] using errcode = 'DR302', hint = v_reasons[1];
  end if;
  perform set_config('app.at', v_at::text, true);
  v_mission_status := case p_via when 'phone' then 'accepted' else 'proposed' end;
  insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at)
    values (p_order, p_driver, 'pickup', v_mission_status, v_at, case p_via when 'phone' then v_at end)
    returning id into v_mission;
  -- R304 (per leg): the pickup leg collects the cash of a `cashPickup` order (core.mission_cash_lines); every other payment returns NULL.
  v_cash := gestion.cash_blocked(p_driver, v_mission, v_at);
  if v_cash is not null then
    raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304', hint = v_cash;
  end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
    values (p_order, 'mission', v_mission, null, v_mission_status, v_actor, v_at, nullif(p_reason_note, ''), p_via);
  if p_via = 'phone' then
    update core.orders set status = 'assigned' where id = p_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
      values (p_order, 'order', p_order, 'confirmed', 'assigned', v_actor, v_at, nullif(p_reason_note, ''), p_via);
  end if;
  return jsonb_build_object('mission_id', v_mission, 'order_id', p_order, 'driver_id', p_driver, 'kind', 'pickup',
                            'status', v_mission_status, 'via', p_via, 'expires_at', null);
end $$;

-- DR19: does this driver account exist? Direction cannot read accounts (RLS), and the profile route answers 404 for an unknown driver.
-- Only the roles that may read the profile get an answer; an inactive driver still exists.
create function core.driver_account_exists(p_driver uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select core.actor_has('management', 'operations', 'logistics', 'admin')
     and exists (select 1 from core.accounts a where a.id = p_driver and a.role = 'driver')
$$;

revoke execute on function core.driver_block_reasons(uuid, uuid, timestamptz) from public;
revoke execute on function core.lock_assign(uuid, uuid, timestamptz) from public;
revoke execute on function core.assign_mission(uuid, uuid, text, text, text, timestamptz) from public;
revoke execute on function core.driver_account_exists(uuid) from public;
grant execute on function core.lock_assign(uuid, uuid, timestamptz) to fastgo_app;
grant execute on function core.assign_mission(uuid, uuid, text, text, text, timestamptz) to fastgo_app;
grant execute on function core.driver_account_exists(uuid) to fastgo_app;

-- ---- (4) ownership of the definers ----------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
alter function core.driver_block_reasons(uuid, uuid, timestamptz) owner to fastgo_order_writer;
alter function core.lock_assign(uuid, uuid, timestamptz) owner to fastgo_order_writer;
alter function core.assign_mission(uuid, uuid, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.driver_account_exists(uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
