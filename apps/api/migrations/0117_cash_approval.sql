-- R304, D8 ("Aucun dépassement sans accord du responsable", RA11): the logistics manager approves one mission over the cash ceiling,
-- and the drivers list shows the cash of each driver. The approval is part of the assignment: it is used for the mission it makes and never
-- kept. It lifts `cashCeiling` only, never `cashNotRemitted`. Alerts are untouched: an approved mission does not settle the ceiling alert.
-- Numbered 0117: 0115 and 0116 belong to other branches.
--
-- Replaced functions, each from its latest body, changed only for this; each by its owner (pattern of 0055). Time is `p_at` (RV-08).
-- * `core.mission_cash_lines` (0097): now reads `core.order_cash_lines` (its body, keyed by order and leg), same rows.
-- * `gestion.cash_blocked_system` (0048): same signature, errors and shared advisory lock; the rule is now `gestion.cash_offer`'s.
-- * `core.assign_mission` (0097): two more arguments, `p_cash_reason` and `p_cash_total` (dropped and created again), and `cash_approved` in
--   the answer when the approval was used.
-- * `core.dispatch_drivers` (0097): one more column, `cash` (dropped and created again: the result type changes), and the cash reasons.
-- `core.dispatch_ranked` and `core.run_offer_timeouts` are untouched: the worker never offers a mission over the ceiling.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- (1) cash ------------------------------------------------------------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- What the leg `p_kind` of an order collects (the body of `mission_cash_lines` of 0097): the offer (p_collected false) or the collection.
-- Invoker rights: only the cash definers (same owner) call it.
create function core.order_cash_lines(p_order uuid, p_kind text, p_collected boolean)
  returns table (kind text, parcel_id uuid, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select 'freight'::text, null::uuid, o.total_millimes
    from core.orders o
   where o.id = p_order and p_kind in ('pickup', 'delivery') and o.total_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.order_id = o.id and e.kind = 'freight')
     and case when p_kind = 'pickup' then o.payment_mode = 'cashPickup'
              -- R607: the delivery-leg freight is collected when the first parcel is handed over (B1: a failed delivery collects nothing)
              else o.payment_mode = 'cashDelivery'
                   -- the offer needs a parcel still to deliver (nothing left to deliver, nothing to collect)
                   and exists (select 1 from core.parcels p where p.order_id = o.id
                                  and case when p_collected then p.status = 'handed_over'
                                           else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= core.delivery_attempts_max()) end) end
  union all
  select 'cod'::text, p.id, p.cod_millimes
    from core.parcels p
   where p.order_id = p_order and p_kind = 'delivery' and p.cod_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.parcel_id = p.id and e.kind = 'cod')
     and case when p_collected then p.status = 'handed_over'
              else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= core.delivery_attempts_max()) end
$$;
revoke execute on function core.order_cash_lines(uuid, text, boolean) from public;

create or replace function core.mission_cash_lines(p_mission uuid, p_collected boolean default false)
  returns table (kind text, parcel_id uuid, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select l.kind, l.parcel_id, l.amount
    from core.missions m cross join lateral core.order_cash_lines(m.order_id, m.kind, p_collected) l
   where m.id = p_mission
$$;

-- R304 for one driver and one leg of an order, with its figures; null when the leg collects nothing. `blocked`: `cashNotRemitted` first, else
-- `cashCeiling`, else null. No lock: a caller that decides on it holds the driver's cash lock.
create function gestion.cash_offer(p_driver uuid, p_order uuid, p_kind text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_segment text;
  v_to_collect bigint;
  v_held bigint;
  v_ceiling bigint;
  v_cutoff integer;
  v_oldest timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select coalesce(sum(l.amount), 0) into v_to_collect from core.order_cash_lines(p_order, p_kind, false) l;
  if v_to_collect <= 0 then return null; end if;
  select case when o.owner_company_id is not null then 'b2b' else 'b2c' end into v_segment from core.orders o where o.id = p_order;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  v_held := gestion.cash_held(p_driver, v_segment);
  v_ceiling := gestion.cash_ceiling(v_segment);
  return jsonb_build_object('segment', v_segment, 'held_millimes', v_held, 'to_collect_millimes', v_to_collect, 'ceiling_millimes', v_ceiling,
    'blocked', case when v_oldest is not null and p_at >= gestion.cash_due_at(v_oldest, v_cutoff) then 'cashNotRemitted'
                    when v_held + v_to_collect > v_ceiling then 'cashCeiling' end);
end $$;
revoke execute on function gestion.cash_offer(uuid, uuid, text, timestamptz) from public;
grant execute on function gestion.cash_offer(uuid, uuid, text, timestamptz) to fastgo_order_writer;

create or replace function gestion.cash_blocked_system(p_driver uuid, p_mission uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_order uuid;
  v_kind text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select m.order_id, m.kind into v_order, v_kind from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  if not exists (select 1 from core.order_cash_lines(v_order, v_kind, false)) then return null; end if;
  perform gestion.cash_lock_driver_shared(p_driver);
  return gestion.cash_offer(p_driver, v_order, v_kind, p_at) ->> 'blocked';
end $$;

-- D8: the approval of one mission over the ceiling, checked and written to the audit log. Called by `core.assign_mission` in the transaction
-- that makes the mission. `p_total` is the limit the manager read: a higher real total is refused.
create function gestion.approve_cash_ceiling(p_mission uuid, p_reason text, p_total bigint, p_via text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text;
  v_driver uuid;
  v_order uuid;
  v_kind text;
  v_tracking text;
  v_offer jsonb;
  v_total bigint;
begin
  v_role := gestion.cash_actor();
  if v_role <> 'logistics' then raise exception 'forbidden: not the logistics manager' using errcode = 'insufficient_privilege'; end if;
  if p_reason is null or p_reason !~ '\S' or p_total is null then
    raise exception 'a reason and the approved total are required' using errcode = 'invalid_parameter_value';
  end if;
  select m.driver_id, m.order_id, m.kind into v_driver, v_order, v_kind from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform gestion.cash_lock_driver_shared(v_driver);
  v_offer := gestion.cash_offer(v_driver, v_order, v_kind, p_at);
  if v_offer ->> 'blocked' is distinct from 'cashCeiling' then
    raise exception 'nothing to approve: %', coalesce(v_offer ->> 'blocked', 'not over the ceiling')
      using errcode = 'DR304', hint = coalesce(v_offer ->> 'blocked', 'notOverCeiling');
  end if;
  v_total := (v_offer ->> 'held_millimes')::bigint + (v_offer ->> 'to_collect_millimes')::bigint;
  if v_total > p_total then
    raise exception 'the total is above the approved one' using errcode = 'DR304', hint = 'cashApprovalOutdated';
  end if;
  select o.tracking_number into v_tracking from core.orders o where o.id = v_order;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (core.app_user_id(), v_role, 'cashCeilingApproved', 'mission', p_mission::text,
          (v_offer - 'blocked') || jsonb_build_object('driver_id', v_driver, 'order_id', v_order, 'tracking_number', v_tracking, 'via', p_via,
                                                      'reason', p_reason, 'total_millimes', v_total, 'approved_total_millimes', p_total));
end $$;
revoke execute on function gestion.approve_cash_ceiling(uuid, text, bigint, text, timestamptz) from public;
grant execute on function gestion.approve_cash_ceiling(uuid, text, bigint, text, timestamptz) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema core, gestion from fastgo_cash_writer;

-- ---- (2) dispatch ----------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

drop function core.assign_mission(uuid, uuid, text, text, text, timestamptz);
create function core.assign_mission(p_order uuid, p_driver uuid, p_order_status text, p_via text, p_reason_note text, p_at timestamptz,
                                    p_cash_reason text default null, p_cash_total bigint default null) returns jsonb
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
  v_kind text;
  v_p record;
  v_approved boolean := false;
begin
  if p_via is null or p_via not in ('app', 'phone') then
    raise exception 'via refused: %', p_via using errcode = 'invalid_parameter_value';
  end if;
  perform core.assert_order_actor(p_order, 'assign');
  -- D8: an approval is the logistics manager's alone, whatever the cash of the driver
  if p_cash_reason is not null then perform core.dispatch_actor(array['logistics']); end if;
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  perform 1 from core.missions m where m.order_id = p_order for no key update;
  perform 1 from core.parcels p where p.order_id = p_order order by p.id for no key update;
  -- the leg, decided under the locks
  v_kind := case when v_status = 'confirmed' then 'pickup' when core.delivery_waiting(p_order) then 'delivery' end;
  if v_status is distinct from p_order_status or v_kind is null then
    raise exception 'state conflict: order %', v_status using errcode = 'serialization_failure';
  end if;
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  if not found then raise exception 'driver not eligible' using errcode = 'invalid_parameter_value'; end if;
  perform 1 from core.driver_duty d where d.driver_id = p_driver for share;
  perform 1 from core.missions m
   where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'state conflict: order already has an active mission' using errcode = 'serialization_failure'; end if;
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
    values (p_order, p_driver, v_kind, v_mission_status, v_at, case p_via when 'phone' then v_at end, v_expires)
    returning id into v_mission;
  v_cash := gestion.cash_blocked(p_driver, v_mission, v_at);
  -- D8: the approval lifts `cashCeiling` of this one mission, and nothing else
  if v_cash = 'cashCeiling' and p_cash_reason is not null then
    perform gestion.approve_cash_ceiling(v_mission, p_cash_reason, p_cash_total, p_via, v_at);
    v_approved := true;
  elsif v_cash is not null then
    raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304', hint = v_cash;
  end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
    values (p_order, 'mission', v_mission, null, v_mission_status, v_actor, v_at, nullif(p_reason_note, ''), p_via);
  if p_via = 'phone' and v_kind = 'pickup' then
    update core.orders set status = 'assigned' where id = p_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
      values (p_order, 'order', p_order, 'confirmed', 'assigned', v_actor, v_at, nullif(p_reason_note, ''), p_via);
  elsif p_via = 'phone' then
    -- the departure, as accept_mission makes it (the codes follow, in the same transaction)
    for v_p in select p.id, p.status from core.parcels p where p.id in (select core.delivery_ready_parcels(p_order)) order by p.id loop
      update core.parcels set status = 'in_transit' where id = v_p.id;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
        values (p_order, 'parcel', v_p.id, v_p.status, 'in_transit', v_actor, v_at, nullif(p_reason_note, ''), p_via);
    end loop;
    if v_status = 'picked_up' then
      update core.orders set status = 'in_transit' where id = p_order;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note, via)
        values (p_order, 'order', p_order, 'picked_up', 'in_transit', v_actor, v_at, nullif(p_reason_note, ''), p_via);
    end if;
  end if;
  return jsonb_build_object('mission_id', v_mission, 'order_id', p_order, 'driver_id', p_driver, 'kind', v_kind,
                            'status', v_mission_status, 'via', p_via,
                            'expires_at', to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
         || case when v_approved then '{"cash_approved": true}'::jsonb else '{}'::jsonb end;
end $$;
revoke execute on function core.assign_mission(uuid, uuid, text, text, text, timestamptz, text, bigint) from public;
grant execute on function core.assign_mission(uuid, uuid, text, text, text, timestamptz, text, bigint) to fastgo_app;

-- 0097's list, plus the cash of each driver for the leg that waits: a blocking cash reason makes the driver not eligible (eligible drivers
-- stay first, then the order of `dispatch_ranked`). The admin does not read the cash of drivers (DR27): the reasons only.
drop function core.dispatch_drivers(uuid, timestamptz);
create function core.dispatch_drivers(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean, cash jsonb)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_leg text;
  v_reads boolean;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select o.status into v_status from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.missions m
   where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'order already has an active mission' using errcode = '55000', hint = 'alreadyAssigned'; end if;
  if v_status <> 'confirmed' and not core.delivery_waiting(p_order) then
    raise exception 'order is not assignable' using errcode = '55000', hint = 'notAssignable';
  end if;
  v_leg := case when v_status = 'confirmed' then 'pickup' else 'delivery' end;
  select a.role <> 'admin' into v_reads from core.accounts a where a.id = core.app_user_id();
  return query
  select r.driver_id, r.name, r.phone, r.on_duty, r.last_seen_at, r.device_platform, r.active_missions, r.vehicle_kind, r.position_at,
         r.reasons || case when c.offer ->> 'blocked' is null then '{}'::text[] else array[c.offer ->> 'blocked'] end,
         r.eligible and c.offer ->> 'blocked' is null,
         case when v_reads then c.offer - 'blocked' end
    from core.dispatch_ranked(p_order, p_at) with ordinality as r
   cross join lateral (select gestion.cash_offer(r.driver_id, p_order, v_leg, p_at) as offer) c
   order by (r.eligible and c.offer ->> 'blocked' is null) desc, r.ordinality;
end $$;
revoke execute on function core.dispatch_drivers(uuid, timestamptz) from public;
grant execute on function core.dispatch_drivers(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
