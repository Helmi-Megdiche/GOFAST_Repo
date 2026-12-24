-- XB12 (BO-17, DR32, T31): the report "Réussite et échecs" of screen A29: success rate and failure reasons, by zone and by driver.
--
-- * One rule each, shared with the two reports of 0139, so the three cannot disagree: `core.mission_outcomes` (what a driver did, taken
--   out of `core.mission_results`) and `core.promised_results` (how an order with a promised time ended), taken out of `core.delays_report`.
-- * `core.results_report_missions` and `core.results_report_orders` are definers for the reason of 0096. Each checks the caller itself (42501 =
--   403) and is one statement, so one snapshot. EXECUTE: `fastgo_app` only. No new grant: the owner `fastgo_order_writer` already reads every column used.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- what drivers did ---------------------------------------------------------------------------------------------------------------------
-- The rule of core.mission_results (0139), moved here without the promised time, which costs a read of the settings per row and which the
-- report below does not need. One row per mission finished with a result dated from `p_from` to `p_to`, both included, of one driver or of all
-- (null).
--   * a pickup with no end reason (success) or `pickupFailed` (failure), dated by its end;
--   * a delivery with no end reason where the driver handed over or failed at least one parcel, or one was lost on the road with them; success
--     when at least one is handed over, none failed and none was lost. It is dated by these events, never by `finished_at`: staff may close it
--     days later (core.close_empty_delivery, 0097), so `finished_at` has no upper limit here.
-- `handed_at` is the last hand-over of a delivery. Internal.
create function core.mission_outcomes(p_driver uuid, p_from timestamptz, p_to timestamptz)
  returns table (mission_id uuid, driver_id uuid, order_id uuid, kind text, ok boolean, handed_at timestamptz)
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
  select d.id, d.driver_id, d.order_id, d.kind, d.end_reason is null, null::timestamptz
    from done d where d.kind = 'pickup' and d.finished_at <= p_to
  union all
  -- No hand-over, failure or loss: `result_at` is null, so the row is left out.
  select v.id, v.driver_id, v.order_id, 'delivery', v.ok, v.handed_at
    from deliveries v
   where v.result_at >= p_from and v.result_at <= p_to
$$;
revoke execute on function core.mission_outcomes(uuid, timestamptz, timestamptz) from public;

-- 0139's function reading the rule above; the answer does not change. `create or replace` keeps the owner and the grants. `due_at` is the
-- promised time of a successful delivery, null when there is none.
create or replace function core.mission_results(p_driver uuid, p_from timestamptz, p_to timestamptz)
  returns table (driver_id uuid, order_id uuid, kind text, ok boolean, due_at timestamptz, handed_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select m.driver_id, m.order_id, m.kind, m.ok,
         case when m.kind = 'delivery' and m.ok then core.promised_at(o.service,
           (select min(e.occurred_at) from core.status_events e
             where e.order_id = m.order_id and e.subject_type = 'order' and e.to_status = 'picked_up'),
           o.delivery_slot_end) end,
         m.handed_at
    from core.mission_outcomes(p_driver, p_from, p_to) m join core.orders o on o.id = m.order_id
$$;

-- ---- how the orders with a promised time ended --------------------------------------------------------------------------------------------
-- The rule of core.delays_report (0139), moved here. The orders whose promised time falls after `p_after` and up to `p_until`: a promise that
-- ends at midnight belongs to the day it closes. Canceled orders are left out. Each other order is one of:
--   * awaited: a parcel can still reach the recipient;
--   * on_time or late: no such parcel is left and one was handed over, by the last hand-over;
--   * failed: nothing was or will be handed over, and a parcel is on its way back, returned or lost;
--   * null: only canceled parcels, nothing to deliver. The callers leave it out.
-- An Express or Standard order not picked up yet has no promised time. 31 days: the longest promise the settings accept is 30 days (0086: 720
-- hours, 30 days), and one more day for the midnight. Internal.
create function core.promised_results(p_after timestamptz, p_until timestamptz)
  returns table (order_id uuid, service text, zone_id uuid, result text)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with candidates as (
    select e.order_id as id from core.status_events e
     where e.subject_type = 'order' and e.to_status = 'picked_up' and e.occurred_at > p_after - interval '31 days' and e.occurred_at <= p_until
    union
    select o.id from core.orders o where o.service = 'scheduled' and o.delivery_slot_end > p_after and o.delivery_slot_end <= p_until
  ), promised as materialized (
    select o.id, o.service, o.arrival_zone_id as zone_id,
           core.promised_at(o.service,
             (select min(e.occurred_at) from core.status_events e
               where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up'),
             o.delivery_slot_end) as due_at
      from candidates c join core.orders o on o.id = c.id
     where o.status <> 'canceled'
  )
  select p.id, p.service, p.zone_id,
         case when exists (select 1 from core.parcels x where x.order_id = p.id
                              and x.status in ('to_collect', 'taken', 'at_depot', 'in_transit', 'delivery_failed')) then 'awaited'
              when h.last_at <= p.due_at then 'on_time'
              when h.last_at > p.due_at then 'late'
              when exists (select 1 from core.parcels x where x.order_id = p.id and x.status in ('returning', 'returned', 'lost')) then 'failed'
         end as result
    from promised p
   cross join lateral (select max(e.occurred_at) as last_at from core.status_events e
                        where e.order_id = p.id and e.subject_type = 'parcel' and e.to_status = 'handed_over') h
   where p.due_at > p_after and p.due_at <= p_until
$$;
revoke execute on function core.promised_results(timestamptz, timestamptz) from public;

-- 0139's function reading the rule above; the answer does not change. `create or replace` keeps the owner and the grants.
create or replace function core.delays_report(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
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

  with judged as (
    select p.service, p.zone_id, p.result from core.promised_results(v_after, v_until) p where p.result in ('on_time', 'late', 'awaited')
  ), figures as (
    -- The total, the offers and the zones in one pass: `grouping` tells the three apart, as a zone can be null.
    select j.service, j.zone_id, grouping(j.service) as no_service, grouping(j.zone_id) as no_zone, count(*) as n,
           jsonb_build_object('orders', count(*), 'on_time', count(*) filter (where j.result = 'on_time'),
                              'late', count(*) filter (where j.result = 'late'), 'awaited', count(*) filter (where j.result = 'awaited')) as counts
      from judged j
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

-- ---- the report ---------------------------------------------------------------------------------------------------------------------------
-- Two functions, one per unit, so the API can read them side by side: a year takes seconds in each. `p_at` bounds both.
--
-- Every mission of core.mission_outcomes in the period, by zone (the pickup zone of a pickup, the delivery zone of a delivery) and by driver. A
-- mission that is not a success has ONE reason, so the reasons sum to `failed`: that of its last failed parcel, else `lost` (a parcel lost on
-- the road, no failure declared). A failed pickup always has its reason (0037); `other` if it is ever missing.
create function core.results_report_missions(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_after timestamptz := p_from::timestamp at time zone c_tz;
  v_end timestamptz := (p_to + 1)::timestamp at time zone c_tz;
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = '22023';
  end if;

  with r as (
    select m.driver_id, case when m.kind = 'pickup' then o.departure_zone_id else o.arrival_zone_id end as zone_id, m.ok,
           case when not m.ok then coalesce(
             (select x.reason_code from core.mission_failures x where x.mission_id = m.mission_id order by x.occurred_at desc, x.id desc limit 1),
             case when m.kind = 'delivery' then 'lost' else 'other' end) end as reason
      -- The bounds of core.drivers_report: the last microsecond of the last day, as this function takes both ends.
      from core.mission_outcomes(null, v_after, least(v_end - interval '1 microsecond', p_at)) m
      join core.orders o on o.id = m.order_id
  ), missions as (
    -- The total, the zones and the drivers in one pass: `grouping` tells the three apart, as a zone can be null.
    select r.zone_id, r.driver_id, grouping(r.zone_id) as no_zone, grouping(r.driver_id) as no_driver, count(*) as n,
           jsonb_build_object(
             'missions', count(*), 'succeeded', count(*) filter (where r.ok), 'failed', count(*) filter (where not r.ok),
             'recipient_absent', count(*) filter (where r.reason = 'recipientAbsent'),
             'phone_unreachable', count(*) filter (where r.reason = 'phoneUnreachable'),
             'recipient_refused', count(*) filter (where r.reason = 'recipientRefused'),
             'address_incorrect', count(*) filter (where r.reason = 'addressIncorrect'),
             'other', count(*) filter (where r.reason = 'other'),
             'lost', count(*) filter (where r.reason = 'lost')) as counts
      from r group by grouping sets ((r.zone_id), (r.driver_id), ())
  )
  select jsonb_build_object(
           'total', (select f.counts from missions f where f.no_zone = 1 and f.no_driver = 1),
           'by_zone', coalesce((select jsonb_agg(jsonb_build_object('zone_id', f.zone_id, 'name', z.name, 'name_ar', z.name_ar,
                                                                    'name_en', z.name_en) || f.counts
                                                 order by f.n desc, z.name nulls last, f.zone_id)
                                  from missions f left join core.zones z on z.id = f.zone_id where f.no_zone = 0), '[]'::jsonb),
           'by_driver', coalesce((select jsonb_agg(jsonb_build_object('driver_id', f.driver_id, 'name', a.full_name,
                                                                      'has_page', core.driver_listed(f.driver_id)) || f.counts
                                                   order by f.n desc, a.full_name nulls last, f.driver_id)
                                    from missions f left join core.accounts a on a.id = f.driver_id where f.no_driver = 0), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

-- How the orders whose promised time passed in the period ended, by delivery zone, as in the delays report.
create function core.results_report_orders(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_after timestamptz := p_from::timestamp at time zone c_tz;
  v_end timestamptz := (p_to + 1)::timestamp at time zone c_tz;
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = '22023';
  end if;

  with orders as (
    select p.zone_id, grouping(p.zone_id) as no_zone, count(*) as n,
           jsonb_build_object('orders', count(*), 'delivered', count(*) filter (where p.result in ('on_time', 'late')),
                              'failed', count(*) filter (where p.result = 'failed'), 'awaited', count(*) filter (where p.result = 'awaited')) as counts
      from core.promised_results(v_after, least(v_end, p_at)) p where p.result is not null
     group by grouping sets ((p.zone_id), ())
  )
  select jsonb_build_object(
           'total', (select f.counts from orders f where f.no_zone = 1),
           'by_zone', coalesce((select jsonb_agg(jsonb_build_object('zone_id', f.zone_id, 'name', z.name, 'name_ar', z.name_ar,
                                                                    'name_en', z.name_en) || f.counts
                                                 order by f.n desc, z.name nulls last, f.zone_id)
                                  from orders f left join core.zones z on z.id = f.zone_id where f.no_zone = 0), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

revoke execute on function core.results_report_missions(date, date, timestamptz) from public;
revoke execute on function core.results_report_orders(date, date, timestamptz) from public;
grant execute on function core.results_report_missions(date, date, timestamptz) to fastgo_app;
grant execute on function core.results_report_orders(date, date, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
