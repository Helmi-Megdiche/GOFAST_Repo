-- BOR1 BO-02 DR07 R305 D9: the live map of the dispatch screen (contract: GET /v1/dispatch/map, GET /v1/dispatch/zones, `driver.position`).
-- Numbered 0081: 0080 is held by the audit log (ADM1).
--
-- * The definers belong to `fastgo_order_writer`, as the other dispatch reads (0046), and check the stored role of the caller (RV-19).
-- * Positions are personal data (D9). 0046 let nobody read them back. This migration opens one window, enforced by the POLICY and not only
--   by the query: the points of a driver who is on duty now, taken since that duty began. Off duty, nothing is visible.
-- * `core.driver_last_position` is the ONLY place that says where a position comes from. GOFAST will later put a GPS in each car: that source is
--   added there (and in the contract's `MapPositionSource`), and nothing else changes.
-- * The trigger on `core.driver_duty` writes `driver.position` into the outbox with the driver's id and his duty only, never the point.
--   The app sends one batch a minute, so this is about one event per driver and minute.
-- * PROVISIONAL: a point older than `driver_presence_seconds` (G-40, 300 s) is `lost`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (since) on core.driver_duty to fastgo_order_writer;
grant select (name_ar, name_en, area, active) on core.zones to fastgo_order_writer;
grant select (driver_id, occurred_at, received_at, location, accuracy_m) on core.driver_positions to fastgo_order_writer;
create policy order_writer_select_on_duty on core.driver_positions for select to fastgo_order_writer
  using (exists (select 1 from core.driver_duty d
                  where d.driver_id = driver_positions.driver_id and d.on_duty and driver_positions.occurred_at >= d.since));
create index driver_positions_latest on core.driver_positions (driver_id, occurred_at desc);

-- The latest known position of a driver, whatever the source. No row: none since he went on duty. The start of the duty is in the query as
-- well as in the policy: it bounds the read of the index, (a value known before the scan) which would else walk the 90 days of a driver who has not sent a point yet.
create function core.driver_last_position(p_driver uuid)
  returns table (lat double precision, lng double precision, accuracy_m double precision, taken_at timestamptz, source text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select public.ST_Y(p.location), public.ST_X(p.location), p.accuracy_m, least(p.occurred_at, p.received_at), 'phone'
    from core.driver_positions p
   where p.driver_id = p_driver
     and p.occurred_at >= (select d.since from core.driver_duty d where d.driver_id = p_driver and d.on_duty)
   order by p.occurred_at desc
   limit 1
$$;

-- One end of a ride: the pin of the address, else a point inside its délégation, else no point.
create function core.map_stop(p_zone uuid, p_pin public.geography) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
      'zone_id', z.id,
      'zone_name', z.name,
      'point', case when g.point is null then null
                    else jsonb_build_object('lat', public.ST_Y(g.point), 'lng', public.ST_X(g.point)) end,
      'precision', case when p_pin is not null then 'pin' when g.point is not null then 'zone' end)
    from (select 1) one
    left join core.zones z on z.id = p_zone
    cross join lateral (select coalesce(p_pin::public.geometry, public.ST_PointOnSurface(z.area::public.geometry)) as point) g
$$;

-- GET /v1/dispatch/map: the drivers on duty and the rides in progress, in one snapshot. The counts of the header (`dispatch_counts`) use the
-- same reading of a run: `accepted` or `arrived`, not ended.
create function core.dispatch_map(p_at timestamptz) returns jsonb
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
      'vehicle_kind', dp.vehicle_kind,
      'state', case when m.on_run then 'onRun' when m.offered then 'offered' else 'free' end,
      'position', case when pos.taken_at is null then null else jsonb_build_object(
        'lat', pos.lat, 'lng', pos.lng, 'accuracy_m', pos.accuracy_m,
        'at', to_char(pos.taken_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'source', pos.source,
        'lost', pos.taken_at < p_at - make_interval(secs => v_window)) end
    ) order by coalesce(a.full_name, ''), a.id), '[]'::jsonb) into v_drivers
    from core.accounts a
    join core.driver_duty d on d.driver_id = a.id and d.on_duty
    left join core.driver_profiles dp on dp.driver_id = a.id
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

-- GET /v1/dispatch/zones: the active délégations that have an outline, simplified by about 50 m and rounded to 4 decimals (about 10 m): it is a
-- background, never a test of where a point is (`core.zone_at` does that on the full outline).
create function core.dispatch_zones() returns table (zone_id uuid, name text, name_ar text, name_en text, lat double precision, lng double precision, outline jsonb)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select z.id, z.name, z.name_ar, z.name_en, public.ST_Y(c.point), public.ST_X(c.point),
         public.ST_AsGeoJSON(public.ST_Multi(public.ST_SimplifyPreserveTopology(z.area::public.geometry, 0.0005)), 4)::jsonb -> 'coordinates'
    from core.zones z
    cross join lateral (select public.ST_PointOnSurface(z.area::public.geometry) as point) c
   where z.active and z.area is not null
   order by z.name;
end $$;

-- `driver.position`: a newer point, or a driver going on or off duty. The other writes of the row (a lock, the same values again) say nothing.
create function core.driver_position_live() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.on_duty is not distinct from old.on_duty and new.position_at is not distinct from old.position_at then
    return null;
  end if;
  insert into core.outbox (topic, payload) values ('live', jsonb_build_object(
    'name', 'driver.position',
    'data', jsonb_build_object('driver_id', new.driver_id, 'on_duty', new.on_duty),
    'audience', jsonb_build_object('roles', '["agent", "operations", "logistics", "admin"]'::jsonb)));
  return null;
end $$;
create trigger driver_duty_live after insert or update on core.driver_duty
  for each row execute function core.driver_position_live();

revoke execute on function core.driver_last_position(uuid), core.map_stop(uuid, public.geography), core.dispatch_map(timestamptz),
  core.dispatch_zones(), core.driver_position_live() from public;
grant execute on function core.dispatch_map(timestamptz), core.dispatch_zones() to fastgo_app;

grant create on schema core to fastgo_order_writer;
alter function core.driver_last_position(uuid) owner to fastgo_order_writer;
alter function core.map_stop(uuid, public.geography) owner to fastgo_order_writer;
alter function core.dispatch_map(timestamptz) owner to fastgo_order_writer;
alter function core.dispatch_zones() owner to fastgo_order_writer;
alter function core.driver_position_live() owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
