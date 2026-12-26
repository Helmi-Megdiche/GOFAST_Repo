-- Two small slices in one file: WA4 (R302, the reason noVehicle), then WB4 (GES-07, a replaced odometer).

-- ==== WA4 ====
-- R302 (GES-03, DR19, screen A06): dispatch says the true reason. A driver with no vehicle in service gets `noVehicle` instead of the two
-- expired papers; with a vehicle, a missing or past date keeps `insuranceExpired` and `inspectionExpired`. It blocks every way.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', 'fastgo_order_writer';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- R302, the body of 0142: the only change is the vehicle paragraph (noVehicle).
create or replace function core.driver_block_reasons(p_driver uuid, p_order uuid, p_at timestamptz) returns text[]
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_reasons text[] := '{}';
  v_on boolean;
  v_position timestamptz;
  v_window integer;
  v_zone uuid;
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_insurance date;
  v_inspection date;
  v_has_device boolean := false;
  v_seen timestamptz;
  v_live timestamptz;
  v_platform text;
  v_request_recent boolean;
  v_position_recent boolean;
begin
  select d.on_duty, d.position_at into v_on, v_position from core.driver_duty d where d.driver_id = p_driver;
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- The phone most recently seen (a never seen phone ranks last).
  select true, dv.last_seen_at, dv.platform, dv.live_seen_at into v_has_device, v_seen, v_platform, v_live
    from core.driver_devices dv where dv.driver_id = p_driver and dv.removed_at is null
   order by dv.last_seen_at desc nulls last, dv.id limit 1;
  v_has_device := coalesce(v_has_device, false);
  v_request_recent := v_seen is not null and v_seen >= p_at - make_interval(secs => v_window);
  v_position_recent := v_position is not null and v_position >= p_at - make_interval(secs => v_window);
  if not coalesce(v_on, false) then
    v_reasons := array_append(v_reasons, 'offDuty');
  elsif not (v_request_recent or v_position_recent) then
    v_reasons := array_append(v_reasons, 'notAvailable');
  end if;
  if p_order is null then
    if not exists (select 1 from core.driver_zones z where z.driver_id = p_driver) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  else
    -- the zone to cover: the pickup one, or the recipient's once the order is picked up (R501, R503)
    select case when o.status in ('picked_up', 'in_transit') then coalesce(o.arrival_zone_id, ra.zone_id)
                else coalesce(o.departure_zone_id, a.zone_id) end into v_zone
      from core.orders o left join core.addresses a on a.id = o.pickup_address_id
      left join core.recipients r on r.id = o.recipient_id left join core.addresses ra on ra.id = r.address_id
     where o.id = p_order;
    if v_zone is null or not exists (select 1 from core.driver_zones z where z.driver_id = p_driver and z.zone_id = v_zone) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  end if;
  -- the papers of the vehicle the driver has; no vehicle in service (a retired one has no driver) is `noVehicle`, alone
  select v.insurance_until, v.inspection_until into v_insurance, v_inspection from core.vehicles v where v.driver_id = p_driver;
  if not found then
    v_reasons := array_append(v_reasons, 'noVehicle');
  else
    if v_insurance is null or v_insurance < v_today then v_reasons := array_append(v_reasons, 'insuranceExpired'); end if;
    if v_inspection is null or v_inspection < v_today then v_reasons := array_append(v_reasons, 'inspectionExpired'); end if;
  end if;
  if coalesce(v_on, false) and v_platform = 'ios' and not v_position_recent then
    v_reasons := array_append(v_reasons, 'positionLost');
  end if;
  -- LIVE3 (provisional): no phone, or a phone whose live channel was not open within the window, cannot receive an offer in the app.
  if not v_has_device or v_live is null or v_live < p_at - make_interval(secs => v_window) then
    v_reasons := array_append(v_reasons, 'callOnly');
  end if;
  return v_reasons;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ==== WB4 ====
-- WB4 (GES-07): a replaced odometer. Everything here is PROVISIONAL: the cahier has one line (GES-07).
--
-- * A typed reading with `replaced_km` and `replacement_reason` is a replacement: `replaced_km` is the last km of the OLD odometer, `km` what
--   the NEW one shows (lower, or higher when a used one is fitted). At most one a day and vehicle.
-- * A replacement is the LAST thing of its day: the other readings of that day are of the old odometer. It cuts the readings in periods; the
--   odometer never goes back INSIDE one period. The distance driven is the sum over the periods of (last - first).
-- * A planned maintenance keeps the km LEFT. `due_km` stays as typed, with `due_replacements`: all the replacements in force when it was
--   typed. It is moved when read (`core.maintenance_due_km`), so no replacement rewrites a maintenance.
-- * Lock order, as 0149: the record, then the vehicle.
-- * `core.add_mileage` takes two more arguments, with defaults: the previous API still calls it during a deploy.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.vehicle_mileage
  add column replaced_km integer constraint vehicle_mileage_replaced_km check (replaced_km between 0 and 2000000),
  add column replacement_reason text constraint vehicle_mileage_replacement_reason check (char_length(btrim(replacement_reason)) between 1 and 200),
  -- RV-23: IS NULL on both sides, so no branch can answer NULL (which a CHECK would accept)
  add constraint vehicle_mileage_replacement_pair check ((replaced_km is null) = (replacement_reason is null));
-- core.add_mileage checks first; this is the backstop
create unique index vehicle_mileage_replacement_day on core.vehicle_mileage (vehicle_id, read_on)
  where replaced_km is not null and removed_at is null;
-- core.maintenance_due_km reads the removed ones too, once per maintenance listed
create index vehicle_mileage_replacements on core.vehicle_mileage (vehicle_id) where replaced_km is not null;

-- The ids of the replacements not removed when due_km was typed. No foreign key (an array): a reading is never deleted, only marked removed.
alter table core.vehicle_maintenance add column due_replacements uuid[] not null default '{}';
grant update (due_replacements) on core.vehicle_maintenance to fastgo_driver_writer;

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The readings of a vehicle by period of odometer: period n is after n replacements. A replacement's `km` opens the next period, and a row
-- `closing` (its `replaced_km`, on its day) closes the one before. Internal (no definer).
create function core.odometer_points(p_vehicle uuid) returns table (source text, id uuid, km integer, read_on date, period integer)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with x as (select m.id, m.read_on, m.replaced_km from core.vehicle_mileage m
              where m.vehicle_id = p_vehicle and m.removed_at is null and m.replaced_km is not null)
  select r.source, r.id, r.km, r.read_on,
         (select count(*) from x where x.read_on < r.read_on)::integer
           + (r.source = 'typed' and exists (select 1 from x where x.id = r.id))::integer
    from core.vehicle_readings(p_vehicle) r
  union all
  select 'closing', x.id, x.replaced_km, x.read_on, (select count(*) from x o where o.read_on < x.read_on)::integer from x
$$;

-- The current mileage: the latest day; on it the replacement, else the highest reading.
create or replace function core.vehicle_current_reading(p_vehicle uuid) returns table (km integer, read_on date)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select r.km, r.read_on from core.vehicle_readings(p_vehicle) r
    left join core.vehicle_mileage m on r.source = 'typed' and m.id = r.id
   order by r.read_on desc, (m.replaced_km is not null) desc, r.km desc limit 1
$$;

-- The odometer never goes back: against the readings of the EARLIER and of the LATER days of the same period, the record's own old one left
-- out. The caller holds the vehicle, so two writes at once cannot both pass.
create or replace function core.check_odometer(p_vehicle uuid, p_day date, p_km integer, p_source text, p_id uuid) returns void
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
declare
  v_period integer := (select count(*) from core.vehicle_mileage m
                        where m.vehicle_id = p_vehicle and m.removed_at is null and m.replaced_km is not null and m.read_on < p_day);
begin
  if exists (select 1 from core.odometer_points(p_vehicle) r
              where (r.source, r.id) is distinct from (p_source, p_id) and r.period = v_period and r.read_on < p_day and r.km > p_km) then
    raise exception 'below an earlier reading' using errcode = '22023', hint = 'mileageBelowEarlier';
  end if;
  -- the closing km of the period is also above the readings of its own day
  if exists (select 1 from core.odometer_points(p_vehicle) r
              where (r.source, r.id) is distinct from (p_source, p_id) and r.period = v_period
                and (r.read_on > p_day or (r.source = 'closing' and r.read_on = p_day)) and r.km < p_km) then
    raise exception 'above a later reading' using errcode = '22023', hint = 'mileageAboveLater';
  end if;
end $$;

-- The same rule for a new replacement: the old km closes the period of its day, the new km opens the one the later readings move into.
create function core.check_replacement(p_vehicle uuid, p_day date, p_km integer, p_previous_km integer) returns void
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
declare
  v_period integer := (select count(*) from core.vehicle_mileage m
                        where m.vehicle_id = p_vehicle and m.removed_at is null and m.replaced_km is not null and m.read_on < p_day);
begin
  if exists (select 1 from core.vehicle_mileage m
              where m.vehicle_id = p_vehicle and m.removed_at is null and m.replaced_km is not null and m.read_on = p_day) then
    raise exception 'already replaced that day' using errcode = '22023', hint = 'replacementSameDay';
  end if;
  if exists (select 1 from core.odometer_points(p_vehicle) r
              where r.period = v_period and r.read_on <= p_day and r.km > p_previous_km) then
    raise exception 'below an earlier reading' using errcode = '22023', hint = 'mileageBelowEarlier';
  end if;
  -- includes the closing km of the next replacement, if there is one
  if exists (select 1 from core.odometer_points(p_vehicle) r
              where r.period = v_period and r.read_on > p_day and r.km < p_km) then
    raise exception 'above a later reading' using errcode = '22023', hint = 'mileageAboveLater';
  end if;
end $$;

-- The due km on the odometer of today (of the day it was done, for a done one). Each replacement moves it by (km - replaced_km). With L the
-- day of the latest replacement still in force among those of `p_known` (those in force when it was typed): a later one of `p_known` removed
-- since gives back its move, and a later one not of `p_known` adds its own. Held within 0..2000000 here only.
create function core.maintenance_due_km(p_vehicle uuid, p_due_km integer, p_known uuid[], p_done_on date) returns integer
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with r as (select m.read_on, m.km - m.replaced_km as moved, m.removed_at is null as active, m.id = any (p_known) as known
               from core.vehicle_mileage m where m.vehicle_id = p_vehicle and m.replaced_km is not null),
  l as (select max(r.read_on) as day from r where r.active and r.known)
  select case when p_due_km is null then null else
    greatest(0, least(2000000, p_due_km + coalesce((
      select sum(case when r.active then r.moved else -r.moved end) from r, l
       where (l.day is null or r.read_on > l.day)
         and (r.known and not r.active or r.active and not r.known and (p_done_on is null or r.read_on < p_done_on))), 0)))::integer end
$$;

-- The most urgent first (`grp` 0 overdue, 1 soon, 2 planned; then due_on and due_km, none last), then the done ones (`grp` 3), newest first.
-- `k1`, `k2`: that order as numbers, the key of the cursor.
create or replace function core.maintenance_keys(p_today date, p_soon_days integer, p_soon_km integer)
  returns table (id uuid, vehicle_id uuid, work text, due_on date, due_km integer, done_on date, done_km integer, note text, state text,
                 grp integer, k1 integer, k2 integer)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select w.id, w.vehicle_id, w.work, w.due_on, d.km, w.done_on, w.done_km, w.note, s.state,
         case s.state when 'overdue' then 0 when 'soon' then 1 when 'planned' then 2 else 3 end,
         case when w.done_on is not null then -(w.done_on - date '2000-01-01')
              else coalesce(w.due_on - date '2000-01-01', 2147483647) end,
         case when w.done_on is not null then 0 else coalesce(d.km, 2147483647) end
    from core.vehicle_maintenance w
    left join lateral core.vehicle_current_reading(w.vehicle_id) r on w.done_on is null
   cross join lateral (select core.maintenance_due_km(w.vehicle_id, w.due_km, w.due_replacements, w.done_on)) d(km)
   cross join lateral (select core.maintenance_state(w.due_on, d.km, w.done_on, r.km, p_today, p_soon_days, p_soon_km)) s(state)
   where w.removed_at is null
$$;

-- One audit line: the values before and after, and of a free text only its name (this log is never erased). `p_new` NULL: a removal.
create or replace function core.fleet_audit(p_role text, p_action text, p_entity text, p_id uuid, p_old jsonb, p_new jsonb) returns void
  language sql volatile set search_path = pg_catalog, core, gestion, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  select core.app_user_id(), p_role, p_action, p_entity, p_id::text,
         jsonb_build_object(
           'before', coalesce(jsonb_object_agg(k.key, p_old -> k.key) filter (where not k.free and p_old is not null), '{}'::jsonb),
           'after', coalesce(jsonb_object_agg(k.key, p_new -> k.key) filter (where not k.free and p_new is not null), '{}'::jsonb),
           'typed', coalesce(jsonb_agg(k.key order by k.key) filter (where k.free and p_new is not null), '[]'::jsonb))
    from (select n.key, n.key in ('work', 'note', 'name', 'reference', 'supplier', 'replacement_reason') as free
            from jsonb_each(coalesce(p_new, p_old)) n
           where n.key not in ('id', 'created_by', 'created_at', 'removed_at', 'removed_by', 'due_replacements')
             and (p_new is null or p_old is null and n.value <> 'null'::jsonb or p_old is not null and n.value is distinct from p_old -> n.key)) k
$$;

-- ---- mileage -----------------------------------------------------------------------------------------------------------------------------------
-- One page, newest day first, the replacement first on its day, then the highest km. The cursor is the last row.
drop function core.mileage_list(uuid, date, integer, text, uuid, integer);
create function core.mileage_list(p_vehicle uuid, p_after_on date, p_after_km integer, p_after_source text, p_after_id uuid, p_limit integer,
  p_after_replaced boolean default null)
  returns table (source text, id uuid, km integer, read_on text, can_remove boolean, replacement jsonb)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
begin
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  if not exists (select 1 from core.vehicles v where v.id = p_vehicle) then
    raise exception 'vehicle not found' using errcode = 'no_data_found';
  end if;
  return query
    select r.source, r.id, r.km, to_char(r.read_on, 'YYYY-MM-DD'), r.source = 'typed' and v_role in ('logistics', 'admin'),
           case when m.replaced_km is not null then jsonb_build_object('previous_km', m.replaced_km, 'reason', m.replacement_reason) end
      from core.vehicle_readings(p_vehicle) r
      left join core.vehicle_mileage m on r.source = 'typed' and m.id = r.id
     where p_after_id is null
        or r.read_on < p_after_on
        or (r.read_on = p_after_on
            and ((m.replaced_km is not null) < coalesce(p_after_replaced, false)
                 or ((m.replaced_km is not null) = coalesce(p_after_replaced, false)
                     and (r.km < p_after_km or (r.km = p_after_km and (r.source, r.id) > (p_after_source, p_after_id))))))
     order by r.read_on desc, (m.replaced_km is not null) desc, r.km desc, r.source, r.id
     limit p_limit;
end $$;

-- With `p_previous_km` and `p_reason`, the reading is a replacement of the odometer.
drop function core.add_mileage(uuid, date, integer, timestamptz);
create function core.add_mileage(p_vehicle uuid, p_day date, p_km integer, p_at timestamptz, p_previous_km integer default null,
  p_reason text default null) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_id uuid;
  v_replaced boolean := p_previous_km is not null or p_reason is not null;
begin
  if p_day is null or p_km is null or p_at is null then
    raise exception 'the day, the km and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.lock_vehicles(array[p_vehicle]);
  if not exists (select 1 from core.vehicles v where v.id = p_vehicle) then
    raise exception 'vehicle not found' using errcode = 'no_data_found';
  end if;
  if p_day > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  if v_replaced then
    perform core.check_replacement(p_vehicle, p_day, p_km, p_previous_km);
  else
    perform core.check_odometer(p_vehicle, p_day, p_km, 'typed', null);
  end if;
  insert into core.vehicle_mileage (vehicle_id, read_on, km, replaced_km, replacement_reason, created_by, created_at)
    values (p_vehicle, p_day, p_km, p_previous_km, p_reason, core.app_user_id(), p_at) returning id into v_id;
  perform core.fleet_audit(v_role, 'vehicleMileage.added', 'vehicleMileage', v_id, null,
                           jsonb_build_object('vehicle_id', p_vehicle, 'read_on', p_day, 'km', p_km, 'replaced_km', p_previous_km,
                                              'replacement_reason', p_reason));
  return v_id;
end $$;

-- A replacement is removed only while the two periods it cuts still agree (`laterReadings`).
create or replace function core.remove_mileage(p_vehicle uuid, p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_mileage;
  v_period integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from core.vehicle_mileage m where m.id = p_id and m.vehicle_id = p_vehicle for update;
  if not found then raise exception 'reading not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  perform core.lock_vehicles(array[p_vehicle]);
  if v_old.replaced_km is not null then
    v_period := (select count(*) from core.vehicle_mileage m
                  where m.vehicle_id = p_vehicle and m.removed_at is null and m.replaced_km is not null and m.read_on < v_old.read_on);
    -- every reading of the next period is of a later day than those of the closed one: none may be below them
    if (select min(r.km) from core.odometer_points(p_vehicle) r where r.period = v_period + 1 and r.id <> p_id)
       < (select max(r.km) from core.odometer_points(p_vehicle) r where r.period = v_period and r.id <> p_id) then
      raise exception 'the later readings are of the new odometer' using errcode = '55000', hint = 'laterReadings';
    end if;
  end if;
  update core.vehicle_mileage set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'vehicleMileage.removed', 'vehicleMileage', p_id, jsonb_strip_nulls(to_jsonb(v_old)), null);
end $$;

-- ---- maintenance: the bodies of 0149 with the due km moved -----------------------------------------------------------------------------
-- Adds (`p_id` NULL) or changes the fields present in `p_changes`. The same values again write nothing. The refusals are those of the contract,
-- in its order: 22023 with hints `dueRequired`, `doneKmInvalid`, `futureDate`, `vehicleNotFound`, then the odometer.
create or replace function core.save_maintenance(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_maintenance;
  v_new core.vehicle_maintenance;
  v_row core.vehicle_maintenance;
  v_stored core.vehicle_maintenance;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_stored from core.vehicle_maintenance w where w.id = p_id and w.removed_at is null for update;
    if not found then raise exception 'maintenance not found' using errcode = 'no_data_found'; end if;
  end if;
  -- before the shown due km is read: no replacement is recorded or removed meanwhile
  perform core.lock_vehicles(array[v_stored.vehicle_id, (p_changes ->> 'vehicle_id')::uuid]);
  -- the record as it is read: its due km moved
  v_old := v_stored;
  v_old.due_km := core.maintenance_due_km(v_stored.vehicle_id, v_stored.due_km, v_stored.due_replacements, v_stored.done_on);
  v_new := v_old;
  if p_changes ? 'vehicle_id' then v_new.vehicle_id := (p_changes ->> 'vehicle_id')::uuid; end if;
  if p_changes ? 'work' then v_new.work := p_changes ->> 'work'; end if;
  if p_changes ? 'due_on' then v_new.due_on := (p_changes ->> 'due_on')::date; end if;
  if p_changes ? 'due_km' then v_new.due_km := (p_changes ->> 'due_km')::integer; end if;
  if p_changes ? 'done_on' then v_new.done_on := (p_changes ->> 'done_on')::date; end if;
  if p_changes ? 'done_km' then v_new.done_km := (p_changes ->> 'done_km')::integer; end if;
  if p_changes ? 'note' then v_new.note := p_changes ->> 'note'; end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;

  if v_new.done_on is null and v_new.due_on is null and v_new.due_km is null then
    raise exception 'a planned one needs a date or a mileage' using errcode = '22023', hint = 'dueRequired';
  end if;
  if v_new.done_km is not null and v_new.done_on is null then
    raise exception 'a mileage done needs the day' using errcode = '22023', hint = 'doneKmInvalid';
  end if;
  if v_new.done_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  if not exists (select 1 from core.vehicles v where v.id = v_new.vehicle_id) then
    raise exception 'vehicle not found' using errcode = '22023', hint = 'vehicleNotFound';
  end if;
  if v_new.done_km is not null then
    perform core.check_odometer(v_new.vehicle_id, v_new.done_on, v_new.done_km, 'maintenance', p_id);
  end if;

  -- The typed km and its replacements are kept unless the call changes the shown km or the vehicle.
  v_row := v_new;
  if p_id is null or v_new.vehicle_id is distinct from v_old.vehicle_id or v_new.due_km is distinct from v_old.due_km then
    v_row.due_replacements := array(select m.id from core.vehicle_mileage m
      where v_new.due_km is not null and m.vehicle_id = v_new.vehicle_id and m.removed_at is null and m.replaced_km is not null
        -- entered as done: only those before its day, as when it is read
        and (v_new.done_on is null or m.read_on < v_new.done_on));
  else
    v_row.due_km := v_stored.due_km;
  end if;

  if p_id is null then
    insert into core.vehicle_maintenance (vehicle_id, work, due_on, due_km, due_replacements, done_on, done_km, note, created_by, created_at)
      values (v_row.vehicle_id, v_row.work, v_row.due_on, v_row.due_km, v_row.due_replacements, v_row.done_on, v_row.done_km, v_row.note,
              core.app_user_id(), p_at)
      returning id into v_new.id;
  else
    update core.vehicle_maintenance set vehicle_id = v_row.vehicle_id, work = v_row.work, due_on = v_row.due_on, due_km = v_row.due_km,
           due_replacements = v_row.due_replacements, done_on = v_row.done_on, done_km = v_row.done_km, note = v_row.note
     where id = p_id;
  end if;
  perform core.fleet_audit(v_role, case when p_id is null then 'vehicleMaintenance.created' else 'vehicleMaintenance.changed' end, 'vehicleMaintenance',
                           v_new.id, case when p_id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return v_new.id;
end $$;

create or replace function core.remove_maintenance(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_maintenance;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from core.vehicle_maintenance w where w.id = p_id for update;
  if not found then raise exception 'maintenance not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  -- the log says the due km as it was read
  v_old.due_km := core.maintenance_due_km(v_old.vehicle_id, v_old.due_km, v_old.due_replacements, v_old.done_on);
  update core.vehicle_maintenance set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'vehicleMaintenance.removed', 'vehicleMaintenance', p_id, to_jsonb(v_old), null);
end $$;

revoke execute on function core.maintenance_due_km(uuid, integer, uuid[], date), core.odometer_points(uuid), core.check_replacement(uuid, date, integer, integer),
  core.mileage_list(uuid, date, integer, text, uuid, integer, boolean),
  core.add_mileage(uuid, date, integer, timestamptz, integer, text) from public;
grant execute on function core.mileage_list(uuid, date, integer, text, uuid, integer, boolean),
  core.add_mileage(uuid, date, integer, timestamptz, integer, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
