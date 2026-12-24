-- XC5 (LIV-11, screens AL18 and AL19): the history and the planning of the driver app, and the weekly hours that fill the planning.
--
-- * The cahier has one line ("Gains, historique, planning") and two mockups: every rule here is PROVISIONAL. No amount: the pay rule (XA12) is open.
-- * History: `core.mission_outcomes` (0144) stays the ONE rule of what a finished mission is; it now also answers when the result came.
-- * Planning: weekly hours per driver, typed by staff (DR19: Logistique and Admin); the days a driver says they cannot work; the rounds given (0138);
--   for the driver alone, the approved leaves of their HR file (0153, DR36: never on the staff view).
--   The hours are information: no assignment reads them (R302 reads the duty).
-- * `driverUnavailable` joins the alert kinds (the list of 0142, one more).
-- * Tables without any right for the app login; the definers of fastgo_order_writer only (RV-21). Each checks the stored role itself (42501 = 403).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer, fastgo_cash_writer and fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.driver_shifts (
  driver_id uuid not null references core.accounts (id),
  weekday smallint not null constraint driver_shifts_weekday check (weekday between 1 and 7), -- 1 = Monday
  start_time time not null, -- Africa/Tunis
  end_time time not null,
  constraint driver_shifts_order check (end_time > start_time),
  primary key (driver_id, weekday)
);
-- A zone taken off the driver's profile (R302), or a weekday taken off the week, leaves here too.
create table core.driver_shift_zones (
  driver_id uuid not null,
  weekday smallint not null,
  zone_id uuid not null,
  primary key (driver_id, weekday, zone_id),
  constraint driver_shift_zones_shift foreign key (driver_id, weekday) references core.driver_shifts (driver_id, weekday) on delete cascade,
  constraint driver_shift_zones_zone foreign key (driver_id, zone_id) references core.driver_zones (driver_id, zone_id) on delete cascade
);
create index driver_shift_zones_by_zone on core.driver_shift_zones (driver_id, zone_id);
create table core.driver_unavailable_days (
  driver_id uuid not null references core.accounts (id),
  day date not null, -- Africa/Tunis
  created_at timestamptz not null,
  primary key (driver_id, day)
);

do $$
declare t text;
begin
  foreach t in array array['driver_shifts', 'driver_shift_zones', 'driver_unavailable_days'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format('revoke all on core.%I from public', t);
    execute format('create policy order_writer_all on core.%I for all to fastgo_order_writer using (true) with check (true)', t);
  end loop;
end $$;
grant select, insert, update, delete on core.driver_shifts to fastgo_order_writer;
grant select, insert, delete on core.driver_shift_zones, core.driver_unavailable_days to fastgo_order_writer;
grant select (created_at) on core.accounts to fastgo_order_writer;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding',
         'driverUnavailable'));
grant select (driver_id, details) on gestion.staff_alerts to fastgo_cash_writer;

-- ---- the leaves of a driver (GES-06, DR36) -----------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- The days of the approved leaves, nothing else of them: no kind, no note. Internal: only `core.driver_planning_days` calls it, for the driver.
create function gestion.driver_leave_days(p_driver uuid, p_from date, p_to date) returns setof date
  language sql stable security definer set search_path = pg_catalog, gestion, pg_temp as $$
  select distinct greatest(l.first_day, p_from) + n
    from gestion.staff_files f
    join gestion.staff_leaves l on l.staff_file_id = f.id and l.status = 'approved' and l.first_day <= p_to and l.last_day >= p_from
   cross join lateral generate_series(0, least(l.last_day, p_to) - greatest(l.first_day, p_from)) n
   where f.account_id = p_driver
$$;
revoke execute on function gestion.driver_leave_days(uuid, date, date) from public;
grant execute on function gestion.driver_leave_days(uuid, date, date) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_account_writer;

-- ---- the alert ------------------------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- A definer with rights on the alerts: the kind, the rule and the role are fixed here. `p_added` raises one alert; an open one none of whose days
-- is in `p_days` (what the driver says now) is closed by the server.
create function gestion.driver_unavailable_alert(p_driver uuid, p_added date[], p_days date[], p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  update gestion.staff_alerts a set handled_at = p_at
   where a.kind = 'driverUnavailable' and a.driver_id = p_driver and a.handled_at is null
     and not exists (select 1 from jsonb_array_elements_text(a.details -> 'days') d where d.value::date = any (p_days));
  if cardinality(p_added) > 0 then
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, driver_id, details, dedupe_key, created_at)
    values ('driverUnavailable', 'R302', 'logistics', 'driver', p_driver::text, p_driver, jsonb_build_object('days', to_jsonb(p_added)),
            'R302:unavailable:' || p_driver::text || ':' || (extract(epoch from p_at) * 1000000)::bigint || ':' || p_added[1]::text, p_at)
    on conflict do nothing;
  end if;
end $$;
revoke execute on function gestion.driver_unavailable_alert(uuid, date[], date[], timestamptz) from public;
grant execute on function gestion.driver_unavailable_alert(uuid, date[], date[], timestamptz) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- what drivers did -----------------------------------------------------------------------------------------------------------------------
-- 0144's function with one more column, `result_at`: when the mission got its result, the moment that decides its day. The rows do not change.
-- A new column needs a drop; `core.mission_results`, `core.results_report_missions` (0144) name the columns they read.
drop function core.mission_outcomes(uuid, timestamptz, timestamptz);
create function core.mission_outcomes(p_driver uuid, p_from timestamptz, p_to timestamptz)
  returns table (mission_id uuid, driver_id uuid, order_id uuid, kind text, ok boolean, handed_at timestamptz, result_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with done as (
    select m.id, m.driver_id, m.order_id, m.kind, m.end_reason, m.accepted_at, m.finished_at
      from core.missions m
     where m.status = 'finished' and m.driver_id is not null and (p_driver is null or m.driver_id = p_driver)
       and m.finished_at >= p_from
       and (m.end_reason is null or (m.kind = 'pickup' and m.end_reason = 'pickupFailed'))
  ), deliveries as (
    select d.id, d.driver_id, d.order_id, h.handed, h.last_at as handed_at,
           (h.handed > 0 and f.failed = 0 and l.lost = 0) as ok,
           greatest(h.last_at, f.last_at, l.last_at) as result_at
      from done d
     cross join lateral (select count(*) as handed, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.to_status = 'handed_over' and e.actor_id = d.driver_id
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) h
     cross join lateral (select count(*) as failed, max(x.occurred_at) as last_at from core.mission_failures x where x.mission_id = d.id) f
     cross join lateral (select count(*) as lost, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.from_status = 'in_transit' and e.to_status = 'lost'
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) l
     where d.kind = 'delivery'
  )
  select d.id, d.driver_id, d.order_id, d.kind, d.end_reason is null, null::timestamptz, d.finished_at
    from done d where d.kind = 'pickup' and d.finished_at <= p_to
  union all
  -- No hand-over, failure or loss: `result_at` is null, so the row is left out.
  select v.id, v.driver_id, v.order_id, 'delivery', v.ok, v.handed_at, v.result_at
    from deliveries v
   where v.result_at >= p_from and v.result_at <= p_to
$$;
revoke execute on function core.mission_outcomes(uuid, timestamptz, timestamptz) from public;

-- ---- the history of the signed-in driver ------------------------------------------------------------------------------------------------------
create function core.own_driver() returns uuid
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active') then
    raise exception 'forbidden: not a driver' using errcode = 'insufficient_privilege';
  end if;
  return core.app_user_id();
end $$;

-- The first and the last month a driver can read, as first days: 12 months at most, never before the account was made.
create function core.history_months(p_driver uuid, p_at timestamptz, out first_month date, out last_month date)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select least(greatest(date_trunc('month', a.created_at at time zone 'Africa/Tunis')::date, (m.now - interval '11 months')::date), m.now), m.now
    from core.accounts a, (select date_trunc('month', p_at at time zone 'Africa/Tunis')::date as now) m
   where a.id = p_driver
$$;

-- One month of the signed-in driver, the current one when `p_month` (a first day) is null. Null: the month cannot be asked.
create function core.driver_history(p_month date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_driver uuid := core.own_driver();
  v_first date;
  v_last date;
  v_month date;
  v_from timestamptz;
  v_to timestamptz;
  v_monday date := date_trunc('week', p_at at time zone c_tz)::date;
  v_result jsonb;
begin
  if p_at is null then
    raise exception 'p_at is required' using errcode = 'null_value_not_allowed';
  end if;
  select h.first_month, h.last_month into v_first, v_last from core.history_months(v_driver, p_at) h;
  v_month := coalesce(p_month, v_last);
  if v_month < v_first or v_month > v_last then
    return null;
  end if;
  v_from := v_month::timestamp at time zone c_tz;
  v_to := least(p_at, (v_month + interval '1 month') at time zone c_tz - interval '1 microsecond');

  select jsonb_build_object(
           'month', to_char(v_month, 'YYYY-MM'), 'first_month', to_char(v_first, 'YYYY-MM'), 'last_month', to_char(v_last, 'YYYY-MM'),
           'missions', count(*), 'succeeded', count(*) filter (where r.ok),
           'deliveries_timed', count(r.due_at), 'deliveries_on_time', count(*) filter (where r.handed_at <= r.due_at))
    into v_result
    from core.mission_results(v_driver, v_from, v_to) r;
  return v_result
    || (select jsonb_build_object('ratings', count(*), 'stars_total', coalesce(sum(r.stars), 0))
          from core.delivery_ratings r where r.driver_id = v_driver and r.rated_at >= v_from and r.rated_at <= v_to)
    || (select jsonb_build_object('days', coalesce(jsonb_agg(jsonb_build_object('day', to_char(d.day, 'YYYY-MM-DD'), 'missions', d.missions,
                                                                                 'succeeded', d.succeeded) order by d.day desc), '[]'::jsonb))
          from (select (o.result_at at time zone c_tz)::date as day, count(*) as missions, count(*) filter (where o.ok) as succeeded
                  from core.mission_outcomes(v_driver, v_from, v_to) o group by 1) d)
    || jsonb_build_object('week', case when v_month = v_last then
         (select jsonb_build_object('from', to_char(v_monday, 'YYYY-MM-DD'), 'to', to_char(p_at at time zone c_tz, 'YYYY-MM-DD'),
                                    'missions', count(*), 'succeeded', count(*) filter (where o.ok))
            from core.mission_outcomes(v_driver, v_monday::timestamp at time zone c_tz, p_at) o) end);
end $$;

create function core.zone_label(p_zone uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('id', z.id, 'name', z.name, 'name_ar', z.name_ar, 'name_en', z.name_en) from core.zones z where z.id = p_zone
$$;

-- The missions of one day. Null: the day cannot be asked. No name, phone, street or pin leaves here.
create function core.driver_history_day(p_day date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_driver uuid := core.own_driver();
  v_first date;
begin
  if p_day is null or p_at is null then
    raise exception 'p_day and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  select h.first_month into v_first from core.history_months(v_driver, p_at) h;
  if p_day < v_first or p_day > (p_at at time zone c_tz)::date then
    return null;
  end if;
  return jsonb_build_object('day', to_char(p_day, 'YYYY-MM-DD'), 'items', coalesce((
    select jsonb_agg(jsonb_build_object(
             'mission_id', o.mission_id, 'tracking_number', r.tracking_number, 'kind', o.kind,
             'zone', core.zone_label(case o.kind when 'pickup' then r.departure_zone_id else r.arrival_zone_id end),
             'done_at', to_char(o.result_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'succeeded', o.ok)
           order by o.result_at desc, o.mission_id)
      from core.mission_outcomes(v_driver, p_day::timestamp at time zone c_tz,
                                 least(p_at, (p_day + 1)::timestamp at time zone c_tz - interval '1 microsecond')) o
      join core.orders r on r.id = o.order_id), '[]'::jsonb));
end $$;

-- ---- the planning -----------------------------------------------------------------------------------------------------------------------------
-- The ONE reader of the planning, `p_days` days from today. `p_own`: the driver reads; staff never read a leave (DR36). Internal.
create function core.driver_planning_days(p_driver uuid, p_at timestamptz, p_days integer, p_own boolean) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_agg(jsonb_build_object(
           'day', to_char(d.day, 'YYYY-MM-DD'),
           'state', case when l.day is not null then 'leave'
                         when u.day is not null then 'unavailable'
                         when s.weekday is not null then 'working'
                         when exists (select 1 from core.driver_shifts x where x.driver_id = p_driver) then 'off'
                         else 'unplanned' end,
           'shift', case when s.weekday is not null then jsonb_build_object(
             'start_time', to_char(s.start_time, 'HH24:MI'), 'end_time', to_char(s.end_time, 'HH24:MI'),
             'zones', coalesce((select jsonb_agg(core.zone_label(z.id) order by z.name, z.id)
                                  from core.driver_shift_zones x join core.zones z on z.id = x.zone_id
                                 where x.driver_id = p_driver and x.weekday = s.weekday), '[]'::jsonb)) end,
           'unavailable', u.day is not null,
           'rounds', coalesce((
             select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name,
                                'start_at', to_char(r.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                'stop_count', (select count(*) from core.round_stops t
                                                where t.round_id = r.id and core.round_stop_state(t.mission_id, t.order_id, t.leg) <> 'gone'))
                              order by r.start_at, r.id)
               from core.rounds r
              where r.driver_id = p_driver and r.canceled_at is null
                and r.start_at >= d.day::timestamp at time zone 'Africa/Tunis' and r.start_at < (d.day + 1)::timestamp at time zone 'Africa/Tunis'),
             '[]'::jsonb)) order by d.day)
    from (select (p_at at time zone 'Africa/Tunis')::date + n as day from generate_series(0, p_days - 1) n) d
    left join core.driver_shifts s on s.driver_id = p_driver and s.weekday = extract(isodow from d.day)
    left join core.driver_unavailable_days u on u.driver_id = p_driver and u.day = d.day
    left join (select x as day from gestion.driver_leave_days(p_driver, (p_at at time zone 'Africa/Tunis')::date,
                                                              (p_at at time zone 'Africa/Tunis')::date + p_days - 1) x where p_own) l on l.day = d.day
$$;

create function core.own_planning(p_at timestamptz, p_days integer) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('days', core.driver_planning_days(core.own_driver(), p_at, p_days, true))
$$;

create function core.driver_planning(p_driver uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'logistics', 'admin')) then
    raise exception 'forbidden: not a reader of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  return jsonb_build_object('driver_id', p_driver, 'days', core.driver_planning_days(p_driver, p_at, p_days, false),
    'shifts', coalesce((
      select jsonb_agg(jsonb_build_object('weekday', s.weekday, 'start_time', to_char(s.start_time, 'HH24:MI'), 'end_time', to_char(s.end_time, 'HH24:MI'),
               'zone_ids', coalesce((select jsonb_agg(x.zone_id order by z.name, z.id) from core.driver_shift_zones x join core.zones z on z.id = x.zone_id
                                      where x.driver_id = s.driver_id and x.weekday = s.weekday), '[]'::jsonb)) order by s.weekday)
        from core.driver_shifts s where s.driver_id = p_driver), '[]'::jsonb));
end $$;

-- The whole list of the days the signed-in driver cannot work, among the `p_window` days from today. Past days stay as they were.
create function core.set_unavailable_days(p_days date[], p_at timestamptz, p_window integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_driver uuid := core.own_driver();
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_added date[];
  v_removed integer;
  x record;
begin
  if p_days is null or p_at is null or p_window is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  for x in select t.day, (t.i - 1)::integer as n from unnest(p_days) with ordinality as t (day, i) order by t.i loop
    if x.day is null or x.day < v_today or x.day >= v_today + p_window then
      raise exception 'day out of the planning' using errcode = 'DR422', hint = 'days.' || x.n || ':outOfRange';
    end if;
  end loop;
  -- two writes of one driver run one after the other
  perform 1 from core.accounts a where a.id = v_driver for no key update;
  delete from core.driver_unavailable_days u where u.driver_id = v_driver and u.day >= v_today and u.day <> all (p_days);
  get diagnostics v_removed = row_count;
  with added as (
    insert into core.driver_unavailable_days (driver_id, day, created_at)
    select v_driver, d, p_at from unnest(p_days) d on conflict do nothing returning day)
  select coalesce(array_agg(a.day order by a.day), '{}') into v_added from added a;
  if v_removed > 0 or cardinality(v_added) > 0 then
    perform gestion.driver_unavailable_alert(v_driver, v_added, p_days, p_at);
  end if;
end $$;

-- `p_shifts`: [{weekday, start_time, end_time, zone_ids}], no weekday twice, each end after its start (the contract and the API check).
create function core.set_driver_shifts(p_driver uuid, p_shifts jsonb, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_before jsonb;
  v_after jsonb;
  x record;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' and a.role in ('logistics', 'admin');
  if not found then
    raise exception 'forbidden: not a writer of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  perform 1 from core.accounts a where a.id = p_driver for no key update;
  v_before := core.driver_planning(p_driver, p_at, 1) -> 'shifts';
  delete from core.driver_shifts s where s.driver_id = p_driver;
  for x in select t.shift, (t.i - 1)::integer as n from jsonb_array_elements(p_shifts) with ordinality as t (shift, i) order by t.i loop
    begin
      insert into core.driver_shifts (driver_id, weekday, start_time, end_time)
      values (p_driver, (x.shift ->> 'weekday')::smallint, (x.shift ->> 'start_time')::time, (x.shift ->> 'end_time')::time);
      insert into core.driver_shift_zones (driver_id, weekday, zone_id)
      select p_driver, (x.shift ->> 'weekday')::smallint, z.value::uuid from jsonb_array_elements_text(x.shift -> 'zone_ids') z;
    exception when foreign_key_violation then
      raise exception 'not a zone of the driver' using errcode = 'DR422', hint = 'shifts.' || x.n || '.zone_ids:notADriverZone';
    end;
  end loop;
  v_after := core.driver_planning(p_driver, p_at, 1) -> 'shifts';
  if v_after is distinct from v_before then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'driver.hours.updated', 'account', p_driver::text, jsonb_build_object('before', v_before, 'after', v_after));
  end if;
end $$;

revoke execute on function core.own_driver(), core.history_months(uuid, timestamptz), core.driver_history(date, timestamptz), core.zone_label(uuid),
  core.driver_history_day(date, timestamptz), core.driver_planning_days(uuid, timestamptz, integer, boolean), core.own_planning(timestamptz, integer),
  core.driver_planning(uuid, timestamptz, integer), core.set_unavailable_days(date[], timestamptz, integer),
  core.set_driver_shifts(uuid, jsonb, timestamptz) from public;
grant execute on function core.driver_history(date, timestamptz), core.driver_history_day(date, timestamptz), core.own_planning(timestamptz, integer),
  core.driver_planning(uuid, timestamptz, integer), core.set_unavailable_days(date[], timestamptz, integer),
  core.set_driver_shifts(uuid, jsonb, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
