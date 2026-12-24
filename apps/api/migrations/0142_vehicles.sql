-- XB1 (GES-03, R302, DR19, screen A27): the vehicles and their papers.
--
-- * `core.vehicles` holds the insurance and the inspection. They leave `core.driver_profiles` here, in the same transaction, so R302 has one
--   source at any time: `core.driver_block_reasons` (manual, automatic and round dispatch) reads the vehicle the driver has. A driver without a
--   vehicle has no papers and gets no mission, as a driver with no dates before.
-- * PROVISIONAL (cahier silent): a driver has one vehicle at most and a vehicle one driver at most. The two unique indexes say it alone.
-- * Every driver who had a vehicle, a date, a vehicle document or an accepted application gets a vehicle, its plate to be typed.
-- * The vehicle documents of the library (0133) are linked to the vehicle, and the vehicle papers of an accepted application too.
-- * `core.run_vehicle_paper_alerts`, the worker's pass: one alert 30 days before a paper ends and one at 7 days, for logistics.
-- * No check of the vehicle against the parcels (G-41).

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_driver_writer', 'fastgo_order_writer', 'fastgo_cash_writer'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- Nobody changes a paper, accepts an application or adds a document between the copy and the end of this migration.
lock table core.driver_profiles, core.driver_applications, core.documents in access exclusive mode;

-- ---- the vehicles ---------------------------------------------------------------------------------------------------------------------------
-- A plate as it is compared: no case, space or dash.
create function core.plate_key(p_plate text) returns text
  language sql immutable parallel safe as $$ select translate(lower(p_plate), ' -', '') $$;

-- What names a vehicle in a list: the plate, the name, the driver, those it has.
create function core.vehicle_label(p_plate text, p_name text, p_driver text) returns text
  language sql stable parallel safe as $$ select concat_ws(' · ', p_plate, p_name, p_driver) $$;

create table core.vehicles (
  id uuid primary key default gen_random_uuid(),
  -- the make and model, as staff call it
  name text constraint vehicles_name check (char_length(btrim(name)) between 1 and 60),
  -- RV-23: NULL passes (not set yet, on a vehicle made by this migration); the list is GOFAST's (reponses-gofast.md)
  kind text constraint vehicles_kind check (kind in ('scooter', 'moto', 'voiture', 'utilitaire_leger')),
  -- NULL: not typed yet, on a vehicle made here or by the acceptance of an application
  plate text constraint vehicles_plate_text check (char_length(core.plate_key(plate)) between 2 and 20),
  driver_id uuid references core.accounts (id),
  application_id uuid references core.driver_applications (id),
  -- the LAST valid day, a calendar date in Africa/Tunis; NULL is missing, which counts as expired (R302)
  insurance_until date,
  inspection_until date,
  retired_at timestamptz,
  created_at timestamptz not null,
  constraint vehicles_retired check (retired_at is null or driver_id is null)
);
create unique index vehicles_driver on core.vehicles (driver_id);
create unique index vehicles_plate on core.vehicles (core.plate_key(plate));
create unique index vehicles_application on core.vehicles (application_id);

-- ---- the move -------------------------------------------------------------------------------------------------------------------------------
-- The three tables force row-level security and the migrator has no policy on them (as 0033).
alter table core.driver_profiles no force row level security;
alter table core.driver_applications no force row level security;
alter table core.documents no force row level security;
insert into core.vehicles (kind, driver_id, application_id, insurance_until, inspection_until, created_at)
select coalesce(p.vehicle_kind, a.vehicle_kind), d.driver_id, a.id, p.insurance_until, p.inspection_until, now()
  from (select x.driver_id from core.driver_profiles x where num_nonnulls(x.vehicle_kind, x.insurance_until, x.inspection_until) > 0
        union select x.driver_id from core.driver_applications x where x.status = 'accepted' and x.driver_id is not null
        union select x.driver_id from core.documents x where x.kind = 'vehicle_document') d
  left join core.driver_profiles p on p.driver_id = d.driver_id
  -- an acceptance always creates its driver (0121): one at most
  left join core.driver_applications a on a.driver_id = d.driver_id and a.status = 'accepted';

alter table core.documents add column vehicle_id uuid references core.vehicles (id), drop constraint documents_link;
update core.documents d set vehicle_id = v.id, driver_id = null from core.vehicles v where d.kind = 'vehicle_document' and v.driver_id = d.driver_id;
-- 0133's rule, with the vehicle.
alter table core.documents add constraint documents_link
  check (num_nonnulls(order_id, company_id, account_id, driver_id, vehicle_id) = 1 and case kind
    when 'order_document' then order_id is not null
    when 'customer_document' then company_id is not null or account_id is not null
    when 'contract' then company_id is not null
    when 'vehicle_document' then vehicle_id is not null
    else driver_id is not null end);
create index documents_vehicle on core.documents (vehicle_id) where vehicle_id is not null;
alter table core.driver_profiles force row level security;
alter table core.driver_applications force row level security;
alter table core.documents force row level security;

alter table core.driver_profiles drop column vehicle_kind, drop column insurance_until, drop column inspection_until;

-- ---- the rights -----------------------------------------------------------------------------------------------------------------------------
-- The app login has none: it reads and writes through the definers below (RV-21).
alter table core.vehicles enable row level security;
alter table core.vehicles force row level security;
revoke all on core.vehicles from public;
revoke execute on function core.plate_key(text), core.vehicle_label(text, text, text) from public;
grant execute on function core.plate_key(text) to fastgo_driver_writer, fastgo_order_writer;
grant execute on function core.vehicle_label(text, text, text) to fastgo_order_writer;

grant select on core.vehicles to fastgo_driver_writer, fastgo_order_writer;
grant insert (name, kind, plate, driver_id, application_id, insurance_until, inspection_until, created_at),
      update (name, kind, plate, driver_id, insurance_until, inspection_until, retired_at) on core.vehicles to fastgo_driver_writer;
create policy driver_writer_select on core.vehicles for select to fastgo_driver_writer using (true);
-- DR19: only while a Logistique or Admin acts.
create policy driver_writer_insert on core.vehicles for insert to fastgo_driver_writer with check (core.actor_has('logistics', 'admin'));
create policy driver_writer_update on core.vehicles for update to fastgo_driver_writer
  using (core.actor_has('logistics', 'admin')) with check (core.actor_has('logistics', 'admin'));
create policy order_writer_select on core.vehicles for select to fastgo_order_writer using (true);
-- FOR SHARE needs an UPDATE right; the policy's WITH CHECK refuses every actual update.
grant update (retired_at) on core.vehicles to fastgo_order_writer;
create policy order_writer_lock on core.vehicles for update to fastgo_order_writer using (true) with check (false);
grant select (vehicle_id), insert (vehicle_id) on core.documents to fastgo_order_writer;

-- ---- the staff: the fleet, and the drivers list that shows it ---------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The body of 0119, with the vehicle.
drop function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer);
create function core.driver_list_rows(p_id uuid, p_after_name text, p_after_id uuid, p_limit integer, p_at timestamptz, p_soon integer)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text,
                 vehicle_kind text, zones uuid[], insurance_until text, inspection_until text, insurance text, inspection text,
                 phone_registration_until timestamptz, licence_until text, licence text, renewals jsonb, vehicle jsonb)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_limit is null or p_soon is null then
    raise exception 'p_limit, p_at and p_soon are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select a.id, coalesce(a.full_name, ''), a.phone_e164, coalesce(u.on_duty, false), dv.last_seen_at, dv.platform,
           v.kind,
           coalesce((select array_agg(z.zone_id order by z.zone_id) from core.driver_zones z where z.driver_id = a.id), '{}'::uuid[]),
           to_char(v.insurance_until, 'YYYY-MM-DD'), to_char(v.inspection_until, 'YYYY-MM-DD'),
           case when v.insurance_until is null then 'missing' when v.insurance_until < v_today then 'expired' else 'ok' end,
           case when v.inspection_until is null then 'missing' when v.inspection_until < v_today then 'expired' else 'ok' end,
           -- no phone in use (dv.id is null) and not past its end, else null
           case when dv.id is null and r.expires_at > p_at then r.expires_at end,
           to_char(p.licence_until, 'YYYY-MM-DD'),
           case when p.licence_until is null then 'missing' when p.licence_until < v_today then 'expired' else 'ok' end,
           core.driver_paper_renewals(p.licence_until, v.insurance_until, v.inspection_until, v_today, p_soon),
           case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end
      from core.accounts a
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
      left join core.vehicles v on v.driver_id = a.id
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
revoke execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer) from public;
grant execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer) to fastgo_app;

-- The body of 0121; the vehicle too.
create or replace function core.accept_driver_application(p_id uuid, p_phone text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_app core.driver_applications;
  v_driver uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_app from core.driver_applications a where a.id = p_id for update;
  if not found or v_app.status = 'draft' then raise exception 'application not found' using errcode = 'no_data_found'; end if;
  if v_app.status <> 'received' then
    raise exception 'already decided' using errcode = '55000', hint = 'alreadyDecided';
  end if;
  v_driver := core.create_driver(v_app.full_name, coalesce(p_phone, v_app.phone_e164));
  update core.driver_applications
     set status = 'accepted', decided_at = p_at, decided_by = core.app_user_id(), driver_id = v_driver
   where id = p_id;
  -- the vehicle of the application, for its papers in the library; its dates and its plate are typed next
  insert into core.vehicles (kind, driver_id, application_id, created_at) values (v_app.vehicle_kind, v_driver, p_id, p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driverApplication.accepted', 'driverApplication', p_id::text,
            jsonb_build_object('driver_id', v_driver));
end $$;

-- DR19: the vehicles, the one that needs somebody first: a missing date, then the soonest end. `due` is that order, the key of the cursor.
create function core.vehicle_rows(p_id uuid, p_driver uuid, p_in_service boolean, p_after_due date, p_after_id uuid, p_limit integer,
  p_at timestamptz, p_soon integer)
  returns table (id uuid, name text, kind text, plate text, in_service boolean, driver jsonb, insurance_until text, inspection_until text,
                 insurance text, inspection text, renewals jsonb, due text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_limit is null or p_soon is null then
    raise exception 'p_limit, p_at and p_soon are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select v.id, v.name, v.kind, v.plate, v.retired_at is null,
           case when a.id is not null then jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, '')) end,
           to_char(v.insurance_until, 'YYYY-MM-DD'), to_char(v.inspection_until, 'YYYY-MM-DD'),
           case when v.insurance_until is null then 'missing' when v.insurance_until < v_today then 'expired' else 'ok' end,
           case when v.inspection_until is null then 'missing' when v.inspection_until < v_today then 'expired' else 'ok' end,
           core.driver_paper_renewals(null, v.insurance_until, v.inspection_until, v_today, p_soon),
           to_char(k.due, 'YYYY-MM-DD')
      from core.vehicles v
      left join core.accounts a on a.id = v.driver_id
     cross join lateral (select case when num_nulls(v.insurance_until, v.inspection_until) > 0 then date '0001-01-01'
                                     else least(v.insurance_until, v.inspection_until) end) k(due)
     where (p_id is null or v.id = p_id)
       and (p_driver is null or v.driver_id = p_driver)
       and (p_in_service is null or (v.retired_at is null) = p_in_service)
       and (p_after_id is null or (k.due, v.id) > (p_after_due, p_after_id))
     order by k.due, v.id
     limit p_limit;
end $$;

-- The papers to renew over EVERY vehicle in service (not one page), counted on the rows of the list. vehicle_rows checks the caller.
create function core.vehicle_renewals_total(p_soon integer, p_at timestamptz) returns integer
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(sum(jsonb_array_length(r.renewals)), 0)::integer
    from core.vehicle_rows(null, null, true, null, null, 2147483647, p_at, p_soon) r
$$;

-- DR19: adds a vehicle (`p_id` NULL) or changes the fields present in `p_changes`: name, kind, plate, driver_id, insurance_until,
-- inspection_until, in_service. Out of service, it leaves its driver. The same values again write nothing. The two unique indexes refuse a plate
-- or a driver already taken, whoever wins the race.
create function core.save_vehicle(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicles;
  v_new core.vehicles;
  v_constraint text;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from core.vehicles v where v.id = p_id for update;
    if not found then raise exception 'vehicle not found' using errcode = 'no_data_found'; end if;
  end if;
  v_new := v_old;
  if p_changes ? 'name' then v_new.name := p_changes ->> 'name'; end if;
  if p_changes ? 'kind' then v_new.kind := p_changes ->> 'kind'; end if;
  if p_changes ? 'plate' then v_new.plate := p_changes ->> 'plate'; end if;
  if p_changes ? 'insurance_until' then v_new.insurance_until := (p_changes ->> 'insurance_until')::date; end if;
  if p_changes ? 'inspection_until' then v_new.inspection_until := (p_changes ->> 'inspection_until')::date; end if;
  if (p_changes ->> 'in_service')::boolean then
    v_new.retired_at := null;
  elsif not (p_changes ->> 'in_service')::boolean then
    v_new.retired_at := coalesce(v_old.retired_at, p_at);
    v_new.driver_id := null;
  end if;
  if p_changes ? 'driver_id' then v_new.driver_id := (p_changes ->> 'driver_id')::uuid; end if;
  if v_new.retired_at is not null and v_new.driver_id is not null then
    raise exception 'out of service' using errcode = '55000', hint = 'outOfService';
  end if;
  if v_new.driver_id is not null and v_new.driver_id is distinct from v_old.driver_id then
    perform 1 from core.accounts a where a.id = v_new.driver_id and a.role = 'driver' and a.status = 'active' for share;
    if not found then raise exception 'driver not found' using errcode = '22023', hint = 'driverNotFound'; end if;
  end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;

  begin
    if p_id is null then
      insert into core.vehicles (name, kind, plate, driver_id, insurance_until, inspection_until, created_at)
        values (v_new.name, v_new.kind, v_new.plate, v_new.driver_id, v_new.insurance_until, v_new.inspection_until, p_at)
        returning id into v_new.id;
    else
      update core.vehicles set name = v_new.name, kind = v_new.kind, plate = v_new.plate, driver_id = v_new.driver_id,
             insurance_until = v_new.insurance_until, inspection_until = v_new.inspection_until, retired_at = v_new.retired_at
       where id = p_id;
    end if;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'vehicles_driver' then
      raise exception 'the driver has a vehicle' using errcode = '55000', hint = 'driverHasVehicle';
    end if;
    raise exception 'plate taken' using errcode = '22023', hint = 'plateTaken';
  end;

  -- The dates and the driver as they were and are (they decide who gets a mission); of a name or a plate, only that it changed: this log is
  -- never erased.
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select core.app_user_id(), v_role, case when p_id is null then 'vehicle.created' else 'vehicle.changed' end, 'vehicle', v_new.id::text,
           jsonb_build_object(
             'before', coalesce(jsonb_object_agg(n.key, o.value) filter (where n.key not in ('name', 'plate')), '{}'::jsonb),
             'after', coalesce(jsonb_object_agg(n.key, n.value) filter (where n.key not in ('name', 'plate')), '{}'::jsonb),
             'typed', coalesce(jsonb_agg(n.key order by n.key) filter (where n.key in ('name', 'plate')), '[]'::jsonb))
      from jsonb_each(to_jsonb(v_new) - 'id' - 'application_id' - 'created_at') n
      left join jsonb_each(to_jsonb(v_old)) o on o.key = n.key
     where n.value is distinct from coalesce(o.value, 'null'::jsonb);
  return v_new.id;
end $$;

revoke execute on function core.vehicle_rows(uuid, uuid, boolean, date, uuid, integer, timestamptz, integer),
  core.vehicle_renewals_total(integer, timestamptz), core.save_vehicle(uuid, jsonb, timestamptz) from public;
grant execute on function core.vehicle_rows(uuid, uuid, boolean, date, uuid, integer, timestamptz, integer),
  core.vehicle_renewals_total(integer, timestamptz), core.save_vehicle(uuid, jsonb, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the alert ------------------------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding'));

grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- The only writer of that alert, as gestion.claim_alert (0137): the kind, the rule and the role are fixed here. A second alert with the same
-- key is ignored.
create function gestion.vehicle_paper_alert(p_vehicle uuid, p_driver uuid, p_plate text, p_paper text, p_until date, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, driver_id, details, dedupe_key, created_at)
  values ('vehiclePaperEnding', 'R302', 'logistics', 'vehicle', p_vehicle::text, p_driver,
          jsonb_build_object('plate', p_plate, 'paper', p_paper, 'until', to_char(p_until, 'YYYY-MM-DD')), p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;
revoke execute on function gestion.vehicle_paper_alert(uuid, uuid, text, text, date, text, timestamptz) from public;
grant execute on function gestion.vehicle_paper_alert(uuid, uuid, text, text, date, text, timestamptz) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- what reads the vehicle of a driver, the worker's pass and the documents (fastgo_order_writer) ------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- R302, the body of 0097: the only change is where the two dates are read.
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
  -- the papers of the vehicle the driver has; no vehicle, no papers
  select v.insurance_until, v.inspection_until into v_insurance, v_inspection from core.vehicles v where v.driver_id = p_driver;
  if v_insurance is null or v_insurance < v_today then v_reasons := array_append(v_reasons, 'insuranceExpired'); end if;
  if v_inspection is null or v_inspection < v_today then v_reasons := array_append(v_reasons, 'inspectionExpired'); end if;
  if coalesce(v_on, false) and v_platform = 'ios' and not v_position_recent then
    v_reasons := array_append(v_reasons, 'positionLost');
  end if;
  -- LIVE3 (provisional): no phone, or a phone whose live channel was not open within the window, cannot receive an offer in the app.
  if not v_has_device or v_live is null or v_live < p_at - make_interval(secs => v_window) then
    v_reasons := array_append(v_reasons, 'callOnly');
  end if;
  return v_reasons;
end $$;

-- The bodies of 0132, 0081 and 0138: the kind of vehicle shown is the one of the driver's vehicle.
create or replace function core.dispatch_ranked(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean, distance_m integer, distance_precision text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp
  -- the row estimates of the set functions make the planner compile this small query (JIT): tens of ms per call for nothing
  set jit = off as $$
declare
  v_window integer;
  v_to public.geography;
  v_precision text;
begin
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- the pickup only: the parcels of a delivery are at the depot, whose place is not in the data
  select coalesce(a.location, public.ST_PointOnSurface(z.area::public.geometry)::public.geography),
         case when a.location is not null then 'pin' else 'zone' end
    into v_to, v_precision
    from core.orders o
    left join core.addresses a on a.id = o.pickup_address_id
    left join core.zones z on z.id = coalesce(o.departure_zone_id, a.zone_id)
   where o.id = p_order and o.status = 'confirmed';
  return query
  -- materialized: R302 is judged once per driver, not once per use of its result
  with d as materialized (
    select a.id as driver_id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone,
           coalesce(u.on_duty, false) as on_duty, dv.last_seen_at, dv.platform as device_platform,
           (select count(*)::integer from core.missions m
             where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as active_missions,
           v.kind as vehicle_kind, u.position_at,
           core.driver_block_reasons(a.id, p_order, p_at) as blocking,
           -- to 100 m: a rough figure, never a place
           (round(public.ST_Distance(public.ST_SetSRID(public.ST_MakePoint(pos.lng, pos.lat), 4326)::public.geography, v_to) / 100) * 100)::integer
             as distance
      from core.accounts a
      -- R305: a point of the current duty, and recent
      left join lateral (select x.lat, x.lng from core.driver_last_position(a.id) x
                          where x.taken_at >= p_at - make_interval(secs => v_window)) pos on true
      left join core.driver_duty u on u.driver_id = a.id
      left join core.vehicles v on v.driver_id = a.id
      left join lateral (select x.last_seen_at, x.platform from core.driver_devices x
                          where x.driver_id = a.id and x.removed_at is null
                          order by x.last_seen_at desc nulls last, x.id limit 1) dv on true
     where a.role = 'driver' and a.status = 'active')
  select d.driver_id, d.name, d.phone, d.on_duty, d.last_seen_at, d.device_platform, d.active_missions, d.vehicle_kind, d.position_at,
         case when d.on_duty then array['onDuty', case when d.active_missions > 0 then 'busy' else 'free' end] else '{}'::text[] end || d.blocking,
         cardinality(d.blocking) = 0,
         d.distance, case when d.distance is not null then v_precision end
    from d
   order by (cardinality(d.blocking) = 0) desc, (d.active_missions > 0), d.active_missions, d.distance nulls last, d.name, d.driver_id;
end $$;
create or replace function core.dispatch_map(p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_window integer;
  v_drivers jsonb;
  v_rides jsonb;
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  select s.driver_presence_seconds into v_window from core.pricing_settings s;

  select coalesce(jsonb_agg(jsonb_build_object(
      'driver_id', a.id,
      'name', coalesce(a.full_name, ''),
      'vehicle_kind', v.kind,
      'state', case when m.on_run then 'onRun' when m.offered then 'offered' else 'free' end,
      'position', case when pos.taken_at is null then null else jsonb_build_object(
        'lat', pos.lat, 'lng', pos.lng, 'accuracy_m', pos.accuracy_m,
        'at', to_char(pos.taken_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'source', pos.source,
        'lost', pos.taken_at < p_at - make_interval(secs => v_window)) end
    ) order by coalesce(a.full_name, ''), a.id), '[]'::jsonb) into v_drivers
    from core.accounts a
    join core.driver_duty d on d.driver_id = a.id and d.on_duty
    left join core.vehicles v on v.driver_id = a.id
    left join lateral core.driver_last_position(a.id) pos on true
    cross join lateral (
      select coalesce(bool_or(x.status in ('accepted', 'arrived')), false) as on_run, coalesce(bool_or(x.status = 'proposed'), false) as offered
        from core.missions x where x.driver_id = a.id and x.end_reason is null
    ) m
   where a.role = 'driver' and a.status = 'active';

  select coalesce(jsonb_agg(jsonb_build_object(
      'mission_id', m.id,
      'order_id', o.id,
      'tracking_number', o.tracking_number,
      'service', o.service,
      'kind', m.kind,
      'status', m.status,
      'driver_id', a.id,
      'driver_name', coalesce(a.full_name, ''),
      'pickup', core.map_stop(coalesce(o.departure_zone_id, pa.zone_id), pa.location),
      'delivery', core.map_stop(coalesce(o.arrival_zone_id, ra.zone_id), ra.location)
    ) order by m.accepted_at nulls last, m.id), '[]'::jsonb) into v_rides
    from core.missions m
    join core.accounts a on a.id = m.driver_id
    join core.orders o on o.id = m.order_id
    join core.addresses pa on pa.id = o.pickup_address_id
    join core.recipients r on r.id = o.recipient_id
    left join core.addresses ra on ra.id = r.address_id
   where m.status in ('accepted', 'arrived') and m.end_reason is null;

  return jsonb_build_object('lost_after_seconds', v_window, 'drivers', v_drivers, 'rides', v_rides);
end $$;
create or replace function core.round_read(p_round uuid, p_day date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_day date := coalesce(p_day, (p_at at time zone 'Africa/Tunis')::date);
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return jsonb_build_object('day', v_day, 'items', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', r.id, 'name', r.name, 'start_at', r.start_at, 'revision', r.revision,
             'editable', core.round_open(r.start_at, r.canceled_at, p_at),
             'driver', (select jsonb_build_object('driver_id', a.id, 'name', coalesce(a.full_name, ''), 'vehicle_kind', v.kind)
                          from core.accounts a left join core.vehicles v on v.driver_id = a.id where a.id = r.driver_id),
             'stops', (select coalesce(jsonb_agg(jsonb_build_object(
                          'order_id', s.order_id, 'leg', s.leg, 'tracking_number', o.tracking_number, 'state', st.state,
                          'place', case s.leg when 'pickup' then core.map_stop(coalesce(o.departure_zone_id, pa.zone_id), pa.location)
                                   else core.map_stop(coalesce(o.arrival_zone_id, ra.zone_id), ra.location) end,
                          'contact_name', coalesce(case s.leg when 'pickup' then o.sender_name else rc.name end, ''),
                          -- R503: on a new try, the window the recipient picked wins over the one of the order
                          'window', case when s.leg = 'pickup'
                                         then case when o.pickup_slot_start is not null and o.pickup_slot_end is not null
                                                   then jsonb_build_object('start_at', o.pickup_slot_start, 'end_at', o.pickup_slot_end) end
                                         when pc.window_start is not null
                                         then jsonb_build_object('start_at', pc.window_start, 'end_at', pc.window_end)
                                         when o.delivery_slot_start is not null and o.delivery_slot_end is not null
                                         then jsonb_build_object('start_at', o.delivery_slot_start, 'end_at', o.delivery_slot_end) end,
                          'parcel_count', pc.n,
                          'ended_at', case when st.state in ('done', 'failed') then m.finished_at end) order by s.position), '[]'::jsonb)
                         from core.round_stops s
                         join core.orders o on o.id = s.order_id
                         left join core.addresses pa on pa.id = o.pickup_address_id
                         left join core.recipients rc on rc.id = o.recipient_id
                         left join core.addresses ra on ra.id = rc.address_id
                         left join core.missions m on m.id = s.mission_id
                        cross join lateral (select core.round_stop_state(s.mission_id, s.order_id, s.leg) as state) st
                        -- the parcels of the leg: of its mission, else those that can leave, else all
                        cross join lateral (
                          select count(*)::integer as n,
                                 (array_agg(w.start_at order by w.start_at, x.id) filter (where w.start_at is not null))[1] as window_start,
                                 (array_agg(w.end_at order by w.start_at, x.id) filter (where w.start_at is not null))[1] as window_end
                            from core.parcels x left join lateral core.recipient_window(x.id) w on s.leg = 'delivery'
                           where x.order_id = s.order_id and x.status <> 'canceled'
                             and (s.leg = 'pickup'
                                  or case when st.state in ('accepted', 'arrived', 'done', 'failed')
                                          then core.delivery_leg_parcel(s.order_id, x.id, m.id, m.status, m.accepted_at)
                                          when st.state = 'waiting' then x.id in (select core.delivery_ready_parcels(s.order_id))
                                          else true end)) pc
                        where s.round_id = r.id)
           ) order by r.start_at, r.name, r.id), '[]'::jsonb)
      from core.rounds r
     where r.canceled_at is null
       and case when p_round is not null then r.id = p_round else (r.start_at at time zone 'Africa/Tunis')::date = v_day end));
end $$;
create or replace function core.round_drivers(p_round uuid, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set jit = off as $$
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  if not exists (select 1 from core.rounds r where r.id = p_round and r.canceled_at is null) then
    raise exception 'round not found' using errcode = 'no_data_found';
  end if;
  return (
    -- `zone`: the only thing `core.driver_block_reasons` reads from the order (its body of 0097: keep the two the same). `collects`:
    -- `gestion.cash_offer` is null whatever the driver when the leg collects no cash.
    with stops as materialized (
      select s.order_id, s.leg,
             case when o.status in ('picked_up', 'in_transit') then coalesce(o.arrival_zone_id, ra.zone_id)
                  else coalesce(o.departure_zone_id, pa.zone_id) end as zone,
             gestion.cash_offer(null, s.order_id, s.leg, p_at) is not null as collects
        from core.round_stops s
        join core.orders o on o.id = s.order_id
        left join core.addresses pa on pa.id = o.pickup_address_id
        left join core.recipients rc on rc.id = o.recipient_id
        left join core.addresses ra on ra.id = rc.address_id
       where s.round_id = p_round and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting'),
    zones as materialized (
      select zone, (array_agg(order_id))[1] as order_id from stops group by zone),
    drivers as (
      select a.id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone, coalesce(u.on_duty, false) as on_duty, v.kind as vehicle_kind,
             (select count(*)::integer from core.missions m
               where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as active_missions,
             coalesce((select jsonb_agg(jsonb_build_object('reason', t.reason, 'stop_count', t.n) order by t.first, t.reason)
                         from (with judged as materialized (
                                 select z.zone, core.driver_block_reasons(a.id, z.order_id, p_at) as reasons from zones z)
                               select x.reason, count(*)::integer as n, min(x.i) as first
                                 from (select q.reason, q.i
                                         from stops s join judged j on j.zone is not distinct from s.zone
                                        cross join lateral unnest(j.reasons) with ordinality as q (reason, i)
                                        union all
                                       -- after the others of the same stop
                                       select gestion.cash_offer(a.id, s.order_id, s.leg, p_at) ->> 'blocked', cardinality(j.reasons) + 1
                                         from stops s join judged j on j.zone is not distinct from s.zone
                                        where s.collects) x
                                where x.reason is not null and x.reason not in ('positionLost', 'callOnly')
                                group by x.reason) t), '[]'::jsonb) as refusals
        from core.accounts a
        left join core.driver_duty u on u.driver_id = a.id
        left join core.vehicles v on v.driver_id = a.id
       where a.role = 'driver' and a.status = 'active')
    select coalesce(jsonb_agg(jsonb_build_object(
             'driver_id', d.id, 'name', d.name, 'phone', d.phone, 'on_duty', d.on_duty, 'vehicle_kind', d.vehicle_kind,
             'active_missions', d.active_missions, 'eligible', d.refusals = '[]'::jsonb, 'refusals', d.refusals)
           order by (d.refusals = '[]'::jsonb) desc, d.on_duty desc, d.active_missions, d.name, d.id), '[]'::jsonb)
      from drivers d);
end $$;

-- The papers that need an alert at p_at, with its key: one at p_first days or less before the end, another at p_last days or less, ended ones
-- included. A new date is a new key. The one rule of the pass below, which raises what is here and closes what is no longer.
create function core.vehicle_papers_ending(p_at timestamptz, p_first integer, p_last integer)
  returns table (vehicle_id uuid, driver_id uuid, plate text, paper text, until date, dedupe_key text)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select v.id, v.driver_id, v.plate, x.paper, x.until,
         concat_ws(':', 'GES-03', v.id, x.paper, to_char(x.until, 'YYYY-MM-DD'), case when d.days_left <= p_last then p_last else p_first end)
    from core.vehicles v
   cross join lateral (values ('insurance', v.insurance_until), ('inspection', v.inspection_until)) x(paper, until)
   cross join lateral (select x.until - (p_at at time zone 'Africa/Tunis')::date) d(days_left)
   where v.retired_at is null and d.days_left <= p_first
$$;

-- One pass at p_at (the worker's clock, RV-08). Returns {alerts, closed, skipped}. The vehicle is locked and judged again; one that another
-- transaction holds is left to the next pass. Each alert is its own savepoint.
create function core.run_vehicle_paper_alerts(p_at timestamptz, p_first integer, p_last integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  v_reopened integer := 0;
  r record;
begin
  if p_at is null or p_first is null or p_last is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select e.vehicle_id, e.dedupe_key from core.vehicle_papers_ending(p_at, p_first, p_last) e
            where not exists (select 1 from gestion.staff_alerts a where a.dedupe_key = e.dedupe_key)
            order by e.until, e.dedupe_key loop
   begin
    perform 1 from core.vehicles v where v.id = r.vehicle_id for share skip locked;
    continue when not found;
    -- a new statement: the vehicle as it is once locked
    if (select gestion.vehicle_paper_alert(e.vehicle_id, e.driver_id, e.plate, e.paper, e.until, e.dedupe_key, p_at)
          from core.vehicle_papers_ending(p_at, p_first, p_last) e where e.dedupe_key = r.dedupe_key) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this paper only: tried again by the next pass
   end;
  end loop;

  -- An alert the server closed comes back when its paper needs it again: a wrong date put right, a vehicle back in service. The key lets it be
  -- raised only once, so the same alert opens again. One that a person handled stays handled.
  update gestion.staff_alerts a set handled_at = null
   where a.handled_at is not null and a.handled_by is null and a.kind = 'vehiclePaperEnding'
     and exists (select 1 from core.vehicle_papers_ending(p_at, p_first, p_last) e where e.dedupe_key = a.dedupe_key);
  get diagnostics v_reopened = row_count;
  v_alerts := v_alerts + v_reopened;

  -- A new date, a vehicle out of service, or the alert at p_last days that takes over from the one at p_first.
  update gestion.staff_alerts a set handled_at = p_at
   where a.handled_at is null and a.kind = 'vehiclePaperEnding'
     and not exists (select 1 from core.vehicle_papers_ending(p_at, p_first, p_last) e where e.dedupe_key = a.dedupe_key);
  get diagnostics v_closed = row_count;
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.vehicle_papers_ending(timestamptz, integer, integer), core.run_vehicle_paper_alerts(timestamptz, integer, integer) from public;
grant execute on function core.run_vehicle_paper_alerts(timestamptz, integer, integer) to fastgo_worker;

-- The bodies of 0137, with the paper an alert is about.
create or replace function core.live_alert_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  -- The id is cast only when it reads as a uuid: the event must never make the alert's own insert fail.
  if new.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if new.entity = 'order' then
      v_order := new.entity_id::uuid;
    elsif new.entity = 'parcel' then
      select p.order_id into v_order from core.parcels p where p.id = new.entity_id::uuid;
    end if;
  end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object(
      'name', 'alert.created',
      'data', jsonb_build_object('alert_id', new.id, 'kind', new.kind, 'rule', new.rule, 'recipient_role', new.recipient_role,
        'driver_id', new.driver_id, 'order_id', v_order,
        'tracking_number', (select o.tracking_number from core.orders o where o.id = v_order),
        'document_number', case when new.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then new.details ->> 'number' end,
        'ticket_ref', case when new.kind = 'claimAnswerLate' then new.details ->> 'ref' end,
        'vehicle_paper', case when new.kind = 'vehiclePaperEnding' then jsonb_build_object('vehicle_id', new.entity_id, 'plate', new.details ->> 'plate',
                               'paper', new.details ->> 'paper', 'until', new.details ->> 'until') end,
        'created_at', to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
      'audience', jsonb_build_object('roles', jsonb_build_array(new.recipient_role))));
  return null;
end $$;

create or replace function core.staff_alert_items(p_ids uuid[]) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'kind', a.kind, 'rule', a.rule, 'recipient_role', a.recipient_role,
           'driver', case when d.id is not null then jsonb_build_object('id', d.id, 'name', coalesce(d.full_name, '')) end,
           'order_id', o.id, 'tracking_number', o.tracking_number,
           'document_number', case when a.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then s.details ->> 'number' end,
           'ticket_ref', case when a.kind = 'claimAnswerLate' then s.details ->> 'ref' end,
           'vehicle_paper', case when a.kind = 'vehiclePaperEnding' then jsonb_build_object('vehicle_id', a.entity_id, 'plate', s.details ->> 'plate',
                                  'paper', s.details ->> 'paper', 'until', s.details ->> 'until') end,
           'created_at', to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'state', case when a.handled_at is null then 'open' else 'handled' end,
           'handled_at', to_char(a.handled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'handled_by', case when h.id is not null then jsonb_build_object('id', h.id, 'name', coalesce(h.full_name, '')) end)
           order by a.created_at desc, a.id desc), '[]')
    from (select m.*, case when m.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then m.entity_id::uuid end as ref
            from core.own_staff_alerts() m where m.id = any (p_ids)) a
    left join gestion.staff_alerts s on s.id = a.id
    left join core.parcels p on a.entity = 'parcel' and p.id = a.ref
    left join core.orders o on o.id = case a.entity when 'order' then a.ref when 'parcel' then p.order_id end
    left join core.accounts d on d.id = a.driver_id
    left join core.accounts h on h.id = a.handled_by
$$;

-- The bodies of 0133: a vehicle document is linked to its vehicle.
create or replace function core.document_uploads(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'upload'::text, d.id, d.kind, f.file_name, f.mime_type, l.type, l.id, l.label, d.created_at,
           case d.kind when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                       when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                       else s.document_vehicle_months end,
           d.expires_on,
           me.role = any (core.document_managers(d.kind))
             or (d.created_by = me.id and me.role = any (core.document_adders(d.kind)))
      from (select a.id, a.role from core.accounts a where a.id = core.app_user_id() and a.status = 'active') me
     cross join core.pricing_settings s
      join core.documents d on d.removed_at is null and me.role = any (core.document_readers(d.kind))
      join core.files f on f.id = d.file_id and f.scanned_at is not null
      left join core.orders o on o.id = d.order_id
      left join core.companies c on c.id = d.company_id
      left join core.accounts p on p.id = coalesce(d.account_id, d.driver_id)
      left join core.vehicles v on v.id = d.vehicle_id
      left join core.accounts w on w.id = v.driver_id
     cross join lateral (select case when d.order_id is not null then 'order' when d.driver_id is not null then 'driver'
                                     when d.vehicle_id is not null then 'vehicle' else 'customer' end,
                                coalesce(d.order_id, d.company_id, d.account_id, d.driver_id, d.vehicle_id),
                                coalesce(o.tracking_number, c.legal_name, p.full_name,
                                         core.vehicle_label(v.plate, v.name, w.full_name), '')) l(type, id, label)
     where (p_only is null or d.id = p_only)
       and (p_link_id is null
            or (p_link_type = 'order' and d.order_id = p_link_id)
            or (p_link_type = 'driver' and d.driver_id = p_link_id)
            or (p_link_type = 'vehicle' and d.vehicle_id = p_link_id)
            or (p_link_type = 'customer' and (d.company_id = p_link_id or d.account_id = p_link_id)))
       and (p_after_id is null or (d.created_at, d.id) < (p_after_at, p_after_id))
       and core.document_matches(d.kind, f.file_name, l.label, p_kinds, p_q, p_match_kinds)
     order by d.created_at desc, d.id desc
     limit p_limit;
end $$;

create or replace function core.document_papers(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'driver_application'::text, x.id, k.kind, n.name, x.mime_type, l.type, l.id, l.label, f.created_at,
           null::integer, null::date, false
      from core.driver_applications a
      join core.driver_application_files f on f.application_id = a.id
      join core.files x on x.id = f.file_id and x.scanned_at is not null
     cross join lateral (select case when f.kind in ('cin', 'licence', 'bank_details') then 'driver_document' else 'vehicle_document' end) k(kind)
      left join core.vehicles v on v.application_id = a.id and k.kind = 'vehicle_document'
      left join core.accounts w on w.id = case when v.id is null then a.driver_id else v.driver_id end
     cross join lateral (select case when v.id is null then 'driver' else 'vehicle' end, coalesce(v.id, a.driver_id),
                                case when v.id is null then coalesce(w.full_name, '')
                                     else core.vehicle_label(v.plate, v.name, w.full_name) end) l(type, id, label)
     cross join lateral (select a.reference || '-' || f.kind || '.' || core.document_extension(x.mime_type)) n(name)
     where a.status = 'accepted' and a.driver_id is not null
       and exists (select 1 from core.accounts me where me.id = core.app_user_id() and me.status = 'active'
                    and me.role = any (core.document_readers('application_paper')))
       and (p_only is null or x.id = p_only)
       and (p_link_id is null or (p_link_type = l.type and l.id = p_link_id))
       and (p_after_id is null or (f.created_at, x.id) < (p_after_at, p_after_id))
       and core.document_matches(k.kind, n.name, l.label, p_kinds, p_q, p_match_kinds)
     order by f.created_at desc, x.id desc
     limit p_limit;
end $$;

create or replace function core.create_document(p_kind text, p_link uuid, p_expires date, p_key text, p_mime text, p_size integer, p_sha text,
  p_name text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
  v_order uuid;
  v_company uuid;
  v_account uuid;
  v_driver uuid;
  v_vehicle uuid;
  v_id uuid;
begin
  if p_kind is null or p_link is null or p_at is null then
    raise exception 'kind, link and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role = any (core.document_adders(p_kind)) for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_kind = 'order_document' then
    select o.id into v_order from core.orders o where o.id = p_link;
  elsif p_kind in ('customer_document', 'contract') then
    -- a contract: an active merchant company only; a closed company keeps the documents of a customer
    select c.id into v_company from core.companies c where c.id = p_link and (p_kind = 'customer_document' or c.status = 'active');
    if v_company is null and p_kind = 'customer_document' then
      select a.id into v_account from core.accounts a
       where a.id = p_link and a.kind = 'customer' and a.role = 'individual' and a.status = 'active' for share;
    end if;
  elsif p_kind = 'vehicle_document' then
    select v.id into v_vehicle from core.vehicles v where v.id = p_link;
  else
    select a.id into v_driver from core.accounts a where a.id = p_link and a.role = 'driver' and a.status = 'active' for share;
  end if;
  if num_nonnulls(v_order, v_company, v_account, v_driver, v_vehicle) = 0 then
    raise exception 'nothing to link to' using errcode = '22023', hint = 'linkNotFound';
  end if;
  if p_key is null then return null; end if;
  if p_key !~ '^document/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.documents (id, kind, order_id, company_id, account_id, driver_id, vehicle_id, file_id, expires_on, created_by, created_at)
    values (gen_random_uuid(), p_kind, v_order, v_company, v_account, v_driver, v_vehicle, v_file, p_expires, v_actor, p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'document.added', 'document', v_id::text,
            jsonb_build_object('kind', p_kind, 'link_id', p_link));
  return v_id;
end $$;

create or replace function core.document_links(p_kind text, p_q text) returns table (id uuid, label text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_q text := lower(p_q);
  -- a local number (8 digits) or E.164, spaces allowed
  v_phone text := case when replace(p_q, ' ', '') ~ '^[0-9]{8}$' then '+216' || replace(p_q, ' ', '') else replace(p_q, ' ', '') end;
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_adders(p_kind))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if v_q is null or char_length(v_q) < 2 then return; end if;
  if p_kind = 'order_document' then
    return query select o.id, o.tracking_number from core.orders o
      where starts_with(lower(o.tracking_number), v_q) order by o.tracking_number limit 10;
  elsif p_kind in ('customer_document', 'contract') then
    return query
      select r.id, r.label from (
        select c.id, c.legal_name as label from core.companies c
         where (p_kind = 'customer_document' or c.status = 'active')
           and (position(v_q in lower(c.legal_name)) > 0
                or exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                            where m.company_id = c.id and m.removed_at is null and a.phone_e164 = v_phone))
        union all
        select a.id, coalesce(a.full_name, '') from core.accounts a
         where p_kind = 'customer_document' and a.kind = 'customer' and a.role = 'individual' and a.status = 'active'
           and (position(v_q in lower(coalesce(a.full_name, ''))) > 0 or a.phone_e164 = v_phone)) r
       order by r.label, r.id limit 10;
  elsif p_kind = 'vehicle_document' then
    -- a plate is found with or without its spaces
    return query select v.id, core.vehicle_label(v.plate, v.name, a.full_name)
      from core.vehicles v left join core.accounts a on a.id = v.driver_id
     where position(v_q in lower(core.vehicle_label(v.plate, v.name, a.full_name))) > 0
        or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
     order by v.retired_at nulls first, 2, v.id limit 10;
  else
    return query select a.id, a.full_name from core.accounts a
      where a.role = 'driver' and a.status = 'active' and position(v_q in lower(a.full_name)) > 0
      order by a.full_name, a.id limit 10;
  end if;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
