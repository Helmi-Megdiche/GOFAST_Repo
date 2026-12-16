-- GH-296 (LIV-03, BO-06, R303, T42): the offer timeout. An offer that nobody answers expires, the order is offered to the next driver, and
-- the logistics manager is alerted after a number of refusals of one order (slice 5). Numbered 0048: main's highest is 0047
-- (GH-230, delivery proofs), whose alert kinds are kept in (2).
--
-- Parts: (1) the settings, (2) the alert kind, (3) what the definers read and write, (4) the internal functions (the ranking of the drivers
-- and the cash check without a signed-in person, the alert of an order), (5) `assign_mission` with the end of the offer, (6) the worker job,
-- (7) execute rights and ownership.
--
-- G-32 (the delay of an offer, 120 s) and G-39 (the alert after 3 refusals, the column of 0046) are Helmi's PROVISIONAL values, admin-editable.
-- The worker has no signed-in person: it never calls a function guarded by `dispatch_actor` or `cash_blocked_caller`. What it needs is split
-- into internal functions (no EXECUTE for `fastgo_app`), and the guarded ones call them.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- (1) the settings ------------------------------------------------------------------------------------------------------------------
-- G-32 (R303): an offer made through the app ends this many seconds after it was made. PROVISIONAL (120), nullable: NULL = no limit, an offer
-- never expires (as before this migration).
alter table core.pricing_settings
  add column mission_offer_seconds integer default 120,
  add constraint pricing_settings_mission_offer_seconds check (mission_offer_seconds is null or mission_offer_seconds > 0);

-- ---- (2) the alert kind ------------------------------------------------------------------------------------------------------------------
-- 0035 said the migrations that write the alerts of R303 extend the list.
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals'));

-- Step a of the worker job reads the pickup offers that are still open and have an end: a small partial index.
create index missions_pickup_offer_end on core.missions (expires_at)
  where kind = 'pickup' and status = 'proposed' and end_reason is null;

-- ---- (3) what the definers (fastgo_order_writer) read and write -----------------------------------------------------------------------
grant select (mission_offer_seconds) on core.pricing_settings to fastgo_order_writer;
grant select (expires_at) on core.missions to fastgo_order_writer;
grant insert (expires_at) on core.missions to fastgo_order_writer;

-- ---- (4) the internal functions ------------------------------------------------------------------------------------------------------
-- The ranking of GET /v1/dispatch/drivers, with no person asking: every active driver judged for one order at p_at (R302, R305), ranked:
-- eligible first (no blocking reason, the ones of the app included), then free before busy, then the fewest active missions, then the name,
-- then the id. It checks nothing about the order (the caller does). Internal: the app has no EXECUTE.
create function core.dispatch_ranked(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  return query
  with d as (
    select a.id as driver_id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone,
           coalesce(u.on_duty, false) as on_duty, dv.last_seen_at, dv.platform as device_platform,
           (select count(*)::integer from core.missions m
             where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as active_missions,
           p.vehicle_kind, u.position_at,
           core.driver_block_reasons(a.id, p_order, p_at) as blocking
      from core.accounts a
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
      left join lateral (select x.last_seen_at, x.platform from core.driver_devices x
                          where x.driver_id = a.id and x.removed_at is null
                          order by x.last_seen_at desc nulls last, x.id limit 1) dv on true
     where a.role = 'driver' and a.status = 'active')
  select d.driver_id, d.name, d.phone, d.on_duty, d.last_seen_at, d.device_platform, d.active_missions, d.vehicle_kind, d.position_at,
         case when d.on_duty then array['onDuty', case when d.active_missions > 0 then 'busy' else 'free' end] else '{}'::text[] end || d.blocking,
         cardinality(d.blocking) = 0
    from d
   order by (cardinality(d.blocking) = 0) desc, (d.active_missions > 0), d.active_missions, d.name, d.driver_id;
end $$;

-- R304 with no person asking: `gestion.cash_blocked(driver, mission, at)` of 0035, without the check of the caller (`cash_blocked_caller`),
-- which needs a signed-in account. The worker has none. 0035's function now calls this one after its check, so the rule is written once.
create function gestion.cash_blocked_system(p_driver uuid, p_mission uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_b2b boolean;
  v_segment text;
  v_to_collect bigint;
  v_cutoff integer;
  v_oldest timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select o.owner_company_id is not null into v_b2b from core.missions m join core.orders o on o.id = m.order_id where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  v_segment := case when v_b2b then 'b2b' else 'b2c' end;
  select coalesce(sum(l.amount), 0) into v_to_collect from core.mission_cash_lines(p_mission, false) l;
  if v_to_collect <= 0 then return null; end if;
  perform gestion.cash_lock_driver_shared(p_driver);
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  if v_oldest is not null and p_at >= gestion.cash_due_at(v_oldest, v_cutoff) then return 'cashNotRemitted'; end if;
  if gestion.cash_held(p_driver, v_segment) + v_to_collect > gestion.cash_ceiling(v_segment) then return 'cashCeiling'; end if;
  return null;
end $$;

-- One alert of an order per dedupe key (`gestion.cash_alert` of 0035 is the alert of a cash session): a second one is ignored. Returns whether
-- a row was written. A definer owned by the cash writer, which holds the INSERT right on the alerts; the order writer only executes it.
create function gestion.order_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  -- the only alert of an order this slice writes: refuse any other kind (the executor is a definer with INSERT rights on the alerts)
  if p_kind is distinct from 'missionRefusals' then
    raise exception 'order_alert: kind refused: %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
  values (p_kind, p_rule, p_role, 'order', p_order::text, p_details, p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

revoke execute on function core.dispatch_ranked(uuid, timestamptz) from public;
revoke execute on function gestion.cash_blocked_system(uuid, uuid, timestamptz) from public;
revoke execute on function gestion.order_alert(text, text, text, uuid, jsonb, text, timestamptz) from public;
grant execute on function gestion.cash_blocked_system(uuid, uuid, timestamptz) to fastgo_order_writer;
grant execute on function gestion.order_alert(text, text, text, uuid, jsonb, text, timestamptz) to fastgo_order_writer;

-- The owners come first: the replacements below are made by them.
grant create on schema core to fastgo_order_writer;
alter function core.dispatch_ranked(uuid, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
grant create on schema gestion to fastgo_cash_writer;
alter function gestion.cash_blocked_system(uuid, uuid, timestamptz) owner to fastgo_cash_writer;
alter function gestion.order_alert(text, text, text, uuid, jsonb, text, timestamptz) owner to fastgo_cash_writer;

-- 0035's cash_blocked(driver, mission, at): its check of the caller, then the rule (now in cash_blocked_system). Replaced by its owner.
select set_config('role', 'fastgo_cash_writer', true);
create or replace function gestion.cash_blocked(p_driver uuid, p_mission uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  perform gestion.cash_blocked_caller(p_driver);
  return gestion.cash_blocked_system(p_driver, p_mission, p_at);
end $$;
select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- the drivers list and the assignment, replaced by their owner -------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- 0046's list: the checks of the route, then the shared ranking.
create or replace function core.dispatch_drivers(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select o.status into v_status from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.missions m
   where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'order already has an active pickup mission' using errcode = '55000', hint = 'alreadyAssigned'; end if;
  if v_status <> 'confirmed' then raise exception 'order is not assignable' using errcode = '55000', hint = 'notAssignable'; end if;
  return query select * from core.dispatch_ranked(p_order, p_at);
end $$;

-- assign_mission of 0046, plus R303 (G-32): an offer made through the app ends `mission_offer_seconds` after it was made (NULL setting: no end),
-- and the end is answered. A phone assignment has no end (the driver accepted on the phone).
create or replace function core.assign_mission(p_order uuid, p_driver uuid, p_order_status text, p_via text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_at timestamptz;
  v_mission uuid;
  v_reasons text[];
  v_cash text;
  v_mission_status text;
  v_seconds integer;
  v_expires timestamptz;
begin
  if p_via is null or p_via not in ('app', 'phone') then
    raise exception 'via refused: %', p_via using errcode = 'invalid_parameter_value';
  end if;
  perform core.assert_order_actor(p_order, 'assign');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_order_status or v_status <> 'confirmed' then
    raise exception 'state conflict: order %', v_status using errcode = 'serialization_failure';
  end if;
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  if not found then raise exception 'driver not eligible' using errcode = 'invalid_parameter_value'; end if;
  perform 1 from core.driver_duty d where d.driver_id = p_driver for share;
  perform 1 from core.missions m
   where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'state conflict: order already has an active pickup mission' using errcode = 'serialization_failure'; end if;
  v_at := core.history_time(p_order, p_at);
  v_reasons := array(select r from unnest(core.driver_block_reasons(p_driver, p_order, v_at)) with ordinality as t (r, i)
                      where p_via = 'app' or r not in ('positionLost', 'callOnly') order by i);
  if cardinality(v_reasons) > 0 then
    raise exception 'driver not assignable: %', v_reasons[1] using errcode = 'DR302', hint = v_reasons[1];
  end if;
  perform set_config('app.at', v_at::text, true);
  v_mission_status := case p_via when 'phone' then 'accepted' else 'proposed' end;
  if p_via = 'app' then
    select s.mission_offer_seconds into v_seconds from core.pricing_settings s;
    v_expires := case when v_seconds is null then null else v_at + make_interval(secs => v_seconds) end;
  end if;
  insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, expires_at)
    values (p_order, p_driver, 'pickup', v_mission_status, v_at, case p_via when 'phone' then v_at end, v_expires)
    returning id into v_mission;
  v_cash := gestion.cash_blocked(p_driver, v_mission, v_at);
  if v_cash is not null then
    raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304', hint = v_cash;
  end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
    values (p_order, 'mission', v_mission, null, v_mission_status, v_actor, v_at, nullif(p_reason_note, ''), p_via);
  if p_via = 'phone' then
    update core.orders set status = 'assigned' where id = p_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
      values (p_order, 'order', p_order, 'confirmed', 'assigned', v_actor, v_at, nullif(p_reason_note, ''), p_via);
  end if;
  return jsonb_build_object('mission_id', v_mission, 'order_id', p_order, 'driver_id', p_driver, 'kind', 'pickup',
                            'status', v_mission_status, 'via', p_via,
                            'expires_at', to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

select set_config('role', 'none', true);

-- ---- (6) the worker job (R303) -----------------------------------------------------------------------------------------------------------
-- One pass at p_at (the worker's clock, RV-08). Returns {expired, reoffered, alerts, skipped}. The alert and the re-offer are written by this one
-- function in one transaction; a row another transaction holds is skipped (the next pass, 10 s later, takes it), so an acceptance that is
-- racing wins cleanly.
--   a. Every pickup mission `proposed` and not ended, whose `expires_at` is strictly before p_at (accept_mission still takes the offer AT
--      expires_at: `p_at > expires_at` is "after it"): `expired`,
--      with its event (no actor) at the time the offer ended.
--   Each order's work in a and b is its own savepoint: an error on one order skips that order (counted in `skipped`), never the others.
--   b. Every order still `confirmed` with no active pickup mission whose LATEST pickup mission ended `refused` or `expired` (a mission that
--      staff unassigned ended `finished`: it is not re-offered): offered to the first driver of the ranking who is eligible (R302, R305, the
--      app's reasons included), who never had a pickup mission of this order, and whom the cash rule (R304) lets take it; the next one when
--      it does not. No such driver: nothing is written, the order stays in the queue.
--   c. Every `confirmed` order with `mission_refusals_alert` pickup missions or more ended `refused` or `expired` (G-39, NULL = never): one
--      `missionRefusals` alert for logistics (R303), once per order.
--   b and c only look at missions that carry an `expires_at` (made by this migration or later; every older one has NULL), so the historic
--   refused orders of a database that existed before 0048 are neither offered again nor alerted at the first pass. When the setting
--   `mission_offer_seconds` is NULL, new offers have no `expires_at` either: their refusals are then not re-offered and not counted
--   (acceptable: NULL means "no automatic follow-up of offers").
create function core.run_offer_timeouts(p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_seconds integer;
  v_alert integer;
  v_expired integer := 0;
  v_reoffered integer := 0;
  v_alerts integer := 0;
  v_skipped integer := 0;
  v_order uuid;
  v_mission uuid;
  v_end timestamptz;
  v_last text;
  v_has_end boolean;
  v_at timestamptz;
  v_expires timestamptz;
  v_cash text;
  v_taken boolean;
  c record;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select s.mission_offer_seconds, s.mission_refusals_alert into v_seconds, v_alert from core.pricing_settings s;

  -- a. the offers nobody answered. The order first, then the mission (the lock order of accept_mission and refuse_mission).
  for r in select m.id as mission_id, m.order_id from core.missions m
            where m.kind = 'pickup' and m.status = 'proposed' and m.end_reason is null and m.expires_at is not null and m.expires_at < p_at
            order by m.expires_at, m.id loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for no key update skip locked;
    continue when not found;
    select m.expires_at into v_end from core.missions m
     where m.id = r.mission_id and m.status = 'proposed' and m.end_reason is null and m.expires_at < p_at for update skip locked;
    continue when not found;
    -- the history reads in order: never before the last event of the order
    v_at := greatest(v_end, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = r.order_id), v_end));
    update core.missions set status = 'expired' where id = r.mission_id;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (r.order_id, 'mission', r.mission_id, 'proposed', 'expired', null, v_at);
    v_expired := v_expired + 1;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only: its savepoint is rolled back, the others go on
   end;
  end loop;

  -- b. the offers to make again
  for r in select o.id as order_id from core.orders o
            where o.status = 'confirmed'
              and not exists (select 1 from core.missions m
                               where m.order_id = o.id and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
              and (select m.status from core.missions m where m.order_id = o.id and m.kind = 'pickup'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1) in ('refused', 'expired')
              and (select m.expires_at is not null from core.missions m where m.order_id = o.id and m.kind = 'pickup'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1)
            order by o.id loop
   begin
    v_order := r.order_id;
    perform 1 from core.orders o where o.id = v_order and o.status = 'confirmed' for no key update skip locked;
    continue when not found;
    perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
    -- under the locks: still nothing active, still not ended by staff
    perform 1 from core.missions m
     where m.order_id = v_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
    continue when found;
    select m.status, m.expires_at is not null into v_last, v_has_end from core.missions m where m.order_id = v_order and m.kind = 'pickup'
     order by m.offered_at desc, m.created_at desc, m.id desc limit 1;
    continue when v_last is distinct from 'refused' and v_last is distinct from 'expired';
    continue when not v_has_end;
    v_at := core.history_time(v_order, p_at);
    for c in select x.driver_id from core.dispatch_ranked(v_order, v_at) with ordinality as x
              where x.eligible
                and not exists (select 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' and m.driver_id = x.driver_id)
              order by x.ordinality loop
      -- the driver rows after the order and mission rows, as assign_mission does; the reasons are judged again under the lock
      perform 1 from core.accounts a where a.id = c.driver_id and a.status = 'active' and a.role = 'driver' for share;
      continue when not found;
      perform 1 from core.driver_duty d where d.driver_id = c.driver_id for share;
      continue when cardinality(core.driver_block_reasons(c.driver_id, v_order, v_at)) > 0;
      v_expires := case when v_seconds is null then null else v_at + make_interval(secs => v_seconds) end;
      v_taken := false;
      begin
        insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at)
          values (v_order, c.driver_id, 'pickup', 'proposed', v_at, v_expires)
          returning id into v_mission;
        v_cash := gestion.cash_blocked_system(c.driver_id, v_mission, v_at);
        if v_cash is not null then raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304'; end if;
        v_taken := true;
      exception when sqlstate 'DR304' then
        v_taken := false;
      end;
      continue when not v_taken;
      perform set_config('app.at', v_at::text, true);
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, via)
        values (v_order, 'mission', v_mission, null, 'proposed', null, v_at, 'app');
      v_reoffered := v_reoffered + 1;
      exit;
    end loop;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only (the DR304 skip of a driver is handled inside, above)
   end;
  end loop;

  -- c. the alert of R303
  if v_alert is not null then
    for r in select m.order_id, count(*)::integer as n
               from core.missions m join core.orders o on o.id = m.order_id
              where m.kind = 'pickup' and m.status in ('refused', 'expired') and m.expires_at is not null and o.status = 'confirmed'
              group by m.order_id having count(*) >= v_alert order by m.order_id loop
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', r.n),
                             'R303:' || r.order_id, p_at) then
        v_alerts := v_alerts + 1;
      end if;
    end loop;
  end if;
  return jsonb_build_object('expired', v_expired, 'reoffered', v_reoffered, 'alerts', v_alerts, 'skipped', v_skipped);
end $$;

-- ---- (7) execute rights and ownership ------------------------------------------------------------------------------------------------
revoke execute on function core.run_offer_timeouts(timestamptz) from public;
grant execute on function core.run_offer_timeouts(timestamptz) to fastgo_worker;
alter function core.run_offer_timeouts(timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
