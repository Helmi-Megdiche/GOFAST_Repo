-- GES-06: a driver on leave is said on the dispatch lists (refuses nothing). GH-537: a stop taken from a round bumps its revision. The name
-- search of the HR files reads neither accents nor Arabic vowel marks.

-- ---- dispatch and rounds --------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The body of 0142, with `onLeave`. The day of the mission (Africa/Tunis): of the pickup slot for a pickup, of the delivery slot otherwise,
-- today without one or once past. Never in `blocking`: `eligible` and the order of the drivers do not move.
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
  v_day date;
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
  -- greatest skips a null: no slot is today
  select greatest((case when o.status = 'confirmed' then o.pickup_slot_start else o.delivery_slot_start end at time zone 'Africa/Tunis')::date,
                  (p_at at time zone 'Africa/Tunis')::date)
    into v_day from core.orders o where o.id = p_order;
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
         case when d.on_duty then array['onDuty', case when d.active_missions > 0 then 'busy' else 'free' end] else '{}'::text[] end
         || case when exists (select 1 from gestion.driver_leave_days(d.driver_id, v_day, v_day)) then array['onLeave'] else '{}'::text[] end
         || d.blocking,
         cardinality(d.blocking) = 0,
         d.distance, case when d.distance is not null then v_precision end
    from d
   order by (cardinality(d.blocking) = 0) desc, (d.active_missions > 0), d.active_missions, d.distance nulls last, d.name, d.driver_id;
end $$;

-- The body of 0142, with `on_leave`: an approved leave, told apart from the refusals.
create or replace function core.round_drivers(p_round uuid, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set jit = off as $$
declare
  v_day date;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  -- the Tunis day of the round, today if later
  select greatest((r.start_at at time zone 'Africa/Tunis')::date, (p_at at time zone 'Africa/Tunis')::date)
    into v_day from core.rounds r where r.id = p_round and r.canceled_at is null;
  if not found then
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
             exists (select 1 from gestion.driver_leave_days(a.id, v_day, v_day)) as on_leave,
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
             'active_missions', d.active_missions, 'eligible', d.refusals = '[]'::jsonb, 'refusals', d.refusals,
             'on_leave', d.on_leave)
           order by (d.refusals = '[]'::jsonb) desc, d.on_duty desc, d.active_missions, d.name, d.id), '[]'::jsonb)
      from drivers d);
end $$;

-- The body of 0138, with the revision. A stop that joins a round leaves the other open rounds where it is `gone`: it would wait there again if
-- staff took it back. The caller holds the order, which every write of its stops locks first. Each round that lost a stop takes a new revision,
-- so that a dialog opened before cannot name its stops by their place. That locks the other round after the order, the reverse of its own
-- writes: a deadlock is possible, and the API retries the round calls once (DEADLOCK_RETRY). Positions keep a gap; a round can be left empty.
create or replace function core.round_take_over(p_order uuid, p_leg text, p_round uuid, p_at timestamptz) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  with taken as (
    delete from core.round_stops s using core.rounds r
     where r.id = s.round_id and s.order_id = p_order and s.leg = p_leg and s.round_id <> p_round
       and core.round_open(r.start_at, r.canceled_at, p_at) and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'gone'
    returning s.round_id
  )
  update core.rounds set revision = revision + 1 where id in (select round_id from taken)
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the name search of the HR files (GES-06) -----------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- A name as it is searched: decomposed (NFD splits é, and أ into alef and a mark), lower case, without the combining marks of Latin and Arabic.
-- No extension: the migrator cannot create one.
create function gestion.search_key(p_text text) returns text
  language sql immutable set search_path = pg_catalog as $$
  select regexp_replace(lower(normalize(p_text, NFD)), '[\u0300-\u036F\u064B-\u065F\u0670]', '', 'g')
$$;
revoke execute on function gestion.search_key(text) from public;

-- The bodies of 0153, on the search keys. The order and the cursor stay on the name as written.
create or replace function gestion.staff_file_rows(p_id uuid, p_q text, p_present boolean, p_after_name text, p_after_id uuid, p_limit integer,
  p_at timestamptz)
  returns table (id uuid, full_name text, account jsonb, job text, status text, hired_on text, left_on text, present boolean)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_role text := gestion.staff_file_actor(false);
begin
  if p_at is null or p_limit is null then
    raise exception 'p_limit and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is null and p_after_id is null then
    perform gestion.staff_audit(v_role, 'staffFiles.read', 'all', '{}'::jsonb);
  end if;
  return query
    select f.id, f.full_name,
           case when a.id is not null then jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, ''), 'role', a.role) end,
           f.job, f.status, to_char(f.hired_on, 'YYYY-MM-DD'), to_char(f.left_on, 'YYYY-MM-DD'), k.present
      from gestion.staff_files f
      left join core.accounts a on a.id = f.account_id
     cross join lateral (select coalesce(f.left_on >= v_today, true)) k(present)
     where (p_id is null or f.id = p_id)
       -- a search of marks only has an empty key: it finds nobody, not everybody
       and (p_q is null or (gestion.search_key(p_q) <> '' and position(gestion.search_key(p_q) in gestion.search_key(f.full_name)) > 0))
       and (p_present is null or k.present = p_present)
       and (p_after_id is null or (f.full_name, f.id) > (p_after_name, p_after_id))
     order by f.full_name, f.id
     limit p_limit;
end $$;

create or replace function gestion.staff_file_accounts(p_q text) returns table (id uuid, name text, role text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform gestion.staff_file_actor(true);
  if p_q is null or char_length(gestion.search_key(p_q)) < 2 then return; end if;
  return query
    select a.id, a.full_name, a.role from core.accounts a
     where a.status = 'active'
       and a.role in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr', 'driver')
       and position(gestion.search_key(p_q) in gestion.search_key(a.full_name)) > 0
       and not exists (select 1 from gestion.staff_files f where f.account_id = a.id)
     order by a.full_name, a.id
     limit 10;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_account_writer;
