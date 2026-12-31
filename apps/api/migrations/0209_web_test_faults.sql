-- Faults of the web test of 31 Dec (fix46).

-- ---- CMD-06: the sender's confirmation SMS -------------------------------------------------------------------------------------------------
-- The phone and the language of the account, read when the SMS leaves (R105). Null (nothing to send) when the account is closed or has no
-- phone, the order is canceled, or the order is neither the account's nor its company's.
create function core.sms_order_payload(p_order uuid, p_account uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', a.phone_e164, 'locale', a.locale, 'tracking_number', o.tracking_number)
    from core.orders o join core.accounts a on a.id = p_account
   where o.id = p_order and o.status <> 'canceled'
     and a.status <> 'closed' and a.phone_e164 is not null
     and (o.owner_account_id = a.id
          or exists (select 1 from core.company_members m
                      where m.account_id = a.id and m.company_id = o.owner_company_id and m.removed_at is null))
$$;

revoke execute on function core.sms_order_payload(uuid, uuid) from public;
grant execute on function core.sms_order_payload(uuid, uuid) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.sms_order_payload(uuid, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- R209, BO-05: every cause that keeps an order waiting (packages/domain `HOLD_REASONS`) -------------------------------------------------
alter table core.orders drop constraint orders_hold_reasons;
alter table core.orders add constraint orders_hold_reasons check (hold_reasons <@ array['latePayment', 'repeatedRefusals', 'phoneUnverified',
  'addressUnpinned', 'amountAboveLimit', 'autoConfirmOff', 'priceMissing']::text[]);

-- ---- PRO-02: a line of an import like an order of the last 24 hours -------------------------------------------------------------------------
alter table core.order_import_lines add column already_ordered text;
-- 0116's definer, with that column (create or replace keeps the owner and the grants).
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
create or replace function core.record_order_import(p_id uuid, p_file_name text, p_dry_run boolean, p_at timestamptz, p_lines jsonb, p_surcharges jsonb,
                                         p_fees jsonb)
  returns void language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_company uuid := core.app_company_id();
begin
  if v_actor is null or v_company is null
     or not exists (select 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'merchant')
     or not exists (select 1 from core.company_members m where m.account_id = v_actor and m.company_id = v_company) then
    raise exception 'forbidden: not a merchant of this company' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as l(order_id uuid)
              where l.order_id is not null
                and not exists (select 1 from core.orders o where o.id = l.order_id and o.owner_company_id = v_company)) then
    raise exception 'forbidden: an order of another company' using errcode = 'insufficient_privilege';
  end if;
  insert into core.order_imports (id, company_id, account_id, file_name, dry_run, created_at, line_count, valid_count, refused_count, total_millimes,
                                  surcharges, retry_fee_millimes, return_fee_millimes, travel_fee_millimes)
  select p_id, v_company, v_actor, p_file_name, p_dry_run, p_at, count(*), count(*) filter (where l.status <> 'refused'),
         count(*) filter (where l.status = 'refused'), coalesce(sum(l.price_millimes), 0), p_surcharges,
         (p_fees->>'retry_fee_millimes')::bigint, (p_fees->>'return_fee_millimes')::bigint, (p_fees->>'travel_fee_millimes')::bigint
    from jsonb_to_recordset(p_lines) as l(status text, price_millimes bigint)
  on conflict (id) do nothing;
  if not found then return; end if;
  insert into core.order_import_lines (import_id, line, status, recipient_name, city, price_millimes, order_id, tracking_number, errors, already_ordered)
  select p_id, l.line, l.status, l.recipient_name, l.city, l.price_millimes, l.order_id, l.tracking_number, l.errors, l.already_ordered
    from jsonb_to_recordset(p_lines) as l(line integer, status text, recipient_name text, city text, price_millimes bigint, order_id uuid,
                                          tracking_number text, errors jsonb, already_ordered text);
end $$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- R207: a surcharge never above its ceiling ---------------------------------------------------------------------------------------------
-- At the request (400 on `value`) and at the approval (409), the asked value is compared with the other one in force; an unset one is not
-- checked. Run inside 0086's definers, so a refusal rolls the whole step back.
create function gestion.surcharge_under_ceiling() returns trigger language plpgsql set search_path = pg_catalog, core, pg_temp as $$
declare
  v_code text := split_part(new.setting, '_', 1);
  v_is_amount boolean := new.setting like '%\_surcharge\_millimes';
  v_other bigint;
begin
  execute format('select %I from core.pricing_settings', v_code || case when v_is_amount then '_ceiling_millimes' else '_surcharge_millimes' end)
    into v_other;
  if (v_is_amount and new.value_after > v_other) or (not v_is_amount and v_other > new.value_after) then
    if tg_op = 'INSERT' then
      raise exception 'amount above the ceiling' using errcode = 'invalid_parameter_value', hint = 'amountAboveCeiling', detail = 'value';
    end if;
    raise exception 'amount above the ceiling' using errcode = '55000', hint = 'amountAboveCeiling';
  end if;
  return new;
end $$;
create trigger setting_changes_surcharge_ceiling before insert on gestion.setting_changes for each row
  when (new.setting ~ '^(night|rain|demand)_(surcharge|ceiling)_millimes$') execute function gestion.surcharge_under_ceiling();
create trigger setting_changes_surcharge_ceiling_approved before update of status on gestion.setting_changes for each row
  when (new.status = 'approved' and new.setting ~ '^(night|rain|demand)_(surcharge|ceiling)_millimes$')
  execute function gestion.surcharge_under_ceiling();

-- Nor switched on above it.
create function core.surcharge_switch_under_ceiling() returns trigger language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  if (new.night_active and not old.night_active and new.night_surcharge_millimes > new.night_ceiling_millimes)
     or (new.rain_active and not old.rain_active and new.rain_surcharge_millimes > new.rain_ceiling_millimes)
     or (new.demand_active and not old.demand_active and new.demand_surcharge_millimes > new.demand_ceiling_millimes) then
    raise exception 'amount above the ceiling' using errcode = 'invalid_parameter_value', hint = 'amountAboveCeiling';
  end if;
  return new;
end $$;
create trigger pricing_settings_surcharge_ceiling before update of night_active, rain_active, demand_active on core.pricing_settings
  for each row execute function core.surcharge_switch_under_ceiling();

-- ---- CMD-02: a saved address keeps its délégation (0014's column grant, one more column) ----------------------------------------------------
grant update (zone_id) on core.addresses to fastgo_app;

-- ---- BO-01: the dashboard counts the available and offline drivers and the delivery success -------------------------------------------------
grant create on schema core to fastgo_order_writer;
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
           core.promised_at(o.service, pk.at, o.delivery_slot_end) as promise,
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

-- ---- ADM5 (DR34): management refuses a role that waits for it ------------------------------------------------------------------------------
alter table gestion.role_changes drop constraint role_changes_status_check;
alter table gestion.role_changes add constraint role_changes_status_check check (status in ('pending', 'approved', 'canceled', 'refused'));

grant create on schema core to fastgo_staff_auth;
select set_config('role', 'fastgo_staff_auth', true);

-- The same people as approve_role_change (0100). Nothing of the account moves: a refused invitation stays closed, a refused change keeps
-- the role held.
create function core.refuse_role_change(p_id uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.staff_actor('management');
  c record;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select r.account_id, r.status, r.requested_by into c from gestion.role_changes r where r.id = p_id;
  if not found then raise exception 'role change not found' using errcode = 'no_data_found'; end if;
  if c.requested_by = v_actor then raise exception 'asked by the approver' using errcode = 'CN001', hint = 'requestedBySelf'; end if;
  if c.account_id = v_actor then raise exception 'about the approver' using errcode = 'CN001', hint = 'ownAccount'; end if;
  if c.status <> 'pending' then raise exception 'not pending' using errcode = '55000', hint = 'notPending'; end if;
  v_before := core.staff_snapshot(c.account_id);
  update gestion.role_changes set status = 'refused' where id = p_id;
  perform core.staff_audit(v_actor, 'roleChange.refused', c.account_id,
    jsonb_build_object('change_id', p_id, 'requested_by', c.requested_by, 'before', v_before, 'after', core.staff_snapshot(c.account_id)));
end $$;
revoke execute on function core.refuse_role_change(uuid, timestamptz) from public;
grant execute on function core.refuse_role_change(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_staff_auth;
