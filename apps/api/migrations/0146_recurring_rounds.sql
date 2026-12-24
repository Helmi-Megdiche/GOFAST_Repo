-- GES-09 (XA8, A07, A17, DR07, DR08, DR18): recurring rounds and zone capacity.
--
-- What: `core.recurring_rounds` (a name, weekdays, a start time) and `core.recurring_round_companies` (the merchants). A recurrence creates no
-- round: the dispatcher makes a day's round (`core.round_create`, `p_recurring`), one live round per recurrence and day. `core.recurring_due`
-- says which order it collects, for the due list and for the hold: until the start, automatic dispatch makes no first offer of those
-- pickups (`core.recurring_holds`, state `recurring`). `core.zones.daily_capacity` and `core.zone_stops`, the stops planned per zone and day.
-- Why: the same merchants are collected on the same days, and staff had no view of how full a zone is.
--
-- Locks: `round_create` locks the recurrence BEFORE the orders.
-- Refusals are raised with errcode DR409 (state conflict) or DR422 (rule) and the hint `field:reason`.
-- Replaced functions, each from its latest body, changed only for this: `core.round_read` (0142; its stop object moved to
-- `core.round_stop_json`), `core.round_create`, `core.round_update`, `core.auto_dispatch_state` (0138), `core.zones_map`, `core.create_zone`, `core.update_zone` (0084).
-- Time is `p_at` (RV-08). PROVISIONAL: the shape, the cahier has one line.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.recurring_rounds (
  id uuid primary key default gen_random_uuid(),
  name text not null constraint recurring_rounds_name check (char_length(name) between 1 and 60),
  weekdays smallint[] not null constraint recurring_rounds_weekdays
    check (cardinality(weekdays) >= 1 and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]),
  start_time time not null,
  revision integer not null default 1,
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  stopped_at timestamptz
);

create table core.recurring_round_companies (
  recurring_round_id uuid not null references core.recurring_rounds (id),
  company_id uuid not null references core.companies (id),
  primary key (recurring_round_id, company_id)
);
create index recurring_round_companies_company on core.recurring_round_companies (company_id);

alter table core.rounds
  add column recurring_round_id uuid references core.recurring_rounds (id),
  add column recurring_day date,
  add constraint rounds_recurring check ((recurring_round_id is null) = (recurring_day is null));
create unique index rounds_recurring_day on core.rounds (recurring_round_id, recurring_day)
  where canceled_at is null and recurring_round_id is not null;

alter table core.zones add column daily_capacity integer constraint zones_daily_capacity check (daily_capacity between 1 and 10000);

-- the due list (by merchant and slot day) and the stops of a day
create index orders_company_pickup_slot on core.orders (owner_company_id, pickup_slot_start) where owner_company_id is not null;
create index orders_pickup_slot_start on core.orders (pickup_slot_start) where status <> 'canceled';
create index orders_delivery_slot_start on core.orders (delivery_slot_start) where status <> 'canceled';

alter table core.recurring_rounds enable row level security;
alter table core.recurring_rounds force row level security;
alter table core.recurring_round_companies enable row level security;
alter table core.recurring_round_companies force row level security;
revoke all on core.recurring_rounds, core.recurring_round_companies from public;
-- the definers of fastgo_order_writer only (RV-21): no app login reads or writes them
grant select, insert, update on core.recurring_rounds to fastgo_order_writer;
grant select, insert, delete on core.recurring_round_companies to fastgo_order_writer;
create policy order_writer_select on core.recurring_rounds for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.recurring_rounds for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.recurring_rounds for update to fastgo_order_writer using (true) with check (true);
create policy order_writer_select on core.recurring_round_companies for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.recurring_round_companies for insert to fastgo_order_writer with check (true);
create policy order_writer_delete on core.recurring_round_companies for delete to fastgo_order_writer using (true);

grant select (owner_company_id) on core.orders to fastgo_order_writer;
grant select (legal_name, status, suspended_at) on core.companies to fastgo_order_writer;
grant select (daily_capacity), insert (daily_capacity), update (daily_capacity) on core.zones to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- rounds -------------------------------------------------------------------------------------------------------------------------------
-- One RoundStop of the contract, moved out of `core.round_read` (body of 0142) so the due list of a recurring round says the same.
create function core.round_stop_json(p_mission uuid, p_order uuid, p_leg text) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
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
         'ended_at', case when st.state in ('done', 'failed') then m.finished_at end)
    from (select p_mission as mission_id, p_order as order_id, p_leg as leg) s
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
$$;
revoke execute on function core.round_stop_json(uuid, uuid, text) from public;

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
             'recurring_round_id', r.recurring_round_id,
             'stops', (select coalesce(jsonb_agg(core.round_stop_json(s.mission_id, s.order_id, s.leg) order by s.position), '[]'::jsonb)
                         from core.round_stops s where s.round_id = r.id)
           ) order by r.start_at, r.name, r.id), '[]'::jsonb)
      from core.rounds r
     where r.canceled_at is null
       and case when p_round is not null then r.id = p_round else (r.start_at at time zone 'Africa/Tunis')::date = v_day end));
end $$;

drop function core.round_create(text, timestamptz, jsonb, timestamptz, integer);
create function core.round_create(p_name text, p_start timestamptz, p_stops jsonb, p_at timestamptz, p_max_days integer,
                                  p_recurring uuid default null) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_round uuid;
  v_day date := (p_start at time zone 'Africa/Tunis')::date;
  v_index text;
  rr record;
  s record;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform core.round_check_day(p_start, p_at, p_max_days);
  -- GES-09: the recurrence is locked before the orders, so it cannot change or stop meanwhile
  if p_recurring is not null then
    select x.weekdays, x.stopped_at into rr from core.recurring_rounds x where x.id = p_recurring for share;
    if not found or rr.stopped_at is not null or not (extract(isodow from v_day)::smallint = any (rr.weekdays)) then
      raise exception 'recurring round not due' using errcode = 'DR409', hint = 'recurring_round_id:notDue';
    end if;
    if exists (select 1 from core.rounds r
                where r.recurring_round_id = p_recurring and r.recurring_day = v_day and r.canceled_at is null) then
      raise exception 'recurring round made' using errcode = 'DR409', hint = 'recurring_round_id:alreadyMade';
    end if;
  end if;
  -- of two calls at once, the unique index answers the second
  begin
    insert into core.rounds (name, start_at, created_by, created_at, recurring_round_id, recurring_day)
      values (p_name, p_start, core.app_user_id(), p_at, p_recurring, case when p_recurring is not null then v_day end)
      returning id into v_round;
  exception when unique_violation then
    get stacked diagnostics v_index = constraint_name;
    if v_index <> 'rounds_recurring_day' then raise; end if;
    raise exception 'recurring round made' using errcode = 'DR409', hint = 'recurring_round_id:alreadyMade';
  end;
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

create or replace function core.round_update(p_round uuid, p_name text, p_start timestamptz, p_stops jsonb, p_revision bigint, p_at timestamptz,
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
  -- GES-09: the round of a recurrence stays on its day, else that day could not be made again
  if r.recurring_day <> (p_start at time zone 'Africa/Tunis')::date then
    raise exception 'recurring day' using errcode = 'DR422', hint = 'start_at:recurringDay';
  end if;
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

-- ---- what a recurrence collects -----------------------------------------------------------------------------------------------------------
-- The one rule, read by the due list and by the hold: an order of one of its merchants, not Express, whose pickup slot starts that Tunis day
-- and ends at least 30 minutes after the start of the round. PROVISIONAL: an Express order never waits for a round, and the 30 minutes leave
-- automatic dispatch time to find a driver when nobody made the round.
create function core.recurring_due(p_recurring uuid, p_order uuid, p_day date) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.recurring_rounds rr
                   join core.recurring_round_companies c on c.recurring_round_id = rr.id
                   join core.orders o on o.owner_company_id = c.company_id
                  where rr.id = p_recurring and o.id = p_order and rr.stopped_at is null
                    and extract(isodow from p_day)::smallint = any (rr.weekdays)
                    and (o.pickup_slot_start at time zone 'Africa/Tunis')::date = p_day
                    and o.service <> 'express'
                    and (o.pickup_slot_end is null
                         or o.pickup_slot_end >= (p_day + rr.start_time) at time zone 'Africa/Tunis' + interval '30 minutes'))
$$;
revoke execute on function core.recurring_due(uuid, uuid, date) from public;

-- "12 colis en moyenne": the parcels picked up per round, over its rounds of the 30 days before today that picked up any.
create function core.recurring_average(p_recurring uuid, p_at timestamptz) returns integer
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select round(avg(t.n))::integer
    from (select count(*) as n
            from core.rounds r
            join core.round_stops s on s.round_id = r.id and s.leg = 'pickup'
            join core.parcels p on p.order_id = s.order_id and p.status <> 'canceled'
           where r.recurring_round_id = p_recurring and r.canceled_at is null
             and r.recurring_day >= (p_at at time zone 'Africa/Tunis')::date - 30
             and r.recurring_day < (p_at at time zone 'Africa/Tunis')::date
             and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'done'
           group by r.id) t
$$;
revoke execute on function core.recurring_average(uuid, timestamptz) from public;

-- ---- writes of a recurrence ---------------------------------------------------------------------------------------------------------------
create function core.recurring_audit(p_action text, p_recurring uuid, p_details jsonb) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (core.app_user_id(), (select a.role from core.accounts a where a.id = core.app_user_id()), p_action, 'recurringRound',
          p_recurring::text, p_details)
$$;
revoke execute on function core.recurring_audit(text, uuid, jsonb) from public;

-- An active merchant, not suspended. `p_kept`: those already in the recurrence, which may stay when suspended since (never when closed).
create function core.recurring_check_companies(p_companies uuid[], p_kept uuid[]) returns void
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  x record;
begin
  for x in select t.id, (t.i - 1)::integer as n from unnest(p_companies) with ordinality as t (id, i) order by t.i loop
    if not exists (select 1 from core.companies c
                    where c.id = x.id and c.status = 'active' and (c.suspended_at is null or c.id = any (p_kept))) then
      raise exception 'not a merchant' using errcode = 'DR422', hint = 'company_ids.' || x.n || ':notAMerchant';
    end if;
  end loop;
end $$;
revoke execute on function core.recurring_check_companies(uuid[], uuid[]) from public;

-- `p_weekdays` and `p_companies`: no value twice (the contract and the API check).
create function core.recurring_create(p_name text, p_weekdays smallint[], p_start_time time, p_companies uuid[], p_at timestamptz)
  returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_weekdays smallint[] := array(select d from unnest(p_weekdays) d order by d);
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform core.recurring_check_companies(p_companies, '{}');
  insert into core.recurring_rounds (name, weekdays, start_time, created_by, created_at)
    values (p_name, v_weekdays, p_start_time, core.app_user_id(), p_at) returning id into v_id;
  insert into core.recurring_round_companies (recurring_round_id, company_id) select v_id, c from unnest(p_companies) c;
  perform core.recurring_audit('recurringRoundCreated', v_id,
    jsonb_build_object('weekdays', v_weekdays, 'start_time', to_char(p_start_time, 'HH24:MI'), 'company_ids', p_companies));
  return v_id;
end $$;

-- Full replacement. A stopped or unknown one: not found. The same content as stored changes nothing, whatever the revision.
create function core.recurring_update(p_recurring uuid, p_name text, p_weekdays smallint[], p_start_time time, p_companies uuid[],
                                      p_revision bigint) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
  v_weekdays smallint[] := array(select d from unnest(p_weekdays) d order by d);
  v_kept uuid[];
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select * into r from core.recurring_rounds where id = p_recurring for no key update;
  if not found or r.stopped_at is not null then raise exception 'recurring round not found' using errcode = 'no_data_found'; end if;
  v_kept := array(select c.company_id from core.recurring_round_companies c where c.recurring_round_id = p_recurring);
  if r.name = p_name and r.weekdays = v_weekdays and r.start_time = p_start_time
     and v_kept @> p_companies and v_kept <@ p_companies then
    return;
  end if;
  if r.revision <> p_revision then
    raise exception 'recurring round changed' using errcode = 'DR409', hint = 'recurring_round:recurringRoundChanged';
  end if;
  perform core.recurring_check_companies(p_companies, v_kept);
  update core.recurring_rounds set name = p_name, weekdays = v_weekdays, start_time = p_start_time, revision = revision + 1
   where id = p_recurring;
  delete from core.recurring_round_companies where recurring_round_id = p_recurring;
  insert into core.recurring_round_companies (recurring_round_id, company_id) select p_recurring, c from unnest(p_companies) c;
  perform core.recurring_audit('recurringRoundUpdated', p_recurring,
    jsonb_build_object('weekdays', v_weekdays, 'start_time', to_char(p_start_time, 'HH24:MI'), 'company_ids', p_companies));
end $$;

create function core.recurring_stop(p_recurring uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select * into r from core.recurring_rounds where id = p_recurring for no key update;
  if not found then raise exception 'recurring round not found' using errcode = 'no_data_found'; end if;
  if r.stopped_at is not null then return; end if;
  update core.recurring_rounds set stopped_at = p_at, revision = revision + 1 where id = p_recurring;
  perform core.recurring_audit('recurringRoundStopped', p_recurring, '{}'::jsonb);
end $$;

-- ---- reads of the recurrences -------------------------------------------------------------------------------------------------------------
-- All those not stopped, or one of them (`p_recurring`), by name.
create function core.recurring_read(p_recurring uuid, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', rr.id, 'name', rr.name, 'weekdays', rr.weekdays, 'start_time', to_char(rr.start_time, 'HH24:MI'),
             'revision', rr.revision, 'average_parcels', core.recurring_average(rr.id, p_at),
             'merchants', (select coalesce(jsonb_agg(jsonb_build_object('company_id', k.id, 'name', k.legal_name)
                                                     order by k.legal_name, k.id), '[]'::jsonb)
                             from core.recurring_round_companies c join core.companies k on k.id = c.company_id
                            where c.recurring_round_id = rr.id)
           ) order by rr.name, rr.id), '[]'::jsonb)
      from core.recurring_rounds rr
     where rr.stopped_at is null and (p_recurring is null or rr.id = p_recurring));
end $$;

create function core.recurring_merchants() returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  return (select coalesce(jsonb_agg(jsonb_build_object('company_id', k.id, 'name', k.legal_name) order by k.legal_name, k.id), '[]'::jsonb)
            from core.companies k where k.status = 'active' and k.suspended_at is null);
end $$;

-- The recurrences of a day (Africa/Tunis; today without `p_day`; none for a past day), with the pickups that wait for each: the first
-- `p_limit` by slot, and how many in all. The orders are reached by merchant and slot day.
create function core.recurring_due_read(p_day date, p_at timestamptz, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_day date := coalesce(p_day, v_today);
  v_from timestamptz := v_day::timestamp at time zone 'Africa/Tunis';
  v_to timestamptz := (v_day + 1)::timestamp at time zone 'Africa/Tunis';
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return jsonb_build_object('day', v_day, 'items', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'recurring_round_id', rr.id, 'name', rr.name, 'weekdays', rr.weekdays,
             'start_at', (v_day + rr.start_time) at time zone 'Africa/Tunis',
             'average_parcels', core.recurring_average(rr.id, p_at),
             'round_id', (select r.id from core.rounds r
                           where r.recurring_round_id = rr.id and r.recurring_day = v_day and r.canceled_at is null),
             'waiting_count', w.n, 'stops', w.stops
           ) order by rr.start_time, rr.name, rr.id), '[]'::jsonb)
      from core.recurring_rounds rr
     cross join lateral (
       select count(*)::integer as n,
              coalesce(jsonb_agg(core.round_stop_json(null, q.id, 'pickup') order by q.i) filter (where q.i <= p_limit), '[]'::jsonb) as stops
         from (select o.id, row_number() over (order by o.pickup_slot_start, o.id) as i
                 from core.recurring_round_companies c
                 join core.orders o on o.owner_company_id = c.company_id
                  and o.pickup_slot_start >= v_from and o.pickup_slot_start < v_to
                where c.recurring_round_id = rr.id and core.recurring_due(rr.id, o.id, v_day)
                  and core.round_stop_state(null, o.id, 'pickup') = 'waiting'
                  and not core.round_busy(o.id, 'pickup', null, p_at)) q) w
     where rr.stopped_at is null and v_day >= v_today and extract(isodow from v_day)::smallint = any (rr.weekdays)));
end $$;

-- ---- zone load ----------------------------------------------------------------------------------------------------------------------------
-- The stops planned in each zone on a Tunis day (the contract's ZoneStops): a pickup on the day its slot starts (without one, the day the
-- order was made), a delivery on the day its slot starts (without one, the pickup's). Canceled orders are left out.
create function core.zone_stops(p_day date) returns table (zone_id uuid, stops integer)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  with day as (
    select p_day::timestamp at time zone 'Africa/Tunis' as f, (p_day + 1)::timestamp at time zone 'Africa/Tunis' as t),
  pickups as (
    select o.departure_zone_id, o.pickup_address_id from core.orders o, day
     where o.status <> 'canceled' and o.pickup_slot_start >= day.f and o.pickup_slot_start < day.t
    union all
    select o.departure_zone_id, o.pickup_address_id from core.orders o, day
     where o.status <> 'canceled' and o.pickup_slot_start is null and o.created_at >= day.f and o.created_at < day.t),
  deliveries as (
    select o.arrival_zone_id, o.recipient_id from core.orders o, day
     where o.status <> 'canceled' and o.delivery_slot_start >= day.f and o.delivery_slot_start < day.t
    union all
    select o.arrival_zone_id, o.recipient_id from core.orders o, day
     where o.status <> 'canceled' and o.delivery_slot_start is null and o.pickup_slot_start >= day.f and o.pickup_slot_start < day.t
    union all
    select o.arrival_zone_id, o.recipient_id from core.orders o, day
     where o.status <> 'canceled' and o.delivery_slot_start is null and o.pickup_slot_start is null
       and o.created_at >= day.f and o.created_at < day.t),
  stops as (
    select coalesce(p.departure_zone_id, a.zone_id) as zone
      from pickups p left join core.addresses a on a.id = p.pickup_address_id
    union all
    select coalesce(d.arrival_zone_id, a.zone_id)
      from deliveries d left join core.recipients r on r.id = d.recipient_id left join core.addresses a on a.id = r.address_id)
  select s.zone, count(*)::integer from stops s where s.zone is not null group by s.zone
$$;
revoke execute on function core.zone_stops(date) from public;

-- GET /v1/zones/load: the active zones by French name, today without `p_day`. The state is the API's (`zoneLoadState`).
create function core.zone_load_read(p_day date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_day date := coalesce(p_day, (p_at at time zone 'Africa/Tunis')::date);
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics', 'management']);
  return jsonb_build_object('day', v_day, 'items', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'zone_id', z.id, 'name', z.name, 'name_ar', coalesce(z.name_ar, z.name), 'name_en', coalesce(z.name_en, z.name),
             'daily_capacity', z.daily_capacity, 'stops', coalesce(s.stops, 0)) order by z.name, z.id), '[]'::jsonb)
      from core.zones z
      left join core.zone_stops(v_day) s on s.zone_id = z.id
     where z.active));
end $$;

-- A pickup never offered yet waits for a recurring round due on its pickup day, until its start, while that day's round has no driver.
create function core.recurring_holds(p_order uuid, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.orders o
      join core.recurring_round_companies c on c.company_id = o.owner_company_id
      join core.recurring_rounds rr on rr.id = c.recurring_round_id
     cross join lateral (select (o.pickup_slot_start at time zone 'Africa/Tunis')::date as day) d
     where o.id = p_order and p_at < (d.day + rr.start_time) at time zone 'Africa/Tunis'
       and core.recurring_due(rr.id, o.id, d.day)
       and not exists (select 1 from core.rounds r
                        where r.recurring_round_id = rr.id and r.recurring_day = d.day and r.canceled_at is null
                          and r.driver_id is not null))
$$;
revoke execute on function core.recurring_holds(uuid, timestamptz) from public;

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
  -- GES-09: the first offer waits for the recurring round; an offer already refused goes to the next driver (R303)
  if p_leg = 'pickup' and not v_again and core.recurring_holds(p_order, p_at) then return 'recurring'; end if;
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

-- ---- the zones (bodies of 0084, with the capacity and the stops of the day) ----------------------------------------------------------------
create or replace function core.zones_map(p_at timestamptz, p_zone uuid) returns jsonb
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
  ), planned as (
    select s.zone_id, s.stops from core.zone_stops(v_day::date) s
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
      'orders_today', coalesce(t.n, 0),
      'daily_capacity', z.daily_capacity,
      'stops_today', coalesce(s.stops, 0)
    ) order by z.name, z.id), '[]'::jsonb) into v_zones
    from core.zones z
    left join drivers d on d.zone_id = z.id
    left join today t on t.zone_id = z.id
    left join planned s on s.zone_id = z.id
    cross join lateral (select public.ST_PointOnSurface(z.area::public.geometry) as point) c
   where p_zone is null or z.id = p_zone;
  return v_zones;
end $$;

drop function core.create_zone(text, text, text, text, jsonb, boolean, timestamptz);
create function core.create_zone(p_name text, p_name_ar text, p_name_en text, p_governorate text, p_points jsonb, p_active boolean,
                                 p_at timestamptz, p_capacity integer default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_area public.geography;
  v_id uuid;
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics']);
  v_area := core.zone_outline(p_points);
  begin
    insert into core.zones (name, name_ar, name_en, governorate, area, active, daily_capacity)
      values (p_name, p_name_ar, p_name_en, p_governorate, v_area, p_active, p_capacity)
      returning id into v_id;
  exception when unique_violation then
    raise exception 'zone name taken' using errcode = 'object_not_in_prerequisite_state', hint = 'zoneNameTaken';
  end;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'zone.create', 'zone', v_id::text,
            jsonb_build_object('before', '{}'::jsonb, 'after', jsonb_build_object(
              'name', p_name, 'name_ar', p_name_ar, 'name_en', p_name_en,
              'governorate', p_governorate, 'active', p_active, 'points', core.zone_points(v_area))
              || case when p_capacity is null then '{}'::jsonb else jsonb_build_object('daily_capacity', p_capacity) end));
  return core.zone_saved(v_id, p_at);
end $$;

create or replace function core.update_zone(p_zone uuid, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_name text; v_name_ar text; v_name_en text; v_governorate text; v_active boolean; v_area public.geography;
  v_capacity integer;
  v_old jsonb;
  v_new jsonb := '{}';
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_shape public.geography;
  v_key text;
begin
  perform core.dispatch_actor(array['admin', 'operations', 'logistics']);
  select z.name, z.name_ar, z.name_en, z.governorate, z.active, z.area, z.daily_capacity
    into v_name, v_name_ar, v_name_en, v_governorate, v_active, v_area, v_capacity
    from core.zones z where z.id = p_zone for update;
  if not found then
    raise exception 'zone not found' using errcode = 'no_data_found';
  end if;
  v_old := jsonb_build_object('name', v_name, 'name_ar', v_name_ar, 'name_en', v_name_en, 'governorate', v_governorate,
    'active', v_active, 'daily_capacity', v_capacity,
    'points', coalesce(core.zone_points(v_area),
      case when v_area is not null then jsonb_build_object('corners',
        public.ST_NPoints(v_area::public.geometry) - public.ST_NRings(v_area::public.geometry)) end));
  foreach v_key in array array['name', 'name_ar', 'name_en'] loop
    if p_changes ? v_key then v_new := v_new || jsonb_build_object(v_key, p_changes -> v_key); end if;
  end loop;
  if p_changes ? 'governorate' then v_new := v_new || jsonb_build_object('governorate', p_changes -> 'governorate'); end if;
  if p_changes ? 'active' then v_new := v_new || jsonb_build_object('active', p_changes -> 'active'); end if;
  -- sent as null: cleared; not sent: kept
  if p_changes ? 'daily_capacity' then v_new := v_new || jsonb_build_object('daily_capacity', p_changes -> 'daily_capacity'); end if;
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
          area = case when v_after ? 'points' then v_shape else v_area end,
          daily_capacity = case when v_after ? 'daily_capacity' then (v_after ->> 'daily_capacity')::integer else v_capacity end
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

revoke execute on function core.round_create(text, timestamptz, jsonb, timestamptz, integer, uuid),
  core.create_zone(text, text, text, text, jsonb, boolean, timestamptz, integer),
  core.recurring_create(text, smallint[], time, uuid[], timestamptz), core.recurring_update(uuid, text, smallint[], time, uuid[], bigint),
  core.recurring_stop(uuid, timestamptz), core.recurring_read(uuid, timestamptz), core.recurring_merchants(),
  core.recurring_due_read(date, timestamptz, integer), core.zone_load_read(date, timestamptz) from public;
grant execute on function core.round_create(text, timestamptz, jsonb, timestamptz, integer, uuid),
  core.create_zone(text, text, text, text, jsonb, boolean, timestamptz, integer),
  core.recurring_create(text, smallint[], time, uuid[], timestamptz), core.recurring_update(uuid, text, smallint[], time, uuid[], bigint),
  core.recurring_stop(uuid, timestamptz), core.recurring_read(uuid, timestamptz), core.recurring_merchants(),
  core.recurring_due_read(date, timestamptz, integer), core.zone_load_read(date, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
