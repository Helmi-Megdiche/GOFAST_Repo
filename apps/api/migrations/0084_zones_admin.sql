-- ADM6 BO-13 R201 DR18: the delivery zones as staff draw and edit them (contract: GET /v1/zones, GET /v1/zones/map, POST and PATCH).
-- Numbered 0084: 0082 (confirmation e-mail) and 0083 (price grids) were merged first.
--
-- * The definers belong to `fastgo_order_writer`, as the dispatch ones (0081), and check the stored role of the caller (RV-19).
--   `fastgo_app` gets execute only: it still cannot write `core.zones`.
-- * A name another zone has in any of its three, accents and case aside, is refused by the API under an advisory lock (zones.repo.ts);
--   the unique index on lower(name) is the last line.
-- * Switching a zone off removes nothing: orders, quotes and `driver_zones` keep their rows.
-- * PROVISIONAL (ADM6, the cahier says nothing of overlaps): in two active zones a point belongs to the SMALLEST one, then by name.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create unique index zones_name_lower on core.zones (lower(name));
-- Partial on purpose: the owner listings (no status filter) keep their own indexes.
create index orders_created_at on core.orders (created_at) where status <> 'canceled';

grant select (governorate) on core.zones to fastgo_order_writer;
grant insert (name, name_ar, name_en, governorate, area, active), update (name, name_ar, name_en, governorate, area, active)
  on core.zones to fastgo_order_writer;

-- R201. ST_Area is computed for the zones that cover the point only; rounded to the m2, so equal shapes fall back to the name.
create or replace function core.zone_at(lon double precision, lat double precision) returns uuid
  language sql stable parallel safe set search_path = pg_catalog, core
  as $$
    select z.id from core.zones z
     where z.active and z.area is not null
       and public.ST_Covers(z.area, public.ST_SetSRID(public.ST_MakePoint(lon, lat), 4326)::public.geography)
     order by round(public.ST_Area(z.area)), z.name
     limit 1
  $$;

-- The corners of an outline that can be edited: one shape, no hole, at most 200 corners (the closing point left out). Else null.
create function core.zone_points(p_area public.geography) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select case when public.ST_NumGeometries(a.g) = 1 and public.ST_NumInteriorRings(public.ST_GeometryN(a.g, 1)) = 0
               and public.ST_NPoints(a.g) <= 201 then
           (select jsonb_agg(jsonb_build_object('lat', public.ST_Y(d.geom), 'lng', public.ST_X(d.geom)) order by d.path[1])
              from public.ST_DumpPoints(public.ST_ExteriorRing(public.ST_GeometryN(a.g, 1))) d
             where d.path[1] < public.ST_NPoints(a.g)) end
    from (select p_area::public.geometry as g) a
$$;

-- The shape of the corners sent: closed, valid, with a surface. 22023 `badOutline` else.
create function core.zone_outline(p_points jsonb) returns public.geography
  language plpgsql immutable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_points jsonb;
  v_line public.geometry[];
  v_shape public.geometry;
begin
  -- A corner sent twice in a row is kept once.
  select coalesce(jsonb_agg(t.e order by t.i), '[]'::jsonb) into v_points
    from (select e, i, lag(e) over (order by i) as prev from jsonb_array_elements(p_points) with ordinality as c(e, i)) t
   where t.e is distinct from t.prev;
  if jsonb_array_length(v_points) > 1 and v_points -> 0 = v_points -> -1 then
    v_points := v_points - (jsonb_array_length(v_points) - 1);
  end if;
  if (select count(distinct e) from jsonb_array_elements(v_points) e) >= 3 then
    select array_agg(public.ST_MakePoint((e ->> 'lng')::double precision, (e ->> 'lat')::double precision) order by i)
      into v_line from jsonb_array_elements(v_points) with ordinality as t(e, i);
    v_shape := public.ST_SetSRID(public.ST_MakePolygon(public.ST_MakeLine(v_line || v_line[1])), 4326);
  end if;
  -- PROVISIONAL (ADM6): at most 2 degrees wide and high (Grand Tunis is under 1). A geography edge between far corners is not the line that
  -- was drawn, and such a shape makes the area and intersection of every later save fail.
  if v_shape is null or not public.ST_IsValid(v_shape) or public.ST_Area(v_shape) <= 0
     or public.ST_XMax(v_shape::public.box3d) - public.ST_XMin(v_shape::public.box3d) > 2
     or public.ST_YMax(v_shape::public.box3d) - public.ST_YMin(v_shape::public.box3d) > 2 then
    raise exception 'bad outline' using errcode = 'invalid_parameter_value', hint = 'badOutline';
  end if;
  return public.ST_Multi(v_shape)::public.geography;
end $$;

-- GET /v1/zones/map, and one zone (`p_zone`) after a write. The outline is simplified as `core.dispatch_zones` does: a background only.
-- `orders_today`: created since midnight in Tunis of `p_at`, not canceled, by departure zone (else the pickup address's).
create function core.zones_map(p_at timestamptz, p_zone uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_day timestamp := date_trunc('day', p_at at time zone 'Africa/Tunis');
  v_from timestamptz := v_day at time zone 'Africa/Tunis';
  v_to timestamptz := (v_day + interval '1 day') at time zone 'Africa/Tunis';
  v_zones jsonb;
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics', 'management']);
  with drivers as (
    select d.zone_id, count(*) as n
      from core.driver_zones d
      join core.accounts a on a.id = d.driver_id and a.role = 'driver' and a.status = 'active'
     group by d.zone_id
  ), today as (
    select coalesce(o.departure_zone_id, pa.zone_id) as zone_id, count(*) as n
      from core.orders o left join core.addresses pa on pa.id = o.pickup_address_id
     where o.created_at >= v_from and o.created_at < v_to and o.status <> 'canceled'
     group by 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', z.id,
      'name', z.name,
      'name_ar', coalesce(z.name_ar, z.name),
      'name_en', coalesce(z.name_en, z.name),
      'governorate', coalesce(z.governorate, ''),
      'active', z.active,
      'center', case when c.point is null then null
                     else jsonb_build_object('lat', public.ST_Y(c.point), 'lng', public.ST_X(c.point)) end,
      'outline', public.ST_AsGeoJSON(public.ST_Multi(public.ST_SimplifyPreserveTopology(z.area::public.geometry, 0.0005)), 4)::jsonb
                   -> 'coordinates',
      'points', core.zone_points(z.area),
      'drivers', coalesce(d.n, 0),
      'orders_today', coalesce(t.n, 0)
    ) order by z.name, z.id), '[]'::jsonb) into v_zones
    from core.zones z
    left join drivers d on d.zone_id = z.id
    left join today t on t.zone_id = z.id
    cross join lateral (select public.ST_PointOnSurface(z.area::public.geometry) as point) c
   where p_zone is null or z.id = p_zone;
  return v_zones;
end $$;

-- A saved zone and the other active zones that share more than one hectare with it (none for a zone that is off).
create function core.zone_saved(p_zone uuid, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
    'zone', core.zones_map(p_at, p_zone) -> 0,
    'overlaps', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name,
                          'name_ar', coalesce(o.name_ar, o.name), 'name_en', coalesce(o.name_en, o.name)) order by o.name, o.id), '[]'::jsonb)
                   from core.zones z
                   join core.zones o on o.id <> z.id and o.active and public.ST_Intersects(o.area, z.area)
                  where z.id = p_zone and z.active and public.ST_Area(public.ST_Intersection(o.area, z.area)) > 10000))
$$;

create function core.create_zone(p_name text, p_name_ar text, p_name_en text, p_governorate text, p_points jsonb, p_active boolean,
                                 p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_area public.geography;
  v_id uuid;
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics']);
  v_area := core.zone_outline(p_points);
  begin
    insert into core.zones (name, name_ar, name_en, governorate, area, active)
      values (p_name, p_name_ar, p_name_en, p_governorate, v_area, p_active)
      returning id into v_id;
  exception when unique_violation then
    raise exception 'zone name taken' using errcode = 'object_not_in_prerequisite_state', hint = 'zoneNameTaken';
  end;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'zone.create', 'zone', v_id::text,
            jsonb_build_object('before', '{}'::jsonb, 'after', jsonb_build_object(
              'name', p_name, 'name_ar', p_name_ar, 'name_en', p_name_en,
              'governorate', p_governorate, 'active', p_active, 'points', core.zone_points(v_area))));
  return core.zone_saved(v_id, p_at);
end $$;

-- The names come trimmed and checked from the API (zones.service.ts, zones.repo.ts).
-- `p_changes`: the fields sent, and only them. Nothing different: no write, no audit entry.
create function core.update_zone(p_zone uuid, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_name text; v_name_ar text; v_name_en text; v_governorate text; v_active boolean; v_area public.geography;
  v_old jsonb;
  v_new jsonb := '{}';
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_shape public.geography;
  v_key text;
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics']);
  select z.name, z.name_ar, z.name_en, z.governorate, z.active, z.area
    into v_name, v_name_ar, v_name_en, v_governorate, v_active, v_area
    from core.zones z where z.id = p_zone for update;
  if not found then
    raise exception 'zone not found' using errcode = 'no_data_found';
  end if;
  v_old := jsonb_build_object('name', v_name, 'name_ar', v_name_ar, 'name_en', v_name_en, 'governorate', v_governorate,
    'active', v_active,
    'points', coalesce(core.zone_points(v_area),
      case when v_area is not null then jsonb_build_object('corners',
        public.ST_NPoints(v_area::public.geometry) - public.ST_NRings(v_area::public.geometry)) end));
  foreach v_key in array array['name', 'name_ar', 'name_en'] loop
    if p_changes ? v_key then v_new := v_new || jsonb_build_object(v_key, p_changes -> v_key); end if;
  end loop;
  if p_changes ? 'governorate' then v_new := v_new || jsonb_build_object('governorate', p_changes -> 'governorate'); end if;
  if p_changes ? 'active' then v_new := v_new || jsonb_build_object('active', p_changes -> 'active'); end if;
  if p_changes ? 'points' then
    v_shape := core.zone_outline(p_changes -> 'points');
    v_new := v_new || jsonb_build_object('points', core.zone_points(v_shape));
  end if;
  for v_key in select jsonb_object_keys(v_new) loop
    if v_new -> v_key is distinct from v_old -> v_key then
      v_before := v_before || jsonb_build_object(v_key, v_old -> v_key);
      v_after := v_after || jsonb_build_object(v_key, v_new -> v_key);
    end if;
  end loop;
  if v_after <> '{}'::jsonb then
    begin
      update core.zones set
          name = coalesce(v_after ->> 'name', v_name),
          name_ar = coalesce(v_after ->> 'name_ar', v_name_ar),
          name_en = coalesce(v_after ->> 'name_en', v_name_en),
          governorate = coalesce(v_after ->> 'governorate', v_governorate),
          active = coalesce((v_after ->> 'active')::boolean, v_active),
          area = case when v_after ? 'points' then v_shape else v_area end
        where id = p_zone;
    exception when unique_violation then
      raise exception 'zone name taken' using errcode = 'object_not_in_prerequisite_state', hint = 'zoneNameTaken';
    end;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'zone.update', 'zone', p_zone::text,
              jsonb_build_object('before', v_before, 'after', v_after));
  end if;
  return core.zone_saved(p_zone, p_at);
end $$;

revoke execute on function core.zone_points(public.geography), core.zone_outline(jsonb), core.zones_map(timestamptz, uuid),
  core.zone_saved(uuid, timestamptz), core.create_zone(text, text, text, text, jsonb, boolean, timestamptz),
  core.update_zone(uuid, jsonb, timestamptz) from public;
grant execute on function core.zones_map(timestamptz, uuid), core.create_zone(text, text, text, text, jsonb, boolean, timestamptz),
  core.update_zone(uuid, jsonb, timestamptz) to fastgo_app;

grant create on schema core to fastgo_order_writer;
alter function core.zone_points(public.geography) owner to fastgo_order_writer;
alter function core.zone_outline(jsonb) owner to fastgo_order_writer;
alter function core.zones_map(timestamptz, uuid) owner to fastgo_order_writer;
alter function core.zone_saved(uuid, timestamptz) owner to fastgo_order_writer;
alter function core.create_zone(text, text, text, text, jsonb, boolean, timestamptz) owner to fastgo_order_writer;
alter function core.update_zone(uuid, jsonb, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
