-- SUI-01, SUI-03, R503: when an order is expected once a delivery failed (web test of 31 Dec, fault 52).
-- `core.promised_at` stays the promise, for the measures (on time, reports). What people read is the window the recipient picked after the
-- latest failure of each parcel. PROVISIONAL (cahier silent): with several parcels, the latest window, when all of them are there; with a
-- failure and no window picked, no time is known: null for the customer, and the promise for staff, who still see the order as late.

-- The parcels that no longer come (going back, returned, lost, canceled) say nothing, nor does one handed over with no window picked.
create function core.expected_at(p_order uuid, p_promise timestamptz) returns timestamptz
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select case when count(*) = 0 then p_promise
              when count(*) = count(v.end_at) then max(v.end_at) end
    from (select c.end_at
            from core.parcels p
            join lateral (select x.id from core.mission_failures x
                           where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
            left join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
           where p.order_id = p_order and p.status not in ('returning', 'returned', 'lost', 'canceled')
             and (p.status <> 'handed_over' or c.end_at is not null)) v
$$;

revoke execute on function core.expected_at(uuid, timestamptz) from public;
grant execute on function core.expected_at(uuid, timestamptz) to fastgo_app, fastgo_public_reader, fastgo_order_writer;
grant create on schema core to fastgo_order_writer;
alter function core.expected_at(uuid, timestamptz) owner to fastgo_order_writer;

-- ---- the dashboard: 0209's body, `late` and the orders at risk on the expected time; the on-time rate keeps the promise -------------------
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.dashboard(p_period text, p_at timestamptz) returns jsonb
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
  v_express integer;
  v_standard integer;
  v_unconfirmed int;
  v_critical int;
begin
  if core.app_role() is null or not core.staff_reads_dashboard() then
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

  -- to_handle.unconfirmed_too_long (R210): the delays of core.run_confirmation_alerts (0093)
  select s.confirm_alert_express_minutes, s.confirm_alert_standard_minutes into v_express, v_standard from core.pricing_settings s;

  -- counts.orders_created
  select count(*) filter (where created_at >= v_start and created_at < p_at),
         count(*) filter (where created_at >= v_prev_start and created_at < v_prev_end)
    into v_created, v_prev
    from core.orders
   where created_at >= least(v_start, v_prev_start) and created_at < p_at;

  -- The open orders with their promised time, in one pass: `late`, `in_progress`, the unassigned ones and the orders at risk share it.
  with dash_open as (
    select o.id, o.tracking_number, o.service, o.status, o.created_at,
           coalesce(core.expected_at(o.id, core.promised_at(o.service, pk.at, o.delivery_slot_end)), core.promised_at(o.service, pk.at, o.delivery_slot_end)) as promise,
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
         -- the same condition as core.run_confirmation_alerts
         (select count(*) from dash_open where status = 'received'
             and created_at <= p_at - make_interval(mins => case when service = 'express' then v_express else v_standard end)),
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
    into v_late, v_open, v_unconfirmed, v_unassigned, v_at_risk;

  select (select count(*) from core.orders where status = 'pickup_failed')
       + (select count(*) from core.parcels where status = 'delivery_failed')
    into v_incidents;

  -- to_handle.critical_claims: the open claims of critical priority, as core.claim_queue('open', priority critical) lists them for this
  -- role: a contact request is left out for a role outside core.claim_handlers().
  select count(*) into v_critical
    from core.tickets t
   where t.status <> 'resolved' and t.priority = 'critical'
     and (core.app_role() = any (core.claim_handlers()) or t.category <> 'contact');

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
                      core.promised_at(o.service, pk.at, o.delivery_slot_end) as promise
                 from fin f
                 join core.orders o on o.id = f.order_id
                 left join lateral (select min(e.occurred_at) as at from core.status_events e
                                     where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
                where f.occurred_at >= v_start and f.occurred_at < p_at
             )
             select case when count(promise) = 0 then null
                         else jsonb_build_object('part', count(*) filter (where occurred_at <= promise), 'whole', count(promise)) end
               from prom),
           'delivery_success', (
             -- the latest final event of each order, in the period; an order whose last delivery failure is the recipient's refusal is left out
             with fin as (
               select distinct on (e.order_id) e.order_id, e.to_status, e.occurred_at
                 from core.status_events e
                where e.subject_type = 'order' and e.to_status in ('delivered', 'partially_delivered', 'returned', 'lost')
                  and e.order_id in (select x.order_id from core.status_events x
                                      where x.subject_type = 'order' and x.to_status in ('delivered', 'partially_delivered', 'returned', 'lost')
                                        and x.occurred_at >= v_start and x.occurred_at < p_at)
                order by e.order_id, e.occurred_at desc
             ), kept as (
               select f.to_status from fin f
                where f.occurred_at >= v_start and f.occurred_at < p_at
                  and coalesce((select x.reason_code from core.status_events x
                                 where x.order_id = f.order_id and x.subject_type = 'parcel' and x.to_status = 'delivery_failed'
                                 order by x.occurred_at desc, x.seq desc limit 1), '') <> 'recipientRefused'
             )
             select case when count(*) = 0 then null
                         else jsonb_build_object('part', count(*) filter (where to_status in ('delivered', 'partially_delivered')),
                                                 'whole', count(*)) end
               from kept)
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

  -- drivers: the presence rule is the dispatch's (core.driver_block_reasons). A driver on a run is `on_run` only.
  select jsonb_build_object(
           'available', count(*) filter (where not d.on_run and not d.reasons && array['offDuty', 'notAvailable', 'positionLost']),
           'on_run', count(*) filter (where d.on_run),
           'offline', count(*) filter (where not d.on_run and d.reasons && array['offDuty', 'notAvailable']))
    into v_drivers
    from (select core.driver_block_reasons(a.id, null, p_at) as reasons,
                 exists (select 1 from core.missions m where m.driver_id = a.id and m.status in ('accepted', 'arrived')) as on_run
            from core.accounts a where a.role = 'driver' and a.status = 'active') d;

  return jsonb_build_object(
    'period', p_period,
    'period_start', to_char(v_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'period_end', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'generated_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'counts', v_counts,
    'by_hour', v_by_hour,
    'drivers', v_drivers,
    'to_handle', jsonb_build_object(
      'unconfirmed_too_long', v_unconfirmed,
      'unassigned', v_unassigned,
      'open_incidents', v_incidents,
      'critical_claims', v_critical),
    'at_risk', v_at_risk);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- public tracking (0051's body) and the recipient link (0166's body), with the expected time --------------------------------------------
grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);

create or replace function core.tracking(p_number text, p_locale text) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'status', o.status,
           'eta_at', (select to_char(core.expected_at(o.id, core.promised_at(o.service, pk.at, o.delivery_slot_end)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'history', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.occurred_at)
                                                 order by e.occurred_at, e.seq)
                                  from core.status_events e
                                 where e.order_id = o.id and e.subject_type = 'order'), '[]'::jsonb),
           'from_city', case p_locale when 'ar' then pz.name_ar when 'en' then pz.name_en else pz.name end,
           'to_city', case p_locale when 'ar' then dz.name_ar when 'en' then dz.name_en else dz.name end,
           'parcel_count', (select count(*) from core.parcels p where p.order_id = o.id and p.status <> 'canceled'),
           'parcel_outcomes', coalesce((select jsonb_agg(p.status order by p.position, p.id) from core.parcels p
                                         where p.order_id = o.id and p.status <> 'canceled'), '[]'::jsonb))
    from core.orders o
    left join core.addresses pa on pa.id = o.pickup_address_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses da on da.id = r.address_id
    left join core.zones pz on pz.id = coalesce(o.departure_zone_id, pa.zone_id)
    left join core.zones dz on dz.id = coalesce(o.arrival_zone_id, da.zone_id)
    left join lateral (select min(e.occurred_at) as at from core.status_events e
                        where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
   where o.tracking_number = p_number
$$;

create or replace function core.recipient_link_view(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'tracking_number', o.tracking_number,
           'status', o.status,
           'eta_at', (select to_char(core.expected_at(o.id, core.promised_at(o.service, pk.at, o.delivery_slot_end)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'history', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.occurred_at)
                                                 order by e.occurred_at, e.seq)
                                  from core.status_events e
                                 where e.order_id = o.id and e.subject_type = 'order'), '[]'::jsonb),
           'locale', rl.locale,
           'sender_name', c.legal_name,
           -- what is STILL to pay at the door: the COD of the parcels not over (not handed over, returning, returned, lost or canceled),
           -- plus the freight when the recipient pays it, the order has not ended (ended_at, set by core.orders_touch) and no mission has
           -- recorded it yet (0166: a partly delivered order)
           'amount_due_millimes',
             coalesce((select sum(p.cod_millimes) from core.parcels p
                        where p.order_id = o.id and p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled')), 0)
             + case when o.freight_payer = 'recipient' and o.ended_at is null and not core.order_freight_recorded(o.id)
                    then o.total_millimes else 0 end,
           'address', coalesce(da.line, ''),
           'landmark', nullif(da.landmark, ''),
           -- the order's delivery instructions, "" when none (the recipient's own text, shown to them)
           'instructions', coalesce(o.delivery_instructions, ''),
           'parcels', coalesce((select jsonb_agg(jsonb_build_object(
                                  'position', p.position,
                                  'status', p.status,
                                  'sealed', case when p.status in ('handed_over', 'returning', 'returned', 'lost', 'canceled') or dc.expires_at <= p_at
                                                 then null else dc.code_sealed end)
                                order by p.position, p.id)
                                  from core.parcels p
                                  left join core.delivery_codes dc on dc.parcel_id = p.id
                                 where p.order_id = o.id and p.status <> 'canceled'), '[]'::jsonb))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
    left join core.companies c on c.id = o.owner_company_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses da on da.id = r.address_id
    left join lateral (select min(e.occurred_at) as at from core.status_events e
                        where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;
