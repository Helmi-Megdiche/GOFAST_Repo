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
