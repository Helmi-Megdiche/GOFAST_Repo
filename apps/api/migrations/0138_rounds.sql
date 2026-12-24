-- BO-15 (XA7, A07, DR07, DR08): ordered rounds.
--
-- What: `core.rounds` (a name, a planned start, the driver once given) and `core.round_stops` (an order and a leg, in order). The dispatcher
-- writes a round with no driver; once the driver agreed on the phone, every waiting stop becomes an accepted mission in one transaction, each
-- through `core.assign_mission` (via `phone`). Where a stop stands is computed, never stored (`core.round_stop_state`). While the Tunis day of a
-- round lasts, automatic dispatch leaves the orders it waits for (`core.round_holds`).
-- Why: the dispatcher had to give the orders of a tour one by one and the driver had no order to follow.
--
-- Locks: the round row first, then ALL its orders in id order, before any mission, parcel or cash lock: a round and a single assignment then
-- cannot wait for each other.
-- Refusals are raised with errcode DR409 (state conflict) or DR422 (rule) and the hint `field:reason`.
-- Replaced functions, each from its latest body in 0132, changed only for this: `core.auto_dispatch_state`, `core.offer_due`.
-- Time is `p_at` (RV-08). Recurring rounds and zone capacity are not here.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer and fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.rounds (
  id uuid primary key default gen_random_uuid(),
  name text not null constraint rounds_name check (char_length(name) between 1 and 60),
  start_at timestamptz not null,
  driver_id uuid references core.accounts (id),
  revision integer not null default 1,
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  canceled_at timestamptz
);
create index rounds_start on core.rounds (start_at) where canceled_at is null;

create table core.round_stops (
  id uuid primary key default gen_random_uuid(),
  round_id uuid not null references core.rounds (id),
  order_id uuid not null references core.orders (id),
  leg text not null check (leg in ('pickup', 'delivery')),
  position integer not null,
  mission_id uuid references core.missions (id),
  constraint round_stops_once unique (round_id, order_id, leg),
  constraint round_stops_position unique (round_id, position) deferrable initially deferred
);
create index round_stops_order on core.round_stops (order_id, leg);
create index round_stops_mission on core.round_stops (mission_id) where mission_id is not null;

alter table core.rounds enable row level security;
alter table core.rounds force row level security;
alter table core.round_stops enable row level security;
alter table core.round_stops force row level security;
revoke all on core.rounds, core.round_stops from public;
-- the definers of fastgo_order_writer only (RV-21): no app login reads or writes them
grant select, insert, update on core.rounds to fastgo_order_writer;
grant select, insert, update, delete on core.round_stops to fastgo_order_writer;
create policy order_writer_select on core.rounds for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.rounds for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.rounds for update to fastgo_order_writer using (true) with check (true);
create policy order_writer_select on core.round_stops for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.round_stops for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.round_stops for update to fastgo_order_writer using (true) with check (true);
create policy order_writer_delete on core.round_stops for delete to fastgo_order_writer using (true);

-- which parcels a delivery mission carries (0097), for the reads of a round
select set_config('role', 'fastgo_driver_writer', true);
grant execute on function core.delivery_leg_parcel(uuid, uuid, uuid, text, timestamptz) to fastgo_order_writer;
select set_config('role', 'none', true);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- where a stop stands ------------------------------------------------------------------------------------------------------------------
-- The one rule, read by every read and write. A mission live `accepted`/`arrived`: that. Finished with its result: `done` or `failed`, judged as
-- `core.driver_performance` does (0119). Else `waiting` when the order waits for this leg (the test of `core.assign_mission`), else `gone`.
create function core.round_stop_state(p_mission uuid, p_order uuid, p_leg text) returns text
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  m record;
  v_status text;
  v_handed bigint;
  v_failed bigint;
  v_lost bigint;
begin
  if p_mission is not null then
    select x.status, x.end_reason, x.driver_id, x.order_id, x.accepted_at, x.finished_at into m from core.missions x where x.id = p_mission;
    if m.status in ('accepted', 'arrived') and m.end_reason is null then return m.status; end if;
    if m.status = 'finished' and p_leg = 'pickup' then
      if m.end_reason is null then return 'done'; end if;
      if m.end_reason = 'pickupFailed' then return 'failed'; end if;
    elsif m.status = 'finished' and m.end_reason is null then
      select count(*) into v_handed from core.status_events e
       where e.order_id = m.order_id and e.subject_type = 'parcel' and e.to_status = 'handed_over' and e.actor_id = m.driver_id
         and e.occurred_at >= m.accepted_at and e.occurred_at <= m.finished_at;
      select count(*) into v_failed from core.mission_failures f where f.mission_id = p_mission;
      select count(*) into v_lost from core.status_events e
       where e.order_id = m.order_id and e.subject_type = 'parcel' and e.from_status = 'in_transit' and e.to_status = 'lost'
         and e.occurred_at >= m.accepted_at and e.occurred_at <= m.finished_at;
      -- a staff close before any of these has no result
      if v_handed + v_failed + v_lost > 0 then
        return case when v_handed > 0 and v_failed = 0 and v_lost = 0 then 'done' else 'failed' end;
      end if;
    end if;
  end if;
  select o.status into v_status from core.orders o where o.id = p_order;
  if not exists (select 1 from core.missions x
                  where x.order_id = p_order and x.status in ('proposed', 'accepted', 'arrived') and x.end_reason is null)
     -- assign_mission takes the pickup when the order is `confirmed`, else the delivery
     and (case p_leg when 'pickup' then v_status = 'confirmed'
                    else v_status is distinct from 'confirmed' and core.delivery_waiting(p_order) end) then
    return 'waiting';
  end if;
  return 'gone';
end $$;
revoke execute on function core.round_stop_state(uuid, uuid, text) from public;

-- A round not canceled whose Tunis day is today or later (R406).
create function core.round_open(p_start timestamptz, p_canceled timestamptz, p_at timestamptz) returns boolean
  language sql immutable set search_path = pg_catalog as $$
  select p_canceled is null and (p_start at time zone 'Africa/Tunis')::date >= (p_at at time zone 'Africa/Tunis')::date
$$;
revoke execute on function core.round_open(timestamptz, timestamptz, timestamptz) from public;

create function core.round_holds(p_order uuid, p_leg text, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.round_stops s join core.rounds r on r.id = s.round_id
                  where s.order_id = p_order and s.leg = p_leg and core.round_open(r.start_at, r.canceled_at, p_at)
                    and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting')
$$;
revoke execute on function core.round_holds(uuid, text, timestamptz) from public;

-- Still to do in another open round. The caller holds the order.
create function core.round_busy(p_order uuid, p_leg text, p_round uuid, p_at timestamptz) returns boolean
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.round_stops s join core.rounds r on r.id = s.round_id
                  where s.order_id = p_order and s.leg = p_leg and s.round_id is distinct from p_round
                    and core.round_open(r.start_at, r.canceled_at, p_at)
                    and core.round_stop_state(s.mission_id, s.order_id, s.leg) in ('waiting', 'accepted', 'arrived'))
$$;
revoke execute on function core.round_busy(uuid, text, uuid, timestamptz) from public;

-- The accepted or arrived mission of this driver on this leg, if any.
create function core.round_leg_mission(p_order uuid, p_leg text, p_driver uuid) returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id from core.missions m
   where m.order_id = p_order and m.kind = p_leg and m.driver_id = p_driver and m.status in ('accepted', 'arrived') and m.end_reason is null
$$;
revoke execute on function core.round_leg_mission(uuid, text, uuid) from public;

-- ---- writes -------------------------------------------------------------------------------------------------------------------------------
create function core.round_check_day(p_start timestamptz, p_at timestamptz, p_max_days integer) returns void
  language plpgsql immutable set search_path = pg_catalog as $$
declare
  v_day date := (p_start at time zone 'Africa/Tunis')::date;
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  if v_day < v_today then raise exception 'round day over' using errcode = 'DR422', hint = 'start_at:dayOver'; end if;
  if v_day > v_today + p_max_days then raise exception 'round too far' using errcode = 'DR422', hint = 'start_at:tooFar'; end if;
end $$;
revoke execute on function core.round_check_day(timestamptz, timestamptz, integer) from public;

-- Locks ALL the orders of a round (and those about to join it) in id order. An unknown order: not found.
create function core.round_lock_orders(p_round uuid, p_more uuid[]) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ids uuid[] := array(select s.order_id from core.round_stops s where s.round_id = p_round union select unnest(p_more));
  v_found integer;
begin
  select count(*) into v_found from (select 1 from core.orders o where o.id = any (v_ids) order by o.id for no key update) x;
  if v_found <> cardinality(v_ids) then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;
revoke execute on function core.round_lock_orders(uuid, uuid[]) from public;

create function core.round_audit(p_action text, p_round uuid, p_details jsonb) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (core.app_user_id(), (select a.role from core.accounts a where a.id = core.app_user_id()), p_action, 'round', p_round::text, p_details)
$$;
revoke execute on function core.round_audit(text, uuid, jsonb) from public;

-- A stop that joins a round leaves the other open rounds where it is `gone`: it would wait there again if staff took it back. The caller holds
-- the order, which every write of its stops locks first, so the other rounds are not locked; their revision stays. Their positions keep a gap,
-- and a round can be left with no stop.
create function core.round_take_over(p_order uuid, p_leg text, p_round uuid, p_at timestamptz) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  delete from core.round_stops s using core.rounds r
   where r.id = s.round_id and s.order_id = p_order and s.leg = p_leg and s.round_id <> p_round
     and core.round_open(r.start_at, r.canceled_at, p_at) and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'gone'
$$;
revoke execute on function core.round_take_over(uuid, text, uuid, timestamptz) from public;

-- `p_stops`: [{order_id, leg}] in the order of the round, no pair twice (the API checks).
create function core.round_create(p_name text, p_start timestamptz, p_stops jsonb, p_at timestamptz, p_max_days integer) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_round uuid;
  s record;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform core.round_check_day(p_start, p_at, p_max_days);
  insert into core.rounds (name, start_at, created_by, created_at) values (p_name, p_start, core.app_user_id(), p_at) returning id into v_round;
  perform core.round_lock_orders(v_round, array(select (e ->> 'order_id')::uuid from jsonb_array_elements(p_stops) e));
  for s in select (t.e ->> 'order_id')::uuid as order_id, t.e ->> 'leg' as leg, (t.i - 1)::integer as n
             from jsonb_array_elements(p_stops) with ordinality as t (e, i) order by t.i loop
    if core.round_busy(s.order_id, s.leg, v_round, p_at) then
      raise exception 'stop in another round' using errcode = 'DR409', hint = 'stops.' || s.n || ':inAnotherRound';
    end if;
    if core.round_stop_state(null, s.order_id, s.leg) <> 'waiting' then
      raise exception 'stop not assignable' using errcode = 'DR409', hint = 'stops.' || s.n || ':notAssignable';
    end if;
    insert into core.round_stops (round_id, order_id, leg, position) values (v_round, s.order_id, s.leg, s.n);
    perform core.round_take_over(s.order_id, s.leg, v_round, p_at);
  end loop;
  perform core.round_audit('roundCreated', v_round, jsonb_build_object('stops', jsonb_array_length(p_stops)));
  return v_round;
end $$;

-- Full replacement. A canceled or unknown round: not found. The same content as stored changes nothing, whatever the revision.
create function core.round_update(p_round uuid, p_name text, p_start timestamptz, p_stops jsonb, p_revision bigint, p_at timestamptz,
                                  p_max_days integer) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
  s record;
  x record;
  v_mission uuid;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select * into r from core.rounds where id = p_round for no key update;
  if not found or r.canceled_at is not null then raise exception 'round not found' using errcode = 'no_data_found'; end if;
  perform core.round_lock_orders(p_round, array(select (e ->> 'order_id')::uuid from jsonb_array_elements(p_stops) e));
  if r.name = p_name and r.start_at = p_start
     and (select jsonb_agg(jsonb_build_object('order_id', t.order_id, 'leg', t.leg) order by t.position)
            from core.round_stops t where t.round_id = p_round)
         is not distinct from
         (select jsonb_agg(jsonb_build_object('order_id', (t.e ->> 'order_id')::uuid, 'leg', t.e ->> 'leg') order by t.i)
            from jsonb_array_elements(p_stops) with ordinality as t (e, i)) then
    return;
  end if;
  if not core.round_open(r.start_at, r.canceled_at, p_at) then
    raise exception 'round over' using errcode = 'DR409', hint = 'round:roundOver';
  end if;
  if r.revision <> p_revision then raise exception 'round changed' using errcode = 'DR409', hint = 'round:roundChanged'; end if;
  perform core.round_check_day(p_start, p_at, p_max_days);
  -- a started stop stays
  if exists (select 1 from core.round_stops t where t.round_id = p_round
                and core.round_stop_state(t.mission_id, t.order_id, t.leg) in ('arrived', 'done', 'failed')
                and not exists (select 1 from jsonb_array_elements(p_stops) e
                                 where (e ->> 'order_id')::uuid = t.order_id and e ->> 'leg' = t.leg)) then
    raise exception 'stop started' using errcode = 'DR409', hint = 'stops:stopStarted';
  end if;
  delete from core.round_stops t where t.round_id = p_round
     and not exists (select 1 from jsonb_array_elements(p_stops) e where (e ->> 'order_id')::uuid = t.order_id and e ->> 'leg' = t.leg);
  for s in select (t.e ->> 'order_id')::uuid as order_id, t.e ->> 'leg' as leg, (t.i - 1)::integer as n
             from jsonb_array_elements(p_stops) with ordinality as t (e, i) order by t.i loop
    v_mission := case when r.driver_id is not null then core.round_leg_mission(s.order_id, s.leg, r.driver_id) end;
    select t.id, t.mission_id into x from core.round_stops t where t.round_id = p_round and t.order_id = s.order_id and t.leg = s.leg;
    if not found then
      if core.round_busy(s.order_id, s.leg, p_round, p_at) then
        raise exception 'stop in another round' using errcode = 'DR409', hint = 'stops.' || s.n || ':inAnotherRound';
      end if;
      if core.round_stop_state(null, s.order_id, s.leg) = 'waiting' then
        v_mission := null;
      elsif v_mission is null then
        raise exception 'stop not assignable' using errcode = 'DR409', hint = 'stops.' || s.n || ':notAssignable';
      end if;
      insert into core.round_stops (round_id, order_id, leg, position, mission_id) values (p_round, s.order_id, s.leg, s.n, v_mission);
      perform core.round_take_over(s.order_id, s.leg, p_round, p_at);
    else
      -- the row stays; a stop with no live mission takes the one the round's driver has meanwhile
      if v_mission is not null and core.round_stop_state(x.mission_id, s.order_id, s.leg) in ('waiting', 'gone')
         and not core.round_busy(s.order_id, s.leg, p_round, p_at) then
        update core.round_stops set mission_id = v_mission where id = x.id;
        perform core.round_take_over(s.order_id, s.leg, p_round, p_at);
      end if;
      update core.round_stops set position = s.n where id = x.id;
    end if;
  end loop;
  update core.rounds set name = p_name, start_at = p_start, revision = revision + 1 where id = p_round;
  perform core.round_audit('roundUpdated', p_round, jsonb_build_object('stops', jsonb_array_length(p_stops)));
end $$;

create function core.round_cancel(p_round uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select * into r from core.rounds where id = p_round for no key update;
  if not found then raise exception 'round not found' using errcode = 'no_data_found'; end if;
  if r.canceled_at is not null then return; end if;
  perform core.round_lock_orders(p_round, '{}');
  if not core.round_open(r.start_at, r.canceled_at, p_at) then
    raise exception 'round over' using errcode = 'DR409', hint = 'round:roundOver';
  end if;
  if exists (select 1 from core.round_stops t where t.round_id = p_round
                and core.round_stop_state(t.mission_id, t.order_id, t.leg) in ('accepted', 'arrived', 'done', 'failed')) then
    raise exception 'round given' using errcode = 'DR409', hint = 'round:roundGiven';
  end if;
  update core.rounds set canceled_at = p_at, revision = revision + 1 where id = p_round;
  perform core.round_audit('roundCanceled', p_round, '{}'::jsonb);
end $$;

-- Locks the round, then its orders, and says what giving it needs. The API decides; `n` is the place of the stop in the whole round.
create function core.round_assign_lock(p_round uuid, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select * into r from core.rounds where id = p_round for no key update;
  if not found or r.canceled_at is not null then raise exception 'round not found' using errcode = 'no_data_found'; end if;
  perform core.round_lock_orders(p_round, '{}');
  return jsonb_build_object('revision', r.revision, 'over', not core.round_open(r.start_at, r.canceled_at, p_at),
    'early', (r.start_at at time zone 'Africa/Tunis')::date > (p_at at time zone 'Africa/Tunis')::date,
    'stops', (select coalesce(jsonb_agg(jsonb_build_object('n', t.n, 'stop_id', t.id, 'order_id', t.order_id, 'leg', t.leg,
                                        'state', core.round_stop_state(t.mission_id, t.order_id, t.leg),
                                        'driver_id', (select m.driver_id from core.missions m where m.id = t.mission_id)) order by t.n), '[]'::jsonb)
                from (select s.*, (row_number() over (order by s.position) - 1)::integer as n
                        from core.round_stops s where s.round_id = p_round) t));
end $$;

-- After the missions were made: `p_links` [{stop_id, mission_id}], each checked to be this driver's accepted mission of the stop.
create function core.round_given(p_round uuid, p_driver uuid, p_links jsonb) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_rows integer;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform 1 from core.rounds where id = p_round and canceled_at is null for no key update;
  if not found then raise exception 'round not found' using errcode = 'no_data_found'; end if;
  update core.round_stops s set mission_id = m.id
    from jsonb_array_elements(p_links) e join core.missions m on m.id = (e ->> 'mission_id')::uuid
   where s.id = (e ->> 'stop_id')::uuid and s.round_id = p_round and m.order_id = s.order_id and m.kind = s.leg
     and m.driver_id = p_driver and m.status in ('accepted', 'arrived') and m.end_reason is null;
  get diagnostics v_rows = row_count;
  if v_rows <> jsonb_array_length(p_links) then raise exception 'mission does not fit its stop' using errcode = 'invalid_parameter_value'; end if;
  update core.rounds set driver_id = p_driver, revision = revision + 1 where id = p_round;
  perform core.round_audit('roundAssigned', p_round, jsonb_build_object('driver_id', p_driver, 'stops', v_rows));
end $$;

-- ---- reads --------------------------------------------------------------------------------------------------------------------------------
-- One round (`p_round`), or those of a day (Africa/Tunis; today without `p_day`), with their stops. Canceled ones are left out.
create function core.round_read(p_round uuid, p_day date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_day date := coalesce(p_day, (p_at at time zone 'Africa/Tunis')::date);
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return jsonb_build_object('day', v_day, 'items', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', r.id, 'name', r.name, 'start_at', r.start_at, 'revision', r.revision,
             'editable', core.round_open(r.start_at, r.canceled_at, p_at),
             'driver', (select jsonb_build_object('driver_id', a.id, 'name', coalesce(a.full_name, ''), 'vehicle_kind', p.vehicle_kind)
                          from core.accounts a left join core.driver_profiles p on p.driver_id = a.id where a.id = r.driver_id),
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

-- Every active driver judged for the waiting stops of a round (R302, R304): the reasons and how many stops each blocks. No cash figure, no lock.
-- `positionLost` and `callOnly` are left out: the dispatcher calls the driver.
create function core.round_drivers(p_round uuid, p_at timestamptz) returns jsonb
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
      select a.id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone, coalesce(u.on_duty, false) as on_duty, p.vehicle_kind,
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
        left join core.driver_profiles p on p.driver_id = a.id
       where a.role = 'driver' and a.status = 'active')
    select coalesce(jsonb_agg(jsonb_build_object(
             'driver_id', d.id, 'name', d.name, 'phone', d.phone, 'on_duty', d.on_duty, 'vehicle_kind', d.vehicle_kind,
             'active_missions', d.active_missions, 'eligible', d.refusals = '[]'::jsonb, 'refusals', d.refusals)
           order by (d.refusals = '[]'::jsonb) desc, d.on_duty desc, d.active_missions, d.name, d.id), '[]'::jsonb)
      from drivers d);
end $$;

-- The open round where each order of the queue is still `waiting`.
create function core.round_labels(p_orders uuid[], p_at timestamptz)
  returns table (order_id uuid, leg text, id uuid, name text, start_at timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select distinct on (s.order_id, s.leg) s.order_id, s.leg, r.id, r.name, r.start_at
    from core.round_stops s join core.rounds r on r.id = s.round_id
   where s.order_id = any (p_orders) and core.round_open(r.start_at, r.canceled_at, p_at)
     and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting'
   order by s.order_id, s.leg, r.start_at, r.id;
end $$;

-- The place of the caller's OWN missions in their round (an open one first, else the latest). The stops `gone` are not counted.
create function core.mission_rounds(p_missions uuid[], p_at timestamptz)
  returns table (mission_id uuid, round_id uuid, name text, start_at timestamptz, "position" integer, stop_count integer)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  with mine as (
    select distinct on (m.id) m.id as mission_id, s.round_id, s.position as at_position, r.name, r.start_at
      from core.missions m
      join core.round_stops s on s.mission_id = m.id
      join core.rounds r on r.id = s.round_id and r.canceled_at is null
     where m.id = any (p_missions) and m.driver_id = core.app_user_id()
       and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
     order by m.id, core.round_open(r.start_at, r.canceled_at, p_at) desc, r.start_at desc, r.id),
  stops as materialized (
    select s.round_id, s.position, s.mission_id, core.round_stop_state(s.mission_id, s.order_id, s.leg) as state
      from core.round_stops s where s.round_id in (select x.round_id from mine x))
  select x.mission_id, x.round_id, x.name, x.start_at,
         (count(*) filter (where s.position <= x.at_position))::integer, count(*)::integer
    from mine x join stops s on s.round_id = x.round_id and s.state <> 'gone'
   where exists (select 1 from stops own where own.mission_id = x.mission_id and own.round_id = x.round_id and own.state <> 'gone')
   group by x.mission_id, x.round_id, x.name, x.start_at, x.at_position
$$;

-- ---- automatic dispatch leaves a held order alone (bodies of 0132, one line each) --------------------------------------------------------
create or replace function core.auto_dispatch_state(p_order uuid, p_leg text, p_at timestamptz) returns text
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_lead integer;
  v_start timestamptz;
  v_end timestamptz;
  m record;
  v_again boolean;
  v_since timestamptz;
begin
  select s.auto_dispatch_lead_minutes into v_lead from core.pricing_settings s;
  if v_lead is null then return null; end if;
  -- A07: a stop of an open round waits for this leg: the dispatcher gives the round
  if core.round_holds(p_order, p_leg, p_at) then return 'manual'; end if;
  select x.id, x.status, x.taken_back, x.expires_at, x.offered_at, x.finished_at into m from core.missions x
   where x.order_id = p_order and x.kind = p_leg order by x.offered_at desc, x.created_at desc, x.id desc limit 1;
  -- staff took it back: theirs until they offer it
  if m.taken_back then return 'manual'; end if;
  -- an offer with no end was never offered again by the server
  if m.status in ('refused', 'expired') and m.expires_at is null then return 'manual'; end if;
  -- the pickup driver still has parcels: people arrange the hand-over
  if p_leg = 'delivery' and exists (select 1 from core.parcels p
                                     where p.order_id = p_order and p.status = 'taken' and p.id in (select core.delivery_ready_parcels(p_order))) then
    return 'manual';
  end if;
  v_again := coalesce(m.status in ('refused', 'expired'), false);
  if p_leg = 'pickup' then
    select o.pickup_slot_start, o.pickup_slot_end into v_start, v_end from core.orders o where o.id = p_order;
  else
    select c.start_at, c.end_at into v_start, v_end
      from core.delivery_ready_parcels(p_order) as ready (id) cross join lateral core.recipient_window(ready.id) c
     order by c.start_at, ready.id limit 1;
  end if;
  -- R302 "suitable vehicle": GOFAST has not given the rule (G-41), so the server makes no FIRST offer with a large parcel that leaves
  if not v_again and exists (select 1 from core.parcels p where p.order_id = p_order and p.size = 'large'
                               and (p_leg = 'pickup' or p.id in (select core.delivery_ready_parcels(p_order)))) then
    return 'manual';
  end if;
  if v_end < p_at and not v_again then return 'slotOver'; end if;
  if v_start - make_interval(mins => v_lead) > p_at and not v_again then return 'later'; end if;
  -- `nobody`: the latest choice of the leg, made after the latest mission ended
  v_since := core.search_since(p_order, p_leg);
  if (select c.outcome = 'nobody' and (v_since is null or c.decided_at >= v_since) from core.auto_dispatch_choices c
       where c.order_id = p_order and c.leg = p_leg order by c.seq desc limit 1) then
    return 'nobody';
  end if;
  return 'searching';
end $$;

create or replace function core.offer_due(p_order uuid, p_leg text, p_again boolean, p_at timestamptz) returns boolean
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_unanswered boolean;
begin
  -- A07: never offered, the first time or again, while an open round holds it
  if core.round_holds(p_order, p_leg, p_at) then return false; end if;
  select o.status into v_status from core.orders o where o.id = p_order;
  if p_leg = 'pickup' then
    if v_status is distinct from 'confirmed' or exists (select 1 from core.missions m
         where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) then
      return false;
    end if;
  elsif v_status is null or v_status not in ('picked_up', 'in_transit') or not core.delivery_waiting(p_order) then
    return false;
  end if;
  select m.status in ('refused', 'expired') and m.expires_at is not null into v_unanswered from core.missions m
   where m.order_id = p_order and m.kind = p_leg order by m.offered_at desc, m.created_at desc, m.id desc limit 1;
  if p_again then return coalesce(v_unanswered, false); end if;
  return not coalesce(v_unanswered, false) and coalesce(core.auto_dispatch_state(p_order, p_leg, p_at), '') in ('searching', 'nobody');
end $$;

revoke execute on function core.round_create(text, timestamptz, jsonb, timestamptz, integer),
  core.round_update(uuid, text, timestamptz, jsonb, bigint, timestamptz, integer), core.round_cancel(uuid, timestamptz),
  core.round_assign_lock(uuid, timestamptz), core.round_given(uuid, uuid, jsonb), core.round_read(uuid, date, timestamptz),
  core.round_drivers(uuid, timestamptz), core.round_labels(uuid[], timestamptz), core.mission_rounds(uuid[], timestamptz) from public;
grant execute on function core.round_create(text, timestamptz, jsonb, timestamptz, integer),
  core.round_update(uuid, text, timestamptz, jsonb, bigint, timestamptz, integer), core.round_cancel(uuid, timestamptz),
  core.round_assign_lock(uuid, timestamptz), core.round_given(uuid, uuid, jsonb), core.round_read(uuid, date, timestamptz),
  core.round_drivers(uuid, timestamptz), core.round_labels(uuid[], timestamptz), core.mission_rounds(uuid[], timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
