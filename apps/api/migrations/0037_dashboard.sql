-- GH-26 (26d, BO-01, DR01): the back-office dashboard. Numbered 0037 (0034 and 0035 are taken by open PRs).
--
-- * Why a definer: under `fastgo_app` the policy `core.staff_reads_orders()` leaves out the management role, which DR01 allows to see the
--   dashboard (Helmi, 15 Dec). One function owned by the NOLOGIN `fastgo_order_writer` (as 0028) reads the counts. It returns aggregates and the
--   few fields of the orders at risk (tracking number, service, status, promised time, driver name): no address, phone or amount.
-- * It checks the caller itself (`core.app_role()`, set by the API from the session): the six roles of DR01, anything else is 42501 (the API
--   answers 403 first; this is the last line). EXECUTE: `fastgo_app` only. `SET search_path` pinned, as every definer.
-- * The time is the API clock (`p_at`, RV-08). Tunis day bounds are computed here, in SQL (Africa/Tunis, no DST: a day is a calendar day).
-- * Promised time ("late", Helmi 15 Dec, card A): Express = first `picked_up` order event + 12 h; Standard = the next Tunis midnight after that
--   event; Programmée = `delivery_slot_end` (null = no promise). Express and Standard have none before pickup. Derived here, not stored.
-- * Rights added to the owner: the name of the driver (`accounts.full_name`) and `status_events.to_status`, both by column. The tables and
--   policies of `order_writer_select` (0011, 0012) already exist.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (full_name) on core.accounts to fastgo_order_writer;
grant select (to_status) on core.status_events to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.dashboard(p_period text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  c_open constant text[] := array['received', 'confirmed', 'assigned', 'picked_up', 'in_transit', 'pickup_failed'];
  v_local timestamp := p_at at time zone c_tz;               -- the Tunis wall clock now
  v_midnight timestamp := date_trunc('day', v_local);         -- Tunis midnight today (local)
  v_start_local timestamp;
  v_start timestamptz;
  v_prev_start timestamptz;
  v_prev_end timestamptz;
  v_counts jsonb;
  v_created int;
  v_prev int;
  v_by_hour jsonb;
  v_drivers jsonb;
  v_unassigned jsonb;
  v_incidents int;
  v_late int;
  v_open int;
  v_at_risk jsonb;
begin
  if core.app_role() is null
     or core.app_role() not in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_period is null or p_period not in ('today', '7d', '30d') or p_at is null then
    raise exception 'p_period (today, 7d, 30d) and p_at are required' using errcode = '22023';
  end if;

  v_start_local := case p_period when 'today' then v_midnight
                                 when '7d' then v_midnight - interval '6 days'
                                 else v_midnight - interval '29 days' end;
  v_start := v_start_local at time zone c_tz;
  if p_period = 'today' then
    -- the same weekday last week, from Tunis midnight to the same clock time
    v_prev_start := (v_midnight - interval '7 days') at time zone c_tz;
    v_prev_end := (v_local - interval '7 days') at time zone c_tz;
  else
    v_prev_start := v_start - (p_at - v_start);
    v_prev_end := v_start;
  end if;

  -- counts.orders_created
  select count(*) filter (where created_at >= v_start and created_at < p_at),
         count(*) filter (where created_at >= v_prev_start and created_at < v_prev_end)
    into v_created, v_prev
    from core.orders
   where created_at >= least(v_start, v_prev_start) and created_at < p_at;

  -- The open orders with their promised time, in one pass: `late`, `in_progress`, the unassigned ones and the orders at risk share it.
  with dash_open as (
    select o.id, o.tracking_number, o.service, o.status, o.created_at,
           case o.service
             when 'express' then pk.at + interval '12 hours'
             when 'standard' then ((date_trunc('day', pk.at at time zone c_tz) + interval '1 day') at time zone c_tz)
             else o.delivery_slot_end
           end as promise,
           not exists (select 1 from core.missions m
                        where m.order_id = o.id and m.kind = 'pickup'
                          and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as no_pickup_mission
      from core.orders o
      left join lateral (select min(e.occurred_at) as at from core.status_events e
                          where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
     where o.status = any (c_open)
  ), unassigned as (
    -- `since` = the last `confirmed` event. The fallback to `created_at` is not in the contract: an order that is `confirmed` with no such
    -- event (rows written before status events were kept, or by hand) would otherwise have no wait time and `min(since)` would ignore it.
    select d.id, coalesce((select max(e.occurred_at) from core.status_events e
                            where e.order_id = d.id and e.subject_type = 'order' and e.to_status = 'confirmed'), d.created_at) as since
      from dash_open d where d.status = 'confirmed' and d.no_pickup_mission
  )
  select (select count(*) from dash_open where promise < p_at),
         (select count(*) from dash_open),
         jsonb_build_object(
           'count', (select count(*) from unassigned),
           'oldest_waiting_since', (select to_char(min(since) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from unassigned)),
         coalesce((select jsonb_agg(r.j order by r.promise nulls last, r.created_at, r.id)
                     from (select d.id, d.created_at, d.promise,
                                  jsonb_build_object(
                                    'order_id', d.id,
                                    'tracking_number', d.tracking_number,
                                    'service', d.service,
                                    'status', d.status,
                                    'eta_at', case when d.promise is null then null else
                                      to_char(d.promise at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,
                                    'minutes_left', case when d.promise is null then null else
                                      floor(extract(epoch from (d.promise - p_at)) / 60)::int end,
                                    'driver_name', (select a.full_name
                                                      from core.missions m join core.accounts a on a.id = m.driver_id
                                                     where m.order_id = d.id and m.kind = 'pickup'
                                                       and (m.status in ('accepted', 'arrived') or (m.status = 'finished' and m.end_reason is null))
                                                     order by m.created_at desc, m.id desc limit 1)
                                  ) as j
                             from dash_open d
                            where d.promise < p_at or (d.status = 'confirmed' and d.no_pickup_mission)
                            order by d.promise nulls last, d.created_at, d.id
                            limit 10) r), '[]'::jsonb)
    into v_late, v_open, v_unassigned, v_at_risk;

  select (select count(*) from core.orders where status = 'pickup_failed')
       + (select count(*) from core.parcels where status = 'delivery_failed')
    into v_incidents;

  select jsonb_build_object(
           'orders_created', jsonb_build_object('current', v_created, 'previous', v_prev),
           'late', v_late,
           'in_progress', v_open,
           'failed_pickups', (select count(*) from core.status_events e
                               where e.subject_type = 'order' and e.to_status = 'pickup_failed'
                                 and e.occurred_at >= v_start and e.occurred_at < p_at),
           'failed_deliveries', (select count(*) from core.status_events e
                                  where e.subject_type = 'parcel' and e.to_status = 'delivery_failed'
                                    and e.occurred_at >= v_start and e.occurred_at < p_at),
           'on_time_delivery', (
             -- the latest delivered / partially_delivered event of each order, in the period, against the promise; no promise = left out
             with fin as (
               select distinct on (e.order_id) e.order_id, e.occurred_at
                 from core.status_events e
                where e.subject_type = 'order' and e.to_status in ('delivered', 'partially_delivered')
                  and e.order_id in (select x.order_id from core.status_events x
                                      where x.subject_type = 'order' and x.to_status in ('delivered', 'partially_delivered')
                                        and x.occurred_at >= v_start and x.occurred_at < p_at)
                order by e.order_id, e.occurred_at desc
             ), prom as (
               select f.occurred_at,
                      case o.service
                        when 'express' then pk.at + interval '12 hours'
                        when 'standard' then ((date_trunc('day', pk.at at time zone c_tz) + interval '1 day') at time zone c_tz)
                        else o.delivery_slot_end
                      end as promise
                 from fin f
                 join core.orders o on o.id = f.order_id
                 left join lateral (select min(e.occurred_at) as at from core.status_events e
                                     where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
                where f.occurred_at >= v_start and f.occurred_at < p_at
             )
             select case when count(promise) = 0 then null
                         else jsonb_build_object('part', count(*) filter (where occurred_at <= promise), 'whole', count(promise)) end
               from prom),
           -- Customer refusals cannot be told apart yet (nothing writes `recipientRefused`): null until P1c.
           'delivery_success', null
         )
    into v_counts;

  -- by_hour (today only): created per Tunis hour, today and the same hour a week earlier; null for an hour that has not started.
  if p_period = 'today' then
    select jsonb_agg(jsonb_build_object(
             'hour', h,
             'current', case when hs > p_at then null else
               (select count(*) from core.orders o where o.created_at >= hs and o.created_at < least(hs + interval '1 hour', p_at)) end,
             'last_week', case when hs > p_at then null else
               (select count(*) from core.orders o where o.created_at >= hs_prev and o.created_at < hs_prev + interval '1 hour') end
           ) order by h)
      into v_by_hour
      from (select h,
                   (v_midnight + h * interval '1 hour') at time zone c_tz as hs,
                   (v_midnight - interval '7 days' + h * interval '1 hour') at time zone c_tz as hs_prev
              from generate_series(0, 23) h) hours;
  end if;

  -- drivers: available and offline wait for the presence-window setting [À FIXER]
  select jsonb_build_object(
           'available', null,
           'on_run', (select count(distinct m.driver_id) from core.missions m
                        join core.accounts a on a.id = m.driver_id and a.role = 'driver' and a.status = 'active'
                       where m.status in ('accepted', 'arrived')),
           'offline', null)
    into v_drivers;

  return jsonb_build_object(
    'period', p_period,
    'period_start', to_char(v_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'period_end', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'generated_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'counts', v_counts,
    'by_hour', v_by_hour,
    'drivers', v_drivers,
    'to_handle', jsonb_build_object(
      'unconfirmed_too_long', null,
      'unassigned', v_unassigned,
      'open_incidents', v_incidents,
      'critical_claims', null),
    'at_risk', v_at_risk);
end $$;

revoke execute on function core.dashboard(text, timestamptz) from public;
grant execute on function core.dashboard(text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
