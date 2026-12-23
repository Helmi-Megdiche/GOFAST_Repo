-- Slice RB4 (BO-11, DR19, DR27, screen A13): the driver page. Numbered 0119.
--
-- * `core.driver_profiles.licence_until`: the last day of the driving licence, typed by staff. It never blocks an assignment (R302 names
--   the insurance and the inspection only): `core.driver_block_reasons` does not read it.
-- * The drivers list gains the licence and the papers to renew. `core.driver_renewals_total` counts over the rows of the list itself, so
--   the total and the rows cannot disagree (RV-15).
-- * `core.driver_performance` (owner `fastgo_order_writer`) and `gestion.driver_cash` (owner `fastgo_cash_writer`): the figures of one
--   driver. Each checks the STORED role of the caller (RV-19). The cash rules are those of 0035, only called here.
-- * PROVISIONAL (cahier silent): the definitions of "performance", and the 30 days (given by the API).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_order_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the writer roles: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the licence --------------------------------------------------------------------------------------------------------------------------
-- The app's rights are those of the table (core.protect, 0044); the read-only login has none on this table.
alter table core.driver_profiles add column licence_until date;
grant select (licence_until) on core.driver_profiles to fastgo_driver_writer;

-- ---- what the two other writers lack ------------------------------------------------------------------------------------------------------
grant select (finished_at) on core.missions to fastgo_order_writer;

-- ---- the list and the renewals ------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The papers of one driver to renew: ended, or ending within `p_soon` days of `p_today`; the soonest end first, then licence, insurance,
-- inspection. No date, no renewal. Internal: only driver_list_rows calls it.
create function core.driver_paper_renewals(p_licence date, p_insurance date, p_inspection date, p_today date, p_soon integer) returns jsonb
  language sql immutable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object('paper', x.paper, 'until', to_char(x.day, 'YYYY-MM-DD'), 'days_left', x.day - p_today)
                            order by x.day, x.rank), '[]'::jsonb)
    from (values (1, 'licence', p_licence), (2, 'insurance', p_insurance), (3, 'inspection', p_inspection)) x (rank, paper, day)
   where x.day - p_today <= p_soon
$$;

drop function core.driver_list_rows(uuid, text, uuid, integer, timestamptz);
create function core.driver_list_rows(p_id uuid, p_after_name text, p_after_id uuid, p_limit integer, p_at timestamptz, p_soon integer)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text,
                 vehicle_kind text, zones uuid[], insurance_until text, inspection_until text, insurance text, inspection text,
                 phone_registration_until timestamptz, licence_until text, licence text, renewals jsonb)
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
           p.vehicle_kind,
           coalesce((select array_agg(z.zone_id order by z.zone_id) from core.driver_zones z where z.driver_id = a.id), '{}'::uuid[]),
           to_char(p.insurance_until, 'YYYY-MM-DD'), to_char(p.inspection_until, 'YYYY-MM-DD'),
           case when p.insurance_until is null then 'missing' when p.insurance_until < v_today then 'expired' else 'ok' end,
           case when p.inspection_until is null then 'missing' when p.inspection_until < v_today then 'expired' else 'ok' end,
           -- no phone in use (dv.id is null) and not past its end, else null
           case when dv.id is null and r.expires_at > p_at then r.expires_at end,
           to_char(p.licence_until, 'YYYY-MM-DD'),
           case when p.licence_until is null then 'missing' when p.licence_until < v_today then 'expired' else 'ok' end,
           core.driver_paper_renewals(p.licence_until, p.insurance_until, p.inspection_until, v_today, p_soon)
      from core.accounts a
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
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

-- The papers to renew over EVERY row of the list (not one page). driver_list_rows checks the caller.
create function core.driver_renewals_total(p_soon integer, p_at timestamptz) returns integer
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(sum(jsonb_array_length(r.renewals)), 0)::integer
    from core.driver_list_rows(null, null, null, 2147483647, p_at, p_soon) r
$$;

-- Is this a driver of the list (the condition of driver_list_rows)? For the two reads below, whose owners do not see every account: the
-- cash writer sees only the people a cash session names, and a driver who holds nothing has none. Internal: no login may call it.
create function core.driver_listed(p_driver uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.accounts a
                  where a.id = p_driver and a.role = 'driver' and a.status = 'active' and a.phone_e164 is not null)
$$;

revoke execute on function core.driver_listed(uuid) from public;
grant execute on function core.driver_listed(uuid) to fastgo_order_writer, fastgo_cash_writer;
revoke execute on function core.driver_paper_renewals(date, date, date, date, integer) from public;
revoke execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer) from public;
revoke execute on function core.driver_renewals_total(integer, timestamptz) from public;
grant execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer) to fastgo_app;
grant execute on function core.driver_renewals_total(integer, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- what a driver did ----------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The last `p_days` Tunis days, today included, up to `p_at`. Counts only the missions the driver finished with a result:
--   * a pickup with no end reason (success) or `pickupFailed` (failure);
--   * a delivery with no end reason where the driver handed over or failed at least one parcel, or one was lost on the road with them (a staff
--     close before any of these has no result): success when at least one is handed over, none failed and none was lost. The hand-over is
--     the driver's own `handed_over` event inside the mission (every proof path writes it, the latest in 0115).
-- A delivery is dated by these events, never by `finished_at`: staff may close it days later (core.close_empty_delivery, 0097).
-- The promised time is `core.promised_at`, as everywhere else.
create function core.driver_performance(p_driver uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_to date;
  v_from date;
  v_result jsonb;
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'logistics', 'admin')) then
    raise exception 'forbidden: not a reader of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if p_driver is null or p_at is null or p_days is null or p_days < 1 then
    raise exception 'p_driver, p_at and p_days are required' using errcode = 'invalid_parameter_value';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  v_to := (p_at at time zone c_tz)::date;
  v_from := v_to - (p_days - 1);

  with done as (
    select m.id, m.order_id, m.kind, m.end_reason, m.accepted_at, m.finished_at
      from core.missions m
     where m.driver_id = p_driver and m.status = 'finished'
       and m.finished_at >= (v_from::timestamp at time zone c_tz) and m.finished_at <= p_at
       and (m.end_reason is null or (m.kind = 'pickup' and m.end_reason = 'pickupFailed'))
  ), deliveries as (
    select d.order_id, h.handed, h.last_at as handed_at, f.failed, l.lost,
           greatest(h.last_at, f.last_at, l.last_at) as result_at
      from done d
     cross join lateral (select count(*) as handed, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.to_status = 'handed_over' and e.actor_id = p_driver
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) h
     cross join lateral (select count(*) as failed, max(x.occurred_at) as last_at from core.mission_failures x where x.mission_id = d.id) f
     cross join lateral (select count(*) as lost, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.from_status = 'in_transit' and e.to_status = 'lost'
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) l
     where d.kind = 'delivery'
  ), results as (
    select (d.end_reason is null) as ok, null::timestamptz as due, d.finished_at as done_at from done d where d.kind = 'pickup'
    union all
    select (v.handed > 0 and v.failed = 0 and v.lost = 0),
           case when v.handed > 0 and v.failed = 0 and v.lost = 0 then core.promised_at(o.service,
             (select min(e.occurred_at) from core.status_events e
               where e.order_id = v.order_id and e.subject_type = 'order' and e.to_status = 'picked_up'),
             o.delivery_slot_end) end,
           v.handed_at
      from deliveries v join core.orders o on o.id = v.order_id
     where v.handed + v.failed + v.lost > 0 and v.result_at >= (v_from::timestamp at time zone c_tz)
  )
  select jsonb_build_object(
           'driver_id', p_driver, 'from', to_char(v_from, 'YYYY-MM-DD'), 'to', to_char(v_to, 'YYYY-MM-DD'),
           'missions', count(*), 'succeeded', count(*) filter (where r.ok),
           'deliveries_timed', count(r.due), 'deliveries_on_time', count(*) filter (where r.done_at <= r.due))
    into v_result
    from results r;
  return v_result;
end $$;

revoke execute on function core.driver_performance(uuid, timestamptz, integer) from public;
grant execute on function core.driver_performance(uuid, timestamptz, integer) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the cash a driver holds ----------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- DR27. The held amounts, the ceilings and the due time are the functions of 0035, the cash of the missions already given that of 0118. A gap is `counted - expected` of a session counted in the
-- last `p_days` Tunis days; missing and extra money are summed apart, never netted (R703).
create function gestion.driver_cash(p_driver uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_cutoff integer;
  v_oldest timestamptz;
  v_due timestamptz;
  v_gaps jsonb;
  -- gestion.cash_committed leaves one mission out. No order has this id: nothing is left out. NULL would leave everything out (RV-23).
  c_none constant uuid := '00000000-0000-0000-0000-000000000000';
begin
  if not gestion.cash_reads(gestion.cash_actor()) then
    raise exception 'forbidden: this role does not read cash' using errcode = 'insufficient_privilege';
  end if;
  if p_driver is null or p_at is null or p_days is null or p_days < 1 then
    raise exception 'p_driver, p_at and p_days are required' using errcode = 'invalid_parameter_value';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  v_due := case when v_oldest is null then null else gestion.cash_due_at(v_oldest, v_cutoff) end;
  select jsonb_build_object(
           'sessions', count(*),
           'missing_millimes', coalesce(-sum(g.gap) filter (where g.gap < 0), 0),
           'extra_millimes', coalesce(sum(g.gap) filter (where g.gap > 0), 0))
    into v_gaps
    from (select s.counted_millimes - s.expected_at_count_millimes as gap
            from gestion.cash_sessions s
           where s.driver_id = p_driver
             and s.counted_at >= (((p_at at time zone c_tz)::date - (p_days - 1))::timestamp at time zone c_tz)
             and s.counted_at <= p_at) g
   where g.gap <> 0;
  return jsonb_build_object(
    'driver_id', p_driver,
    'ceilings', jsonb_build_object('b2b', gestion.cash_ceiling_json(p_driver, 'b2b'), 'b2c', gestion.cash_ceiling_json(p_driver, 'b2c')),
    'committed', jsonb_build_object('b2b_millimes', gestion.cash_committed(p_driver, 'b2b', c_none, '', p_at),
                                    'b2c_millimes', gestion.cash_committed(p_driver, 'b2c', c_none, '', p_at)),
    'handover_due_at', gestion.cash_ts(v_due),
    'late', v_due is not null and p_at >= v_due,
    'gaps', v_gaps);
end $$;

revoke execute on function gestion.driver_cash(uuid, timestamptz, integer) from public;
grant execute on function gestion.driver_cash(uuid, timestamptz, integer) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;
