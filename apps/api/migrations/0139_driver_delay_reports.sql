-- XB3 (BO-17, DR32, T31): the drivers report and the delays report of screen A29.
--
-- * Definers for the reason of 0096: management and the accountant produce reports (DR32) but do not read orders or missions under RLS. Each
--   checks the caller itself (42501 = 403) and returns counts and names only. EXECUTE: `fastgo_app` only.
-- * One statement each, so one snapshot. The days are Tunis days, both included; nothing after `p_at` counts.
-- * "Late" is `core.promised_at` (0086), as everywhere else. No new grant: the owner `fastgo_order_writer` already reads every column used.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The three reads by period below.
create index missions_finished on core.missions (finished_at) where status = 'finished';
create index status_events_picked_up on core.status_events (occurred_at) where subject_type = 'order' and to_status = 'picked_up';
create index orders_delivery_slot_end on core.orders (delivery_slot_end) where service = 'scheduled';

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- what drivers did: one definition for A13 and for the report --------------------------------------------------------------------------
-- The rule of core.driver_performance (0119), moved here unchanged: one row per mission finished with a result dated from `p_from` to `p_to`,
-- both included, of one driver or of all (null).
--   * a pickup with no end reason (success) or `pickupFailed` (failure), dated by its end;
--   * a delivery with no end reason where the driver handed over or failed at least one parcel, or one was lost on the road with them; success
--     when at least one is handed over, none failed and none was lost. It is dated by these events, never by `finished_at`: staff may close it
--     days later (core.close_empty_delivery, 0097), so `finished_at` has no upper limit here.
-- `due_at` is the promised time of a successful delivery, null when there is none; `handed_at` its last hand-over. Internal.
create function core.mission_results(p_driver uuid, p_from timestamptz, p_to timestamptz)
  returns table (driver_id uuid, order_id uuid, kind text, ok boolean, due_at timestamptz, handed_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with done as (
    select m.id, m.driver_id, m.order_id, m.kind, m.end_reason, m.accepted_at, m.finished_at
      from core.missions m
     where m.status = 'finished' and m.driver_id is not null and (p_driver is null or m.driver_id = p_driver)
       and m.finished_at >= p_from
       and (m.end_reason is null or (m.kind = 'pickup' and m.end_reason = 'pickupFailed'))
  ), deliveries as (
    select d.driver_id, d.order_id, h.handed, h.last_at as handed_at,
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
  select d.driver_id, d.order_id, d.kind, d.end_reason is null, null::timestamptz, null::timestamptz
    from done d where d.kind = 'pickup' and d.finished_at <= p_to
  union all
  -- No hand-over, failure or loss: `result_at` is null, so the row is left out.
  select v.driver_id, v.order_id, 'delivery', v.ok,
         case when v.ok then core.promised_at(o.service,
           (select min(e.occurred_at) from core.status_events e
             where e.order_id = v.order_id and e.subject_type = 'order' and e.to_status = 'picked_up'),
           o.delivery_slot_end) end,
         v.handed_at
    from deliveries v join core.orders o on o.id = v.order_id
   where v.result_at >= p_from and v.result_at <= p_to
$$;
revoke execute on function core.mission_results(uuid, timestamptz, timestamptz) from public;

-- 0119's function with its two CTEs replaced by core.mission_results. The checks and the answer do not change; `create or replace` keeps the
-- owner and the grants.
create or replace function core.driver_performance(p_driver uuid, p_at timestamptz, p_days integer) returns jsonb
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

  select jsonb_build_object(
           'driver_id', p_driver, 'from', to_char(v_from, 'YYYY-MM-DD'), 'to', to_char(v_to, 'YYYY-MM-DD'),
           'missions', count(*), 'succeeded', count(*) filter (where r.ok),
           'deliveries_timed', count(r.due_at), 'deliveries_on_time', count(*) filter (where r.handed_at <= r.due_at))
    into v_result
    from core.mission_results(p_driver, v_from::timestamp at time zone c_tz, p_at) r;
  return v_result;
end $$;

-- ---- the drivers report -------------------------------------------------------------------------------------------------------------------
-- Every driver with at least one result in the period. The name is the account's: none after it is closed. `has_page`: screen A13 finds them.
create function core.drivers_report(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = '22023';
  end if;

  with r as (
    select m.driver_id, m.ok, m.kind, m.due_at, m.handed_at,
           m.kind = 'delivery' and exists (select 1 from core.tickets t where t.order_id = m.order_id and t.category <> 'contact') as claimed
      from core.mission_results(null, p_from::timestamp at time zone c_tz,
             -- The last microsecond of the last day: the period is half open, the function takes both ends.
             least(((p_to + 1)::timestamp at time zone c_tz) - interval '1 microsecond', p_at)) m
  ), figures as (
    -- One row per driver, and the total with a null driver.
    select r.driver_id,
           jsonb_build_object(
             'missions', count(*), 'succeeded', count(*) filter (where r.ok),
             'deliveries', count(*) filter (where r.kind = 'delivery'),
             'deliveries_timed', count(r.due_at), 'deliveries_on_time', count(*) filter (where r.handed_at <= r.due_at),
             'deliveries_claimed', count(*) filter (where r.claimed)) as counts,
           count(*) as n
      from r group by grouping sets ((r.driver_id), ())
  )
  select jsonb_build_object(
           'total', (select f.counts from figures f where f.driver_id is null),
           'by_driver', coalesce((select jsonb_agg(jsonb_build_object('driver_id', f.driver_id, 'name', a.full_name,
                                                                      'has_page', core.driver_listed(f.driver_id)) || f.counts
                                                   order by f.n desc, a.full_name nulls last, f.driver_id)
                                    from figures f left join core.accounts a on a.id = f.driver_id
                                   where f.driver_id is not null), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

-- ---- the delays report --------------------------------------------------------------------------------------------------------------------
-- The orders whose promised time falls in the period and has passed. A promise that ends at midnight belongs to the day it closes, so the
-- bounds are open at the start and closed at the end. Each order is one of:
--   * awaited: a parcel can still reach the recipient;
--   * on time or late: no such parcel is left and one was handed over, by the last hand-over;
--   * left out: canceled, or nothing was or will be handed over (returned, lost). That is a failure, not a delay.
-- An Express or Standard order not picked up yet has no promised time.
create function core.delays_report(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  -- The longest promise the settings accept is 30 days (0086: 720 hours, 30 days). One more day for the midnight.
  c_longest constant interval := interval '31 days';
  v_after timestamptz := p_from::timestamp at time zone c_tz;
  v_until timestamptz := least((p_to + 1)::timestamp at time zone c_tz, p_at);
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = '22023';
  end if;

  with candidates as (
    select e.order_id as id from core.status_events e
     where e.subject_type = 'order' and e.to_status = 'picked_up' and e.occurred_at > v_after - c_longest and e.occurred_at <= v_until
    union
    select o.id from core.orders o where o.service = 'scheduled' and o.delivery_slot_end > v_after and o.delivery_slot_end <= v_until
  ), promised as materialized (
    select o.id, o.service, o.arrival_zone_id as zone_id,
           core.promised_at(o.service,
             (select min(e.occurred_at) from core.status_events e
               where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up'),
             o.delivery_slot_end) as due_at
      from candidates c join core.orders o on o.id = c.id
     where o.status <> 'canceled'
  ), judged as (
    select p.service, p.zone_id,
           case when exists (select 1 from core.parcels x where x.order_id = p.id
                                and x.status in ('to_collect', 'taken', 'at_depot', 'in_transit', 'delivery_failed')) then 'awaited'
                when h.last_at <= p.due_at then 'on_time'
                when h.last_at > p.due_at then 'late' end as result
      from promised p
     cross join lateral (select max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = p.id and e.subject_type = 'parcel' and e.to_status = 'handed_over') h
     where p.due_at > v_after and p.due_at <= v_until
  ), figures as (
    -- The total, the offers and the zones in one pass: `grouping` tells the three apart, as a zone can be null.
    select j.service, j.zone_id, grouping(j.service) as no_service, grouping(j.zone_id) as no_zone, count(*) as n,
           jsonb_build_object('orders', count(*), 'on_time', count(*) filter (where j.result = 'on_time'),
                              'late', count(*) filter (where j.result = 'late'), 'awaited', count(*) filter (where j.result = 'awaited')) as counts
      from judged j where j.result is not null
     group by grouping sets ((j.service), (j.zone_id), ())
  )
  select jsonb_build_object(
           'total', (select f.counts from figures f where f.no_service = 1 and f.no_zone = 1),
           'by_service', coalesce((select jsonb_agg(jsonb_build_object('service', f.service) || f.counts)
                                     from figures f where f.no_service = 0), '[]'::jsonb),
           'by_zone', coalesce((select jsonb_agg(jsonb_build_object('zone_id', f.zone_id, 'name', z.name, 'name_ar', z.name_ar, 'name_en', z.name_en)
                                                   || f.counts
                                                 order by f.n desc, z.name nulls last, f.zone_id)
                                  from figures f left join core.zones z on z.id = f.zone_id where f.no_zone = 0), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

revoke execute on function core.drivers_report(date, date, timestamptz) from public;
revoke execute on function core.delays_report(date, date, timestamptz) from public;
grant execute on function core.drivers_report(date, date, timestamptz) to fastgo_app;
grant execute on function core.delays_report(date, date, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
