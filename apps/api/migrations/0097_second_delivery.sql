-- #436, #437 (R501, R503, R303, R304, R401, T12, T14, T18, T27, T53): a validated loss ends the delivery mission that has nothing left to
-- deliver, and a delivery that waits is offered to a driver again. Numbered 0097: 0095 is the customer records, 0096 the orders report (#440).
-- Replaced functions are the latest bodies, changed only for this; each is replaced by its owner (pattern of 0055). Time is `p_at` (RV-08).

do $$
declare
  r text;
begin
  foreach r in array array['fastgo_order_writer', 'fastgo_driver_writer', 'fastgo_cash_writer'] loop
    if not pg_has_role(current_user, r, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', r;
    end if;
  end loop;
end $$;

-- ---- rights -----------------------------------------------------------------------------------------------------------------------------
-- The order writer now makes the codes of a delivery assigned by phone and removes the code of a parcel back at the depot.
grant insert (parcel_id, code_hash, code_sealed, expires_at, offline_salt, offline_iterations, offline_fingerprint) on core.delivery_codes to fastgo_order_writer;
grant select (parcel_id) on core.delivery_codes to fastgo_order_writer;
grant delete on core.delivery_codes to fastgo_order_writer;
create policy order_writer_select on core.delivery_codes for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.delivery_codes for insert to fastgo_order_writer with check (true);
create policy order_writer_delete on core.delivery_codes for delete to fastgo_order_writer using (true);
-- "since when does this parcel wait" reads the parcel events
grant select (subject_id) on core.status_events to fastgo_order_writer;
-- the leg of a delivery mission reads the history in its own order
grant select (seq) on core.status_events to fastgo_driver_writer;

-- ---- the alert of R501 ------------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted'));

-- ---- cash ---------------------------------------------------------------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

create or replace function gestion.order_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  -- the executor is a definer with INSERT rights on the alerts: refuse anything but the three alerts of an order
  if (p_kind, p_rule, p_role) is distinct from ('missionRefusals', 'R303', 'logistics')
     and (p_kind, p_rule, p_role) is distinct from ('confirmationWaiting', 'R210', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('attemptsExhausted', 'R501', 'agent') then
    raise exception 'order_alert: kind refused: %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
  values (p_kind, p_rule, p_role, 'order', p_order::text, p_details, p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

-- The body of 0035's collection, for a driver named by the caller: no check of who asks. Internal: `record_cash_collection` (the driver) and
-- `core.close_empty_delivery` (staff or the system close a mission whose driver already took cash).
create function gestion.record_cash_apply(p_driver uuid, p_mission uuid, p_at timestamptz, p_amounts jsonb default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := 'driver';
  v_order uuid;
  v_status text;
  v_end text;
  v_segment text;
  v_session uuid;
  v_line record;
  v_el jsonb;
  v_k integer;
  v_matched integer := 0;
  v_collected bigint;
  v_reason text;
  v_cutoff integer;
  v_warn integer;
  v_ceiling bigint;
  v_before text;
  v_after text;
  v_held_before bigint;
  v_total bigint := 0;
  v_b2b boolean;
begin
  if p_driver is null or p_at is null then raise exception 'p_driver and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = p_driver;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  -- lock order: order, mission, parcels (a dispatch move in flight holds them FOR NO KEY UPDATE and conflicts), then the driver.
  -- The order is FOR NO KEY UPDATE: two collections on two missions of one order queue here (one freight per order, R607), while the
  -- foreign-key checks of a mission insert (FOR KEY SHARE) still pass.
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.status, m.end_reason into v_status, v_end from core.missions m where m.id = p_mission for share;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for share;
  if v_status is distinct from 'finished' or v_end is not null then
    raise exception 'the mission is not finished' using errcode = '55000', hint = 'notFinished';
  end if;
  perform gestion.cash_lock_driver(p_driver);

  if exists (select 1 from gestion.cash_entries e where e.mission_id = p_mission) then
    return gestion.cash_collection_json(p_mission, true);
  end if;
  if not exists (select 1 from core.mission_cash_lines(p_mission, true)) then return null; end if;

  if p_amounts is not null then
    if jsonb_typeof(p_amounts) <> 'array' then raise exception 'amounts must be an array' using errcode = 'invalid_parameter_value'; end if;
    if exists (select 1 from jsonb_array_elements(p_amounts) e where jsonb_typeof(e) <> 'object') then
      raise exception 'each amount must be an object' using errcode = 'invalid_parameter_value';
    end if;
  end if;

  select o.owner_company_id is not null into v_b2b from core.orders o where o.id = v_order;
  v_segment := case when v_b2b then 'b2b' else 'b2c' end;
  select ps.cash_handover_cutoff_hour, ps.cash_warn_percent into v_cutoff, v_warn from core.pricing_settings ps;
  v_ceiling := gestion.cash_ceiling(v_segment);
  v_held_before := gestion.cash_held(p_driver, v_segment);

  -- the driver's open session, or a new one opened at the time of this collection
  select s.id into v_session from gestion.cash_sessions s where s.driver_id = p_driver and s.status = 'open' for update;
  if not found then
    insert into gestion.cash_sessions (driver_id, status, opened_at) values (p_driver, 'open', p_at) returning id into v_session;
  end if;

  for v_line in select * from core.mission_cash_lines(p_mission, true) l order by l.kind, l.parcel_id loop
    v_collected := v_line.amount;
    v_reason := null;
    if p_amounts is not null then
      select count(*) into v_k from jsonb_array_elements(p_amounts) e
       where e ->> 'kind' = v_line.kind and lower(e ->> 'parcel_id') is not distinct from v_line.parcel_id::text;
      if v_k > 1 then raise exception 'an amount is given twice' using errcode = 'invalid_parameter_value'; end if;
      if v_k = 1 then
        v_matched := v_matched + 1;
        select e into v_el from jsonb_array_elements(p_amounts) e
         where e ->> 'kind' = v_line.kind and lower(e ->> 'parcel_id') is not distinct from v_line.parcel_id::text;
        if coalesce(jsonb_typeof(v_el -> 'collected_millimes'), '') <> 'number' or (v_el ->> 'collected_millimes') !~ '^[0-9]{1,15}$' then
          raise exception 'collected_millimes must be a whole number of millimes, 0 or more' using errcode = 'invalid_parameter_value';
        end if;
        v_collected := (v_el ->> 'collected_millimes')::bigint;
        v_reason := nullif(btrim(v_el ->> 'reason'), '');
        if v_collected = v_line.amount then
          v_reason := null;
        elsif v_reason is null then
          raise exception 'a collected amount that differs from the expected one needs a reason' using errcode = 'invalid_parameter_value';
        end if;
      end if;
    end if;
    insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes, collected_millimes, reason, collected_at)
    values (v_session, p_driver, p_mission, v_order, v_line.parcel_id, v_segment, v_line.kind, v_line.amount, v_collected, v_reason, p_at);
    -- AL12, R703: less or more than expected is a cash gap the accountant sees, one alert per line.
    if v_collected <> v_line.amount then
      perform gestion.cash_alert('cashCollectionGap', 'R703', 'accountant', p_driver, v_session::text,
        jsonb_build_object('mission_id', p_mission, 'kind', v_line.kind, 'parcel_id', v_line.parcel_id,
                           'expected_millimes', v_line.amount, 'collected_millimes', v_collected, 'reason', v_reason),
        'cashCollectionGap:' || p_mission || ':' || v_line.kind || ':' || coalesce(v_line.parcel_id::text, ''), p_at);
    end if;
    v_total := v_total + v_collected;
  end loop;
  if p_amounts is not null and v_matched <> jsonb_array_length(p_amounts) then
    raise exception 'an amount does not match a line of this mission' using errcode = 'invalid_parameter_value';
  end if;

  -- R701 (warning level) and R304 (ceiling): one alert per driver, segment and session, when the state is first reached.
  v_before := gestion.cash_ceiling_state(v_held_before, v_ceiling, v_warn);
  v_after := gestion.cash_ceiling_state(v_held_before + v_total, v_ceiling, v_warn);
  if v_after = 'reached' and v_before <> 'reached' then
    perform gestion.cash_alert('cashCeiling', 'R304', 'logistics', p_driver, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + v_total, 'ceiling_millimes', v_ceiling),
      'cashCeiling:' || p_driver || ':' || v_segment || ':' || v_session, p_at);
  elsif v_after = 'warn' and v_before = 'ok' then
    perform gestion.cash_alert('ceilingWarn', 'R701', 'logistics', p_driver, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + v_total, 'ceiling_millimes', v_ceiling, 'warn_percent', v_warn),
      'ceilingWarn:' || p_driver || ':' || v_segment || ':' || v_session, p_at);
  end if;
  perform gestion.cash_audit(p_driver, v_role, 'cashCollected', v_session::text,
    jsonb_build_object('mission_id', p_mission, 'total_millimes', v_total, 'segment', v_segment));
  return gestion.cash_collection_json(p_mission, false);
end $$;
revoke execute on function gestion.record_cash_apply(uuid, uuid, timestamptz, jsonb) from public;
grant execute on function gestion.record_cash_apply(uuid, uuid, timestamptz, jsonb) to fastgo_order_writer;

create or replace function gestion.record_cash_collection(p_mission uuid, p_at timestamptz, p_amounts jsonb default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_mdriver uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if gestion.cash_actor() <> 'driver' then raise exception 'forbidden: not a driver' using errcode = 'insufficient_privilege'; end if;
  select m.driver_id into v_mdriver from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  if v_mdriver is distinct from v_actor then raise exception 'forbidden: not the driver of this mission' using errcode = 'insufficient_privilege'; end if;
  return gestion.record_cash_apply(v_actor, p_mission, p_at, p_amounts);
end $$;

-- Is the freight (p_parcel null) or the COD of a parcel already recorded by ANOTHER mission? Then this mission does not ask for it again.
create function core.mission_cash_recorded_elsewhere(p_mission uuid, p_order uuid, p_parcel uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select exists (select 1 from gestion.cash_entries e
                  where e.order_id = p_order and e.mission_id <> p_mission
                    and e.kind = case when p_parcel is null then 'freight' else 'cod' end
                    and (p_parcel is null or e.parcel_id = p_parcel))
$$;
revoke execute on function core.mission_cash_recorded_elsewhere(uuid, uuid, uuid) from public;
grant execute on function core.mission_cash_recorded_elsewhere(uuid, uuid, uuid) to fastgo_driver_writer;

select set_config('role', 'none', true);
revoke create on schema core, gestion from fastgo_cash_writer;

-- ---- the order writer: the waiting delivery ---------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- R501: DELIVERY_ATTEMPTS_MAX of packages/domain (an int test keeps the two equal).
create function core.delivery_attempts_max() returns integer
  language sql immutable set search_path = pg_catalog, pg_temp as $$ select 2 $$;
revoke execute on function core.delivery_attempts_max() from public;
grant execute on function core.delivery_attempts_max() to fastgo_cash_writer;

-- The parcels that can leave on a delivery now: a picked up order (a final order stays final), `taken`, or `at_depot` with an attempt left.
create function core.delivery_ready_parcels(p_order uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id from core.orders o join core.parcels p on p.order_id = o.id
   where o.id = p_order and o.status in ('picked_up', 'in_transit')
     and (p.status = 'taken' or (p.status = 'at_depot' and p.attempts < core.delivery_attempts_max()))
$$;
revoke execute on function core.delivery_ready_parcels(uuid) from public;
grant execute on function core.delivery_ready_parcels(uuid) to fastgo_driver_writer;

-- R503: the window the recipient picked for this parcel after its latest failure (0057's rule), while it waits or is on the road again.
create function core.recipient_window(p_parcel uuid) returns table (start_at timestamptz, end_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select c.start_at, c.end_at from core.parcels p
    join lateral (select x.id from core.mission_failures x where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
    join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
   where p.id = p_parcel and p.status in ('at_depot', 'in_transit')
$$;
revoke execute on function core.recipient_window(uuid) from public;
grant execute on function core.recipient_window(uuid) to fastgo_driver_writer;

-- A delivery waits for a driver: no active delivery mission and at least one ready parcel.
create function core.delivery_waiting(p_order uuid) returns boolean
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select not exists (select 1 from core.missions m
                      where m.order_id = p_order and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
     and exists (select 1 from core.delivery_ready_parcels(p_order))
$$;
revoke execute on function core.delivery_waiting(uuid) from public;

-- The delivery offers refused or expired since the last delivery mission of the order that was accepted (R303).
create function core.delivery_refusals(p_order uuid) returns table (driver_id uuid, expires_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select m.driver_id, m.expires_at from core.missions m
   where m.order_id = p_order and m.kind = 'delivery' and m.status in ('refused', 'expired')
     and not exists (select 1 from core.missions a
                      where a.order_id = p_order and a.kind = 'delivery' and a.accepted_at is not null
                        and (a.offered_at, a.created_at, a.id) > (m.offered_at, m.created_at, m.id))
$$;
revoke execute on function core.delivery_refusals(uuid) from public;

-- #436: ends the active delivery mission of an order that has nothing left to deliver. An accepted or arrived one finishes as if delivered
-- (no end reason) and the cash its driver holds is recorded (the trigger of 0052 records only a finish made by the driver); an offer with no
-- ready parcel left is withdrawn. Internal: no login and no other role may call it.
create function core.close_empty_delivery(p_order uuid, p_at timestamptz, p_actor uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_mission uuid;
  v_status text;
  v_driver uuid;
begin
  select m.id, m.status, m.driver_id into v_mission, v_status, v_driver from core.missions m
   where m.order_id = p_order and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null for update;
  if not found then return; end if;
  if v_status = 'proposed' then
    if exists (select 1 from core.delivery_ready_parcels(p_order)) then return; end if;
  elsif exists (select 1 from core.parcels p where p.order_id = p_order and p.status = 'in_transit') then
    return;
  end if;
  perform set_config('app.at', p_at::text, true);
  update core.missions set status = 'finished', end_reason = case when v_status = 'proposed' then 'withdrawn' end, finished_at = p_at
   where id = v_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    values (p_order, 'mission', v_mission, v_status, 'finished', p_actor, p_at);
  if v_status <> 'proposed' and v_driver is not null then
    perform gestion.record_cash_apply(v_driver, v_mission, p_at, null);
  end if;
end $$;
revoke execute on function core.close_empty_delivery(uuid, timestamptz, uuid) from public;

create or replace function core.validate_loss(p_declaration uuid, p_expected_parcel_status text, p_order_from text, p_order_to text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_d record;
  v_parcel_status text;
  v_order_status text;
  v_at timestamptz;
begin
  select d.parcel_id, d.order_id, d.reason_note into v_d from core.loss_declarations d where d.id = p_declaration;
  if not found then raise exception 'declaration not found' using errcode = 'no_data_found'; end if;
  perform core.lock_parcel(v_d.parcel_id, 'lostValidate');
  perform 1 from core.loss_declarations d where d.id = p_declaration for no key update;
  -- The order outcome is the domain's (nextOrderOutcome), but the app login chooses what it sends: only what a loss can produce passes. The order's own
  -- state (no change), or an outcome that a parcel turning `lost` can give; never `delivered` (a lost parcel is not handed over) or a state of the front of the line.
  if p_order_to is distinct from p_order_from and p_order_to not in ('picked_up', 'in_transit', 'partially_delivered', 'returned', 'lost') then
    raise exception 'order outcome not producible by a loss: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  v_at := core.history_time(v_d.order_id, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.loss_declarations set validated_by = v_actor, validated_at = v_at where id = p_declaration and validated_by is null;
  if not found then raise exception 'state conflict: declaration already validated' using errcode = 'serialization_failure'; end if;
  select p.status into v_parcel_status from core.parcels p where p.id = v_d.parcel_id;
  select o.status into v_order_status from core.orders o where o.id = v_d.order_id;
  if v_parcel_status is distinct from p_expected_parcel_status or v_parcel_status not in ('taken', 'at_depot', 'in_transit', 'delivery_failed', 'returning')
     or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_parcel_status, v_order_status using errcode = 'serialization_failure';
  end if;
  update core.parcels set status = 'lost' where id = v_d.parcel_id;
  -- B5: a move to `lost` carries a note: the reason of the declaration.
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_d.order_id, 'parcel', v_d.parcel_id, v_parcel_status, 'lost', v_actor, v_at, v_d.reason_note);
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_d.order_id;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_d.order_id, 'order', v_d.order_id, p_order_from, p_order_to, v_actor, v_at, case when p_order_to = 'lost' then v_d.reason_note end);
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'lossValidated', 'loss_declaration', p_declaration::text,
            jsonb_build_object('order_id', v_d.order_id, 'parcel_id', v_d.parcel_id));
  perform core.close_empty_delivery(v_d.order_id, v_at, v_actor);
  return core.loss_json(p_declaration);
end $$;
create or replace function core.move_parcel_apply(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text,
                                       p_at timestamptz, p_actor uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_status text;
  v_order_status text;
  v_attempts integer;
  v_at timestamptz;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  if not ((p_to = 'at_depot' and p_from in ('delivery_failed', 'lost')) or (p_to = 'returning' and p_from in ('at_depot', 'delivery_failed'))) then
    raise exception 'move refused: % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  -- R3, B5: a return carries a reason (free text, code NULL); retry and found need none.
  if p_to = 'returning' and coalesce(p_reason_note, '') = '' then
    raise exception 'reason required for a return' using errcode = 'invalid_parameter_value';
  end if;
  -- A retry, a found and a return leave the parcel on the way (`at_depot`, `returning`), so the order never finishes by them: its own state, or `in_transit`.
  if p_order_to is distinct from p_order_from and p_order_to is distinct from 'in_transit' then
    raise exception 'order outcome not producible by this move: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  select p.status, p.attempts into v_status, v_attempts from core.parcels p where p.id = p_parcel;
  select o.status into v_order_status from core.orders o where o.id = v_order;
  if v_status is distinct from p_from or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_status, v_order_status using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.parcels set status = p_to where id = p_parcel;
  -- the code dies when the parcel comes back to the depot: the next departure makes a new one (R401)
  if p_to = 'at_depot' then delete from core.delivery_codes c where c.parcel_id = p_parcel; end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'parcel', p_parcel, p_from, p_to, p_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, p_actor, v_at, case when p_order_to in ('returning', 'lost') then nullif(p_reason_note, '') end);
  end if;
  perform core.close_empty_delivery(v_order, v_at, p_actor);
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;
create or replace function core.driver_block_reasons(p_driver uuid, p_order uuid, p_at timestamptz) returns text[]
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_reasons text[] := '{}';
  v_on boolean;
  v_position timestamptz;
  v_window integer;
  v_zone uuid;
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_insurance date;
  v_inspection date;
  v_has_device boolean := false;
  v_seen timestamptz;
  v_live timestamptz;
  v_platform text;
  v_request_recent boolean;
  v_position_recent boolean;
begin
  select d.on_duty, d.position_at into v_on, v_position from core.driver_duty d where d.driver_id = p_driver;
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- The phone most recently seen (a never seen phone ranks last).
  select true, dv.last_seen_at, dv.platform, dv.live_seen_at into v_has_device, v_seen, v_platform, v_live
    from core.driver_devices dv where dv.driver_id = p_driver and dv.removed_at is null
   order by dv.last_seen_at desc nulls last, dv.id limit 1;
  v_has_device := coalesce(v_has_device, false);
  v_request_recent := v_seen is not null and v_seen >= p_at - make_interval(secs => v_window);
  v_position_recent := v_position is not null and v_position >= p_at - make_interval(secs => v_window);
  if not coalesce(v_on, false) then
    v_reasons := array_append(v_reasons, 'offDuty');
  elsif not (v_request_recent or v_position_recent) then
    v_reasons := array_append(v_reasons, 'notAvailable');
  end if;
  if p_order is null then
    if not exists (select 1 from core.driver_zones z where z.driver_id = p_driver) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  else
    -- the zone to cover: the pickup one, or the recipient's once the order is picked up (R501, R503)
    select case when o.status in ('picked_up', 'in_transit') then coalesce(o.arrival_zone_id, ra.zone_id)
                else coalesce(o.departure_zone_id, a.zone_id) end into v_zone
      from core.orders o left join core.addresses a on a.id = o.pickup_address_id
      left join core.recipients r on r.id = o.recipient_id left join core.addresses ra on ra.id = r.address_id
     where o.id = p_order;
    if v_zone is null or not exists (select 1 from core.driver_zones z where z.driver_id = p_driver and z.zone_id = v_zone) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  end if;
  select p.insurance_until, p.inspection_until into v_insurance, v_inspection from core.driver_profiles p where p.driver_id = p_driver;
  if v_insurance is null or v_insurance < v_today then v_reasons := array_append(v_reasons, 'insuranceExpired'); end if;
  if v_inspection is null or v_inspection < v_today then v_reasons := array_append(v_reasons, 'inspectionExpired'); end if;
  if coalesce(v_on, false) and v_platform = 'ios' and not v_position_recent then
    v_reasons := array_append(v_reasons, 'positionLost');
  end if;
  -- LIVE3 (provisional): no phone, or a phone whose live channel was not open within the window, cannot receive an offer in the app.
  if not v_has_device or v_live is null or v_live < p_at - make_interval(secs => v_window) then
    v_reasons := array_append(v_reasons, 'callOnly');
  end if;
  return v_reasons;
end $$;
create or replace function core.lock_assign(p_order uuid, p_driver uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
  v_eligible boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v := core.lock_order(p_order, 'assign');
  -- the delivery leg too: order (lock_order), missions, parcels, then the driver
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'delivery' for no key update;
  perform 1 from core.parcels p where p.order_id = p_order order by p.id for no key update;
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  v_eligible := found;
  return v || jsonb_build_object(
    'driver_eligible', v_eligible,
    'driver_reasons', case when v_eligible then to_jsonb(core.driver_block_reasons(p_driver, p_order, p_at)) else '[]'::jsonb end,
    'active_mission', (select jsonb_build_object('id', m.id, 'status', m.status) from core.missions m
                        where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null
                        order by m.offered_at desc, m.id limit 1),
    'leg', case when v ->> 'status' = 'confirmed' then 'pickup' when core.delivery_waiting(p_order) then 'delivery' end,
    'parcels', coalesce((select jsonb_agg(jsonb_build_object('status', p.status, 'attempts', p.attempts) order by p.id)
                           from core.parcels p where p.order_id = p_order), '[]'::jsonb));
end $$;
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
  v_kind text;
  v_p record;
begin
  if p_via is null or p_via not in ('app', 'phone') then
    raise exception 'via refused: %', p_via using errcode = 'invalid_parameter_value';
  end if;
  perform core.assert_order_actor(p_order, 'assign');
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
  if v_cash is not null then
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
                            'expires_at', to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

-- The codes of a delivery assigned by phone (there is no accept from the driver's app to make them): the API makes them in the same
-- transaction as the assignment. Staff who may assign, an accepted delivery mission; as the driver's two definers of 0047.
create function core.staff_delivery_code_targets(p_mission uuid) returns setof uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select m.order_id into v_order from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'assign');
  return query
  select p.id from core.missions m join core.parcels p on p.order_id = m.order_id
   where m.id = p_mission and m.kind = 'delivery' and m.status = 'accepted' and p.status = 'in_transit'
     and not exists (select 1 from core.delivery_codes c where c.parcel_id = p.id)
   order by p.id;
end $$;
revoke execute on function core.staff_delivery_code_targets(uuid) from public;
grant execute on function core.staff_delivery_code_targets(uuid) to fastgo_app;

create function core.staff_make_delivery_codes(p_mission uuid, p_codes jsonb, p_expires_at timestamptz) returns setof uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  e jsonb;
  v_parcel uuid;
  v_n integer;
begin
  if p_mission is null or p_codes is null or p_expires_at is null or jsonb_typeof(p_codes) <> 'array' then
    raise exception 'p_mission, p_codes (an array) and p_expires_at are required' using errcode = 'null_value_not_allowed';
  end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'assign');
  perform 1 from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.id = p_mission and m.kind = 'delivery' and m.status = 'accepted' for update;
  if not found then raise exception 'not an accepted delivery mission' using errcode = '55000', hint = 'illegalMove'; end if;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  for e in select x from jsonb_array_elements(p_codes) x loop
    v_parcel := (e ->> 'parcel_id')::uuid;
    if not exists (select 1 from core.parcels p where p.id = v_parcel and p.order_id = v_order and p.status = 'in_transit') then continue; end if;
    insert into core.delivery_codes (parcel_id, code_hash, code_sealed, expires_at, offline_salt, offline_iterations, offline_fingerprint)
      values (v_parcel, e ->> 'code_hash', e ->> 'code_sealed', p_expires_at, decode(e ->> 'salt_hex', 'hex'), (e ->> 'iterations')::integer, e ->> 'fingerprint')
      on conflict (parcel_id) do nothing;
    get diagnostics v_n = row_count;
    if v_n = 1 then return next v_parcel; end if;
  end loop;
  return;
end $$;
revoke execute on function core.staff_make_delivery_codes(uuid, jsonb, timestamptz) from public;
grant execute on function core.staff_make_delivery_codes(uuid, jsonb, timestamptz) to fastgo_app;

-- ---- the queue, both legs -----------------------------------------------------------------------------------------------------------------
-- The orders waiting for a driver. A pickup (R301), as 0046. A delivery (R501, R503): `delivery_waiting`. `cover_zone` is the zone the driver
-- must cover; `sort_slot` the start of the pickup window, or for a delivery the window the recipient picked after the latest failure of a ready
-- parcel (0057's rule), else since when it waits. An order with no pickup window or no zone at both ends cannot be shown by the contract's item.
drop function core.dispatch_waiting();
create function core.dispatch_waiting()
  returns table (order_id uuid, leg text, waiting_since timestamptz, departure_zone uuid, arrival_zone uuid, cover_zone uuid,
                 sort_slot timestamptz, delivery_start timestamptz, delivery_end timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select o.id, 'pickup',
         coalesce((select max(e.occurred_at) from core.status_events e
                    where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'confirmed'), o.updated_at),
         coalesce(o.departure_zone_id, a.zone_id), o.arrival_zone_id, coalesce(o.departure_zone_id, a.zone_id),
         o.pickup_slot_start, null::timestamptz, null::timestamptz
    from core.orders o left join core.addresses a on a.id = o.pickup_address_id
   where o.status = 'confirmed'
     and o.pickup_slot_start is not null and o.pickup_slot_end is not null
     and o.arrival_zone_id is not null and coalesce(o.departure_zone_id, a.zone_id) is not null
     and not exists (select 1 from core.missions m
                      where m.order_id = o.id and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
  union all
  select o.id, 'delivery', w.since,
         coalesce(o.departure_zone_id, a.zone_id), coalesce(o.arrival_zone_id, ra.zone_id), coalesce(o.arrival_zone_id, ra.zone_id),
         coalesce(s.start_at, w.since), s.start_at, s.end_at
    from core.orders o
    left join core.addresses a on a.id = o.pickup_address_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses ra on ra.id = r.address_id
    cross join lateral (
      select coalesce(
               greatest(
                 (select max(e.occurred_at) from core.status_events e
                   where e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'at_depot'
                     and e.subject_id in (select core.delivery_ready_parcels(o.id))),
                 (select max(e.occurred_at) from core.status_events e join core.missions m on m.id = e.subject_id
                   where e.order_id = o.id and e.subject_type = 'mission' and e.to_status in ('refused', 'expired') and m.kind = 'delivery')),
               (select max(e.occurred_at) from core.status_events e where e.order_id = o.id and e.subject_type = 'order'),
               o.updated_at) as since) w
    left join lateral (
      select c.start_at, c.end_at from core.delivery_ready_parcels(o.id) as ready (id) cross join lateral core.recipient_window(ready.id) c
       order by c.start_at, ready.id limit 1) s on true
   where o.status in ('picked_up', 'in_transit')
     and o.pickup_slot_start is not null and o.pickup_slot_end is not null
     and coalesce(o.departure_zone_id, a.zone_id) is not null and coalesce(o.arrival_zone_id, ra.zone_id) is not null
     and core.delivery_waiting(o.id)
$$;
revoke execute on function core.dispatch_waiting() from public;

drop function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer);
create function core.dispatch_queue(p_zone uuid, p_service text, p_after_slot timestamptz, p_after_wait timestamptz, p_after_id uuid, p_limit integer)
  returns table (order_id uuid, tracking_number text, service text, slot_start timestamptz, slot_end timestamptz,
                 departure_zone_id uuid, departure_zone_name text, arrival_zone_id uuid, arrival_zone_name text,
                 parcel_count integer, cod_total bigint, payment_mode text, fragile boolean, bulky boolean,
                 waiting_since timestamptz, refusals integer, cursor_slot text, cursor_wait text,
                 leg text, delivery_start timestamptz, delivery_end timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select o.id, o.tracking_number, o.service, o.pickup_slot_start, o.pickup_slot_end,
         w.departure_zone, dz.name, w.arrival_zone, az.name,
         p.n, p.cod, o.payment_mode, o.fragile, p.bulky,
         w.waiting_since,
         case when w.leg = 'pickup'
              then (select count(*)::integer from core.missions m where m.order_id = o.id and m.kind = 'pickup' and m.status in ('refused', 'expired'))
              else (select count(*)::integer from core.delivery_refusals(o.id)) end,
         to_char(w.sort_slot at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         to_char(w.waiting_since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         w.leg, w.delivery_start, w.delivery_end
    from core.dispatch_waiting() w
    join core.orders o on o.id = w.order_id
    join core.zones dz on dz.id = w.departure_zone
    join core.zones az on az.id = w.arrival_zone
    -- a delivery carries only the parcels that can leave
    cross join lateral (
      select count(*)::integer as n, coalesce(sum(x.cod_millimes), 0)::bigint as cod, coalesce(bool_or(x.size = 'large'), false) as bulky
        from core.parcels x
       where x.order_id = o.id and (w.leg = 'pickup' or x.id in (select core.delivery_ready_parcels(o.id)))) p
   where (p_zone is null or w.cover_zone = p_zone)
     and (p_service is null or o.service = p_service)
     and (p_after_id is null or (w.sort_slot, w.waiting_since, o.id) > (p_after_slot, p_after_wait, p_after_id))
   order by w.sort_slot, w.waiting_since, o.id
   limit p_limit;
end $$;
revoke execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer) from public;
grant execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer) to fastgo_app;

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
   where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'order already has an active mission' using errcode = '55000', hint = 'alreadyAssigned'; end if;
  if v_status <> 'confirmed' and not core.delivery_waiting(p_order) then
    raise exception 'order is not assignable' using errcode = '55000', hint = 'notAssignable';
  end if;
  return query select * from core.dispatch_ranked(p_order, p_at);
end $$;
create or replace function core.run_offer_timeouts(p_at timestamptz) returns jsonb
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
  v_refused integer;
  c record;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select s.mission_offer_seconds, s.mission_refusals_alert into v_seconds, v_alert from core.pricing_settings s;

  -- a. the offers nobody answered. The order first, then the mission (the lock order of accept_mission and refuse_mission).
  for r in select m.id as mission_id, m.order_id from core.missions m
            where m.status = 'proposed' and m.end_reason is null and m.expires_at is not null and m.expires_at < p_at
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

  -- b'. the delivery offers to make again (R501, R503): as b, for an order whose delivery still waits. Excluded drivers: those who refused or let
  -- expire a delivery offer since the last delivery mission that was accepted.
  for r in select o.id as order_id from core.orders o
            where o.status in ('picked_up', 'in_transit')
              and (select m.status from core.missions m where m.order_id = o.id and m.kind = 'delivery'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1) in ('refused', 'expired')
              and (select m.expires_at is not null from core.missions m where m.order_id = o.id and m.kind = 'delivery'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1)
              and core.delivery_waiting(o.id)
            order by o.id loop
   begin
    v_order := r.order_id;
    perform 1 from core.orders o where o.id = v_order and o.status in ('picked_up', 'in_transit') for no key update skip locked;
    continue when not found;
    perform 1 from core.missions m where m.order_id = v_order and m.kind = 'delivery' for no key update;
    continue when not core.delivery_waiting(v_order);
    select m.status, m.expires_at is not null into v_last, v_has_end from core.missions m where m.order_id = v_order and m.kind = 'delivery'
     order by m.offered_at desc, m.created_at desc, m.id desc limit 1;
    continue when v_last is distinct from 'refused' and v_last is distinct from 'expired';
    continue when not v_has_end;
    v_at := core.history_time(v_order, p_at);
    for c in select x.driver_id from core.dispatch_ranked(v_order, v_at) with ordinality as x
              where x.eligible
                and not exists (select 1 from core.delivery_refusals(v_order) d where d.driver_id = x.driver_id)
              order by x.ordinality loop
      perform 1 from core.accounts a where a.id = c.driver_id and a.status = 'active' and a.role = 'driver' for share;
      continue when not found;
      perform 1 from core.driver_duty d where d.driver_id = c.driver_id for share;
      continue when cardinality(core.driver_block_reasons(c.driver_id, v_order, v_at)) > 0;
      v_expires := case when v_seconds is null then null else v_at + make_interval(secs => v_seconds) end;
      v_taken := false;
      begin
        insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at)
          values (v_order, c.driver_id, 'delivery', 'proposed', v_at, v_expires)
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
    v_skipped := v_skipped + 1;
   end;
  end loop;

  -- c. the alert of R303
  if v_alert is not null then
    for r in select m.order_id, count(*)::integer as n
               from core.missions m join core.orders o on o.id = m.order_id
              where m.kind = 'pickup' and m.status in ('refused', 'expired') and m.expires_at is not null and o.status = 'confirmed'
              group by m.order_id having count(*) >= v_alert order by m.order_id loop
     begin
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', r.n),
                             'R303:' || r.order_id, p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1; -- this order only: its alert is tried again by the next pass
     end;
    end loop;
  end if;
  -- c'. the same alert for a delivery: the refusals since the last accepted delivery mission, once per such series
  if v_alert is not null then
    for r in select o.id as order_id from core.orders o
              where o.status in ('picked_up', 'in_transit')
                and exists (select 1 from core.missions m where m.order_id = o.id and m.kind = 'delivery' and m.status in ('refused', 'expired'))
              order by o.id loop
     begin
      select count(*)::integer into v_refused from core.delivery_refusals(r.order_id) d where d.expires_at is not null;
      continue when v_refused < v_alert;
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', v_refused),
                             'R303:' || r.order_id || ':delivery:' || (select count(*) from core.missions m
                                where m.order_id = r.order_id and m.kind = 'delivery' and m.accepted_at is not null), p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1;
     end;
    end loop;
  end if;
  return jsonb_build_object('expired', v_expired, 'reoffered', v_reoffered, 'alerts', v_alerts, 'skipped', v_skipped);
end $$;

-- R501, T18: the last failed attempt allowed raises one alert per parcel: the return is proposed to staff, never made by itself.
create function core.parcel_attempts_alert() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if new.attempts >= core.delivery_attempts_max() then
    perform gestion.order_alert('attemptsExhausted', 'R501', 'agent', new.order_id,
                                jsonb_build_object('parcel_id', new.id, 'attempts', new.attempts), 'R501:parcel:' || new.id,
                                coalesce(nullif(current_setting('app.at', true), '')::timestamptz, new.updated_at));
  end if;
  return null;
end $$;
revoke execute on function core.parcel_attempts_alert() from public;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- Created by the migrator (it needs the right to run the function), which lends it for the moment it takes.
select set_config('role', 'fastgo_order_writer', true);
grant execute on function core.parcel_attempts_alert() to fastgo_migrator;
select set_config('role', 'none', true);
create trigger parcels_attempts_alert after update of status on core.parcels
  for each row when (old.status is distinct from 'delivery_failed' and new.status = 'delivery_failed')
  execute function core.parcel_attempts_alert();
select set_config('role', 'fastgo_order_writer', true);
revoke execute on function core.parcel_attempts_alert() from fastgo_migrator;
select set_config('role', 'none', true);

-- ---- cash: what an offer would collect ------------------------------------------------------------------------------------------------------
grant select (attempts) on core.parcels to fastgo_cash_writer;
grant create on schema core to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);
-- mission_cash_lines of 0035: an offer no longer counts a parcel that cannot leave: `delivery_failed`, or `at_depot` with no attempt left (R501). It stays
-- behind, so the driver who takes the other parcels does not collect it (R304 refused him for cash he would never hold).
create or replace function core.mission_cash_lines(p_mission uuid, p_collected boolean default false)
  returns table (kind text, parcel_id uuid, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select 'freight'::text, null::uuid, o.total_millimes
    from core.missions m join core.orders o on o.id = m.order_id
   where m.id = p_mission and o.total_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.order_id = o.id and e.kind = 'freight')
     and case when m.kind = 'pickup' then o.payment_mode = 'cashPickup'
              -- R607: the delivery-leg freight is collected when the first parcel is handed over (B1: a failed delivery collects nothing)
              else o.payment_mode = 'cashDelivery'
                   -- the offer needs a parcel still to deliver (nothing left to deliver, nothing to collect)
                   and exists (select 1 from core.parcels p where p.order_id = o.id
                                  and case when p_collected then p.status = 'handed_over'
                                           else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= core.delivery_attempts_max()) end) end
  union all
  select 'cod'::text, p.id, p.cod_millimes
    from core.missions m join core.parcels p on p.order_id = m.order_id
   where m.id = p_mission and m.kind = 'delivery' and p.cod_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.parcel_id = p.id and e.kind = 'cod')
     and case when p_collected then p.status = 'handed_over'
              else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= core.delivery_attempts_max()) end
$$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_cash_writer;

-- ---- the driver ----------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- Is this parcel part of this delivery mission? An offer: the parcels ready to leave. Otherwise the parcels that were on the road at some moment
-- since the acceptance: an event into or out of `in_transit` after it. A parcel settled on an earlier leg has none, and neither has one that
-- staff move meanwhile (a retry, a return); a parcel with no event at all is kept. "After" is read in the history's own order (`seq`, the
-- acceptance is written before the departure): two events of one instant still sort. The time decides only for a mission with no acceptance event.
create function core.delivery_leg_parcel(p_order uuid, p_parcel uuid, p_mission uuid, p_mission_status text, p_accepted timestamptz) returns boolean
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select case when p_mission_status = 'proposed' then p_parcel in (select core.delivery_ready_parcels(p_order))
              else coalesce((
                select bool_or('in_transit' in (e.from_status, e.to_status) and coalesce(e.seq > a.seq, e.occurred_at >= p_accepted))
                  from core.status_events e
                  left join lateral (select x.seq from core.status_events x
                         where x.order_id = p_order and x.subject_type = 'mission' and x.subject_id = p_mission and x.to_status = 'accepted'
                         limit 1) a on true
                 where e.order_id = p_order and e.subject_type = 'parcel' and e.subject_id = p_parcel), true) end
$$;
revoke execute on function core.delivery_leg_parcel(uuid, uuid, uuid, text, timestamptz) from public;

create or replace function core.accept_mission(p_mission uuid, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_order_status text;
  v_kind text;
  v_status text;
  v_expires timestamptz;
  v_offered timestamptz;
  v_on boolean;
  v_at timestamptz;
  v_n integer;
  v_p record;
begin
  if p_mission is null or p_at is null then raise exception 'p_mission and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  select o.status into v_order_status from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.expires_at, m.offered_at into v_kind, v_status, v_expires, v_offered
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  if v_status = 'accepted' then return 'replay'; end if;
  if v_status = 'expired' or (v_status = 'proposed' and v_expires is not null and p_at > v_expires) then
    raise exception 'the offer is over' using errcode = '55000', hint = 'expired';
  end if;
  if v_status <> 'proposed'
     or (v_kind = 'pickup' and v_order_status is distinct from 'confirmed')
     or (v_kind = 'delivery' and v_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
     or (v_kind = 'delivery' and not exists (select 1 from core.delivery_ready_parcels(v_order)))
     or not exists (select 1 from core.orders o join core.addresses pa on pa.id = o.pickup_address_id
                      join core.recipients r on r.id = o.recipient_id left join core.addresses ra on ra.id = r.address_id
                     where o.id = v_order and coalesce(o.departure_zone_id, pa.zone_id) is not null
                       and coalesce(o.arrival_zone_id, ra.zone_id) is not null) then
    raise exception 'the mission is not on offer' using errcode = '55000', hint = 'notOffered';
  end if;
  select d.on_duty into v_on from core.driver_duty d where d.driver_id = v_actor for share;
  if not coalesce(v_on, false) then
    raise exception 'the driver is not on duty' using errcode = '55000', hint = 'offDuty';
  end if;

  v_at := greatest(p_at, v_offered, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), p_at));
  perform set_config('app.at', v_at::text, true);
  update core.missions set status = 'accepted', accepted_at = v_at where id = p_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
    values (v_order, 'mission', p_mission, 'proposed', 'accepted', v_actor, v_at, p_at);
  if v_kind = 'pickup' then
    update core.orders set status = 'assigned' where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'order', v_order, 'confirmed', 'assigned', v_actor, v_at, p_at);
  else
    -- LIV-05, the departure (PROVISIONAL, Helmi to confirm): the ready parcels (`taken`, or `at_depot` with an attempt left, R501) leave, the order goes En route.
    -- The mission is `accepted` first: the parcels policy of the writer lets the UPDATE through only then. Each UPDATE is checked for one row.
    for v_p in select p.id, p.status from core.parcels p where p.id in (select core.delivery_ready_parcels(v_order)) order by p.id for update loop
      update core.parcels set status = 'in_transit' where id = v_p.id;
      get diagnostics v_n = row_count;
      if v_n <> 1 then raise exception 'the parcel % was not updated', v_p.id using errcode = '55000'; end if;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
        values (v_order, 'parcel', v_p.id, v_p.status, 'in_transit', v_actor, v_at, p_at);
    end loop;
    if v_order_status = 'picked_up' then
      update core.orders set status = 'in_transit' where id = v_order;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
        values (v_order, 'order', v_order, 'picked_up', 'in_transit', v_actor, v_at, p_at);
    end if;
  end if;
  return 'accepted';
end $$;
create or replace function core.driver_missions(p_statuses text[], p_after_offered timestamptz, p_after_id uuid, p_limit integer, p_at timestamptz,
                                     p_id uuid default null)
  returns table (id uuid, order_id uuid, tracking_number text, kind text, status text, offered_at timestamptz, cursor_at text,
                 expires_at timestamptz, arrived_at timestamptz, finished_at timestamptz, service text,
                 pickup_name text, pickup_street text, pickup_zone_id uuid, pickup_zone_name text, pickup_note text,
                 pickup_latitude double precision, pickup_longitude double precision, pickup_window_start timestamptz, pickup_window_end timestamptz,
                 delivery_name text, delivery_street text, delivery_zone_id uuid, delivery_zone_name text, delivery_note text,
                 delivery_latitude double precision, delivery_longitude double precision, delivery_window_start timestamptz, delivery_window_end timestamptz,
                 parcel_count integer, parcel_size text, weight_grams bigint, cash_to_collect_millimes bigint, proof_level text,
                 accepted_at timestamptz,
                 delivery_position_lat double precision, delivery_position_lng double precision, delivery_position_accuracy_m double precision,
                 delivery_position_shared_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, m.order_id, o.tracking_number, m.kind, m.status, m.offered_at,
         to_char(m.offered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         m.expires_at, m.arrived_at, m.finished_at, o.service,
         o.sender_name, pa.line, coalesce(o.departure_zone_id, pa.zone_id), dz.name,
         case when m.status = 'proposed' then null else nullif(pa.landmark, '') end,
         public.ST_Y(pa.location::public.geometry), public.ST_X(pa.location::public.geometry), o.pickup_slot_start, o.pickup_slot_end,
         case when m.status = 'proposed' then null else r.name end, coalesce(ra.line, ''), coalesce(o.arrival_zone_id, ra.zone_id), az.name,
         case when m.status = 'proposed' then null else nullif(ra.landmark, '') end, public.ST_Y(ra.location::public.geometry), public.ST_X(ra.location::public.geometry),
         -- R503: on a new try, the window the recipient picked wins over the one of the order
         coalesce(rw.start_at, o.delivery_slot_start), case when rw.start_at is null then o.delivery_slot_end else rw.end_at end,
         p.n, coalesce(p.size, 'document'), p.weight,
         nullif(case when m.kind = 'delivery' then p.cod + (case when o.payment_mode = 'cashDelivery'
                          and not core.mission_cash_recorded_elsewhere(m.id, o.id, null) then o.total_millimes else 0 end)
                     else (case when o.payment_mode = 'cashPickup' then o.total_millimes else 0 end) end, 0),
         coalesce(p.proof, 'codeOrPhotoWithPosition'), m.accepted_at,
         pos.lat, pos.lng, pos.accuracy_m, pos.shared_at
    from core.missions m
    join core.orders o on o.id = m.order_id
    join core.addresses pa on pa.id = o.pickup_address_id
    join core.recipients r on r.id = o.recipient_id
    left join core.addresses ra on ra.id = r.address_id
    left join core.zones dz on dz.id = coalesce(o.departure_zone_id, pa.zone_id)
    left join core.zones az on az.id = coalesce(o.arrival_zone_id, ra.zone_id)
    -- SUI-03 (D2): the position the recipient shared, on the delivery leg only, from `accepted` to `arrived`, while the order has not ended
    -- and the link lives (R406: the worker erases it too). No staff route reads it.
    left join core.recipient_positions pos on pos.order_id = o.id and m.kind = 'delivery' and m.status in ('accepted', 'arrived')
         and o.ended_at is null
         and exists (select 1 from core.recipient_links l where l.order_id = o.id and l.expires_at > p_at)
    cross join lateral (
      select count(*)::integer as n,
             (array['document', 'small', 'medium', 'large'])[max(case pc.size when 'document' then 1 when 'small' then 2 when 'medium' then 3 else 4 end)] as size,
             coalesce(sum(pc.weight_declared_g), 0)::bigint as weight,
             coalesce(sum(pc.cod_millimes) filter (where m.kind <> 'delivery'
                        or not core.mission_cash_recorded_elsewhere(m.id, o.id, pc.id)), 0)::bigint as cod,
             (array['codeOrPhotoWithPosition', 'codeOrSignatureAndPhoto', 'codeOrAgentPhoneWithSignatureAndPhoto'])
               [max(case pc.proof_level when 'codeOrPhotoWithPosition' then 1 when 'codeOrSignatureAndPhoto' then 2 else 3 end)] as proof
        from core.parcels pc where pc.order_id = m.order_id and pc.status <> 'canceled'
         and (m.kind <> 'delivery' or core.delivery_leg_parcel(m.order_id, pc.id, m.id, m.status, m.accepted_at))) p
    left join lateral (
      select w.start_at, w.end_at from core.parcels pw cross join lateral core.recipient_window(pw.id) w
       where m.kind = 'delivery' and pw.order_id = m.order_id and core.delivery_leg_parcel(m.order_id, pw.id, m.id, m.status, m.accepted_at)
       order by w.start_at, pw.id limit 1) rw on true
   where m.driver_id = core.app_user_id()
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
     and coalesce(o.departure_zone_id, pa.zone_id) is not null and coalesce(o.arrival_zone_id, ra.zone_id) is not null
     and (p_id is not null or (
       m.status in ('proposed', 'accepted', 'arrived')
       -- RV-23: a `proposed` mission with no end (expires_at NULL, G-32) never expires; the other states have no end to compare.
       -- "After it" (the contract): at p_at = expires_at the offer is still on, as accept and refuse say (N1 of review round 1).
       and (m.status <> 'proposed' or m.expires_at is null or m.expires_at >= p_at)
       and (m.status <> 'proposed' or o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))))
     and (p_statuses is null or m.status = any (p_statuses))
     and (p_id is null or m.id = p_id)
     and (p_after_offered is null
          or (m.offered_at, m.id) > (p_after_offered, coalesce(p_after_id, '00000000-0000-0000-0000-000000000000'::uuid)))
   order by m.offered_at, m.id
   limit p_limit
$$;
create or replace function core.driver_mission_items(p_ids uuid[], p_limit integer, p_validity_s integer, p_at timestamptz)
  returns table (mission_id uuid, parcel_id uuid, barcode text, offline_salt bytea, offline_iterations integer, offline_fingerprint text,
                 max_attempts integer, valid_until timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, p.id, coalesce(p.barcode, ''),
         case when k.ok then c.offline_salt end, case when k.ok then c.offline_iterations end, case when k.ok then c.offline_fingerprint end,
         case when k.ok then p_limit - c.failed_attempts end,
         case when k.ok then least(m.accepted_at + make_interval(secs => p_validity_s), c.expires_at) end
    from core.missions m
    join core.parcels p on p.order_id = m.order_id
         and p.status not in ('canceled') and (m.kind = 'pickup' or p.status not in ('to_collect', 'taken', 'at_depot'))
         and (m.kind <> 'delivery' or core.delivery_leg_parcel(m.order_id, p.id, m.id, m.status, m.accepted_at))
    left join core.delivery_codes c on c.parcel_id = p.id
    cross join lateral (
      select (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and p.status = 'in_transit'
              and c.offline_salt is not null and c.failed_attempts < p_limit and c.expires_at > p_at
              and m.accepted_at + make_interval(secs => p_validity_s) > p_at
              and not exists (select 1 from core.proof_attempts a where a.parcel_id = p.id and a.mission_id = m.id and a.verdict = 'rejected' and a.reason = 'codeInvalid')) as ok) k
   where m.id = any (p_ids) and m.driver_id = core.app_user_id() and m.status in ('accepted', 'arrived', 'finished')
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
   order by m.id, p.position, p.id
$$;
-- R401 on a new try: the gate of 0050 looked at every proof the parcel ever had, so one wrong code checked offline on the first try closed the
-- second one for good. A new try has a new driver mission and a new code: only the proofs of THIS mission close it, and its alerts are
-- its own (one per parcel, mission and reason: with one per parcel for ever, the agent never heard of the second driver, and R404 did not count
-- him). Bodies of 0050 with three changes: the gate, the alert keys, and which mission of the driver a proof belongs to.
create or replace function core.parcel_proof(p_parcel uuid, p_event uuid, p_occurred_at timestamptz, p_client_sent_at timestamptz,
                                  p_lat double precision, p_lng double precision, p_accuracy double precision,
                                  p_code_hash text, p_offline boolean, p_offline_failed integer, p_limit integer, p_validity_s integer,
                                  p_skew_s integer, p_at timestamptz)
  returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_mid uuid;
  v_mstatus text;
  v_accepted timestamptz;
  v_arrived timestamptz;
  v_finished timestamptz;
  v_ostatus text;
  v_oended timestamptz;
  v_pstatus text;
  v_dc record;
  v_prior record;
  v_ended timestamptz;
  v_left integer;
  v_count integer;
  v_time timestamptz;
  v_event_time timestamptz;
  v_loc public.geography;
  v_untrusted boolean;
  v_reason text;
  v_ok boolean;
  v_proof uuid;
  v_attempt uuid := gen_random_uuid();
  v_n integer;
  v_prev timestamptz;
  v_valid_until timestamptz;
  v_total integer;
  v_handed integer;
  v_final integer;
begin
  if p_parcel is null or p_event is null or p_occurred_at is null or p_client_sent_at is null or p_code_hash is null or p_offline is null
     or p_offline_failed is null or p_limit is null or p_validity_s is null or p_skew_s is null or p_at is null then
    raise exception 'every argument but the position is required' using errcode = 'null_value_not_allowed';
  end if;
  if p_offline_failed < 0 or p_limit < 1 then raise exception 'p_offline_failed >= 0 and p_limit >= 1' using errcode = '22023', hint = 'offline_failed_attempts'; end if;
  if (p_lat is null) <> (p_lng is null) or (p_lat is null) <> (p_accuracy is null)
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 or p_accuracy < 0 then
    raise exception 'the position is lat, lng and accuracy together, in range' using errcode = '22023', hint = 'position';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;

  -- 2. the parcel, through the orders the caller works on (the policies of the writer); his delivery mission of it: the live one, else the latest.
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  select m.id into v_mid from core.missions m where m.order_id = v_order and m.driver_id = v_actor and m.kind = 'delivery'
   -- two tries by one driver: the proof belongs to a mission he had accepted when he made it (a late or repeated proof of the first try)
   order by coalesce(m.accepted_at <= p_occurred_at, false) desc, (m.status in ('accepted', 'arrived')) desc, (m.accepted_at is not null) desc,
            m.offered_at desc limit 1;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  -- LOCK ORDER (0033): the order, the mission, then the parcels in id order, then the code row.
  select o.status, o.ended_at into v_ostatus, v_oended from core.orders o where o.id = v_order for no key update;
  select m.status, m.accepted_at, m.arrived_at, m.finished_at into v_mstatus, v_accepted, v_arrived, v_finished
    from core.missions m where m.id = v_mid and m.driver_id = v_actor for update;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
  select p.status into v_pstatus from core.parcels p where p.id = p_parcel;
  select c.id, c.code_hash, c.failed_attempts, c.expires_at into v_dc from core.delivery_codes c where c.parcel_id = p_parcel for update;

  -- The time, the last line of the 400 (the API refused these first). A mission that was never accepted has no proof to take.
  if v_accepted is null then raise exception 'the mission was never accepted' using errcode = '55000', hint = 'illegalMove'; end if;
  if p_occurred_at < v_accepted or p_occurred_at > p_at + make_interval(secs => p_skew_s) then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;

  -- 3, 4. replay by event id (per driver), before any state check
  select a.parcel_id, a.occurred_at, a.verdict, a.reason, a.attempts_left into v_prior
    from core.proof_attempts a where a.driver_id = v_actor and a.client_event_id = p_event;
  if found then
    if v_prior.parcel_id = p_parcel and v_prior.occurred_at = p_occurred_at then
      return jsonb_build_object('outcome', v_prior.verdict, 'reason', v_prior.reason, 'attempts_left', v_prior.attempts_left,
                                'mission_status', v_mstatus);
    end if;
    raise exception 'the event id was used for another proof' using errcode = '55000', hint = 'eventReused';
  end if;

  v_untrusted := abs(extract(epoch from (p_client_sent_at - p_at))) > p_skew_s;
  v_time := least(p_occurred_at, p_at);
  -- The history reads in order: a queued proof never writes before the last event of the order.
  v_event_time := greatest(v_time, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), v_time));
  -- The floor of an offline proof: the driver's latest event of ALL his orders (the contract: "never before the driver's previous event"): his
  -- proof attempts on any parcel and his history rows (arrivals, pickups, failures, proofs), never before this arrival or this acceptance.
  v_prev := greatest(coalesce(v_arrived, v_accepted), v_accepted,
                     coalesce((select max(a.occurred_at) from core.proof_attempts a where a.driver_id = v_actor), v_accepted),
                     coalesce((select max(e.occurred_at) from core.status_events e where e.actor_id = v_actor), v_accepted));
  v_loc := case when p_lat is null then null else public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography end;
  perform set_config('app.at', p_at::text, true);

  -- 5. a state that no longer allows the proof
  if v_ostatus = 'canceled' or v_mstatus <> 'arrived' or v_pstatus <> 'in_transit' then
    if not p_offline or v_mstatus in ('proposed', 'refused', 'expired', 'accepted') then
      raise exception 'the proof is not allowed in this state' using errcode = '55000', hint = 'illegalMove';
    end if;
    -- When the state ended: the cancel, the finish of the mission, the move of the parcel out of `in_transit` (the earliest that applies).
    v_ended := least(case when v_ostatus = 'canceled' then v_oended end, v_finished,
                     (select max(e.occurred_at) from core.status_events e
                       where e.subject_type = 'parcel' and e.subject_id = p_parcel and e.from_status = 'in_transit'));
    if v_ended is null then raise exception 'the proof is not allowed in this state' using errcode = '55000', hint = 'illegalMove'; end if;
    v_proof := gen_random_uuid();
    if p_occurred_at > v_ended then
      -- captured after the end: no compare, no count
      insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', false, v_time, v_loc);
      insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                       offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
        values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, p_offline_failed, v_untrusted, 'rejected', 'missionEnded', v_proof);
      perform core.driver_proof_alert('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'missionEnded'),
                'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:missionEnded', p_at);
      return jsonb_build_object('outcome', 'rejected', 'reason', 'missionEnded', 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
    -- captured before the end, received after: the time checks, then the code; stored with the result; no state change, no count, no gate.
    v_reason := null;
    v_valid_until := least(v_accepted + make_interval(secs => p_validity_s), v_dc.expires_at);
    if p_occurred_at < v_prev or p_occurred_at > v_valid_until then v_reason := 'timeOutOfWindow';
    elsif v_untrusted then v_reason := 'clockUntrusted'; end if;
    v_ok := v_reason is null and v_dc.code_hash is not null and core.ct_equal(p_code_hash, v_dc.code_hash);
    insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', coalesce(v_ok, false), v_time, v_loc);
    v_reason := coalesce(v_reason, 'stateChanged');
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, p_offline_failed, v_untrusted, 'rejected', v_reason, v_proof);
    perform core.driver_proof_alert(case when v_reason = 'stateChanged' then 'proofStateChanged' else 'proofRejected' end,
              case when v_reason = 'stateChanged' then 'R407' else 'R402' end, 'agent', v_actor, 'parcel', p_parcel::text,
              jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- The code row: every parcel of a delivery has one (the API makes it at the acceptance); a missing one cannot be proved.
  if v_dc.id is null then raise exception 'the parcel has no code' using errcode = '55000', hint = 'illegalMove'; end if;

  -- 6. the gate of R401: a proof rejected with `codeInvalid`, or the count at the limit. An ONLINE proof with a code that has expired is for an agent
  --    too; offline, the expiry is a time check of step 7 (`timeOutOfWindow` when captured after it).
  if exists (select 1 from core.proof_attempts a where a.parcel_id = p_parcel and a.mission_id = v_mid and a.verdict = 'rejected' and a.reason = 'codeInvalid')
     or v_dc.failed_attempts >= p_limit or (not p_offline and p_at > v_dc.expires_at) then
    if not p_offline and p_at > v_dc.expires_at and v_dc.failed_attempts < p_limit then
      -- the code is dead: an agent hears of the parcel (R401), once
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'codeExpired'),
                'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    end if;
    return jsonb_build_object('outcome', 'gate', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;

  -- 7. the count and the compare. The phone's own failures are added for every proof sent (capped at the limit: a bigger number says nothing more).
  v_left := p_limit - v_dc.failed_attempts;
  v_count := v_dc.failed_attempts + least(p_offline_failed, p_limit);

  if p_offline then
    -- The time checks come first and make no compare (the reason would be an oracle): not before the arrival or the acceptance, not before the
    -- driver's previous event (any order), not after `valid_until` (the acceptance plus the offline validity, cut at the code's expiry: the value of `offline_check`); then the phone's clock.
    v_valid_until := least(v_accepted + make_interval(secs => p_validity_s), v_dc.expires_at);
    if p_occurred_at < v_prev or p_occurred_at > v_valid_until then v_reason := 'timeOutOfWindow';
    elsif v_untrusted then v_reason := 'clockUntrusted';
    else v_reason := null; end if;
    if v_reason is not null then
      update core.delivery_codes set failed_attempts = v_count where id = v_dc.id;
      v_proof := gen_random_uuid();
      insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', false, v_time, v_loc);
      insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                       offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
        values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, p_offline_failed, v_untrusted, 'rejected', v_reason, v_proof);
      perform core.driver_proof_alert('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', v_reason),
                'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
      return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
  end if;

  -- At or over the attempts the server has left: a tampered app (R404). Offline: the rejected path; online: an agent.
  if least(p_offline_failed, p_limit) >= v_left then
    update core.delivery_codes set failed_attempts = v_count where id = v_dc.id;
    if p_offline then
      v_proof := gen_random_uuid();
      insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', false, v_time, v_loc);
      insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                       offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
        values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, p_offline_failed, v_untrusted, 'rejected', 'codeInvalid', v_proof);
      perform core.driver_proof_alert('proofTampered', 'R404', 'operations', v_actor, 'parcel', p_parcel::text, jsonb_build_object('offline_failed_attempts', p_offline_failed),
                'proof:' || p_parcel::text || ':' || v_mid::text || ':tampered', p_at);
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
      return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, attempts_left)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted, 'agentRequired', 0);
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'agentRequired', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;

  v_ok := core.ct_equal(p_code_hash, v_dc.code_hash);
  if v_ok then
    update core.delivery_codes set failed_attempts = v_count where id = v_dc.id;
    v_proof := gen_random_uuid();
    insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', true, v_time, v_loc);
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, proof_id)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, p_offline, p_offline_failed, v_untrusted, 'verified', v_proof);
    update core.parcels set status = 'handed_over' where id = p_parcel;
    get diagnostics v_n = row_count;
    if v_n <> 1 then raise exception 'the parcel was not updated' using errcode = '55000'; end if;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at, location, accuracy_m, clock_untrusted)
      values (v_order, 'parcel', p_parcel, 'in_transit', 'handed_over', v_actor, v_event_time, p_at, v_loc, p_accuracy, v_untrusted);
    -- The mission finishes when no parcel of the order is still on the road (each is settled: handed over, failed, lost, or an agent's decision).
    if not exists (select 1 from core.parcels p where p.order_id = v_order and p.status = 'in_transit') then
      update core.missions set status = 'finished', finished_at = v_event_time where id = v_mid;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
        values (v_order, 'mission', v_mid, 'arrived', 'finished', v_actor, v_event_time, p_at);
      v_mstatus := 'finished';
    end if;
    -- The order: its parcels are all in a final state (handed over, returned, lost; not the canceled ones): delivered, or delivered in part.
    select count(*), count(*) filter (where p.status = 'handed_over'), count(*) filter (where p.status in ('handed_over', 'returned', 'lost'))
      into v_total, v_handed, v_final from core.parcels p where p.order_id = v_order and p.status <> 'canceled';
    if v_total > 0 and v_final = v_total and v_ostatus = 'in_transit' then
      update core.orders set status = case when v_handed = v_total then 'delivered' else 'partially_delivered' end where id = v_order;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
        values (v_order, 'order', v_order, 'in_transit', case when v_handed = v_total then 'delivered' else 'partially_delivered' end,
                v_actor, v_event_time, p_at);
    end if;
    -- R403: a proof far from the delivery address still passes; the alert goes out in the same transaction.
    perform core.proof_far_alert(p_parcel, v_actor, p_event, v_loc, p_accuracy, p_at);
    return jsonb_build_object('outcome', 'verified', 'reason', null, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- A wrong code: it counts (the phone's failures and this guess), whether the phone checked it or not.
  v_count := v_count + 1;
  update core.delivery_codes set failed_attempts = v_count where id = v_dc.id;
  if p_offline then
    v_proof := gen_random_uuid();
    insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location) values (v_proof, p_parcel, 'code', false, v_time, v_loc);
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, p_offline_failed, v_untrusted, 'rejected', 'codeInvalid', v_proof);
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
  end if;
  insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                   offline_failed_attempts, clock_untrusted, verdict, attempts_left)
    values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted,
            case when v_count >= p_limit then 'agentRequired' else 'codeInvalid' end, greatest(p_limit - v_count, 0));
  if v_count >= p_limit then
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'agentRequired', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;
  return jsonb_build_object('outcome', 'codeInvalid', 'reason', null, 'attempts_left', p_limit - v_count, 'mission_status', v_mstatus);
end $$;

create or replace function core.parcel_proof_images(p_parcel uuid, p_event uuid, p_occurred_at timestamptz, p_client_sent_at timestamptz,
                                         p_lat double precision, p_lng double precision, p_accuracy double precision,
                                         p_kind text, p_photo uuid, p_sig uuid, p_limit integer,
                                         p_skew_s integer, p_at timestamptz)
  returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_mid uuid;
  v_mstatus text;
  v_accepted timestamptz;
  v_arrived timestamptz;
  v_finished timestamptz;
  v_ostatus text;
  v_oended timestamptz;
  v_pstatus text;
  v_level text;
  v_dc record;
  v_prior record;
  v_ph record;
  v_ended timestamptz;
  v_time timestamptz;
  v_event_time timestamptz;
  v_loc public.geography;
  v_untrusted boolean;
  v_reason text;
  v_proof uuid;
  v_attempt uuid := gen_random_uuid();
  v_n integer;
  v_prev timestamptz;
  v_total integer;
  v_handed integer;
  v_final integer;
  v_field text;
  v_id uuid;
begin
  if p_parcel is null or p_event is null or p_occurred_at is null or p_client_sent_at is null or p_kind is null or p_photo is null
     or p_limit is null or p_skew_s is null or p_at is null then
    raise exception 'every argument but the position and the signature is required' using errcode = 'null_value_not_allowed';
  end if;
  if p_kind not in ('photo', 'signatureAndPhoto') or (p_kind = 'photo') <> (p_sig is null) or p_limit < 1 then
    raise exception 'p_kind is photo (no signature) or signatureAndPhoto (a signature), p_limit >= 1' using errcode = '22023', hint = 'kind';
  end if;
  if (p_lat is null) <> (p_lng is null) or (p_lat is null) <> (p_accuracy is null)
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 or p_accuracy < 0 then
    raise exception 'the position is lat, lng and accuracy together, in range' using errcode = '22023', hint = 'position';
  end if;
  if p_kind = 'photo' and p_lat is null then
    raise exception 'a photo proof needs the position' using errcode = '22023', hint = 'positionRequired';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;

  -- 2. the parcel and the caller's delivery mission of it (as parcel_proof)
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  select m.id into v_mid from core.missions m where m.order_id = v_order and m.driver_id = v_actor and m.kind = 'delivery'
   -- two tries by one driver: the proof belongs to a mission he had accepted when he made it (a late or repeated proof of the first try)
   order by coalesce(m.accepted_at <= p_occurred_at, false) desc, (m.status in ('accepted', 'arrived')) desc, (m.accepted_at is not null) desc,
            m.offered_at desc limit 1;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  -- LOCK ORDER (0033): the order, the mission, then the parcels in id order, then the code row.
  select o.status, o.ended_at into v_ostatus, v_oended from core.orders o where o.id = v_order for no key update;
  select m.status, m.accepted_at, m.arrived_at, m.finished_at into v_mstatus, v_accepted, v_arrived, v_finished
    from core.missions m where m.id = v_mid and m.driver_id = v_actor for update;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
  select p.status, p.proof_level into v_pstatus, v_level from core.parcels p where p.id = p_parcel;
  select c.id, c.failed_attempts into v_dc from core.delivery_codes c where c.parcel_id = p_parcel for update;

  if v_accepted is null then raise exception 'the mission was never accepted' using errcode = '55000', hint = 'illegalMove'; end if;
  if p_occurred_at < v_accepted or p_occurred_at > p_at + make_interval(secs => p_skew_s) then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;

  -- 3, 4. replay by event id (per driver), before any state check
  select a.parcel_id, a.occurred_at, a.verdict, a.reason, a.attempts_left into v_prior
    from core.proof_attempts a where a.driver_id = v_actor and a.client_event_id = p_event;
  if found then
    if v_prior.parcel_id = p_parcel and v_prior.occurred_at = p_occurred_at then
      return jsonb_build_object('outcome', v_prior.verdict, 'reason', v_prior.reason, 'attempts_left', v_prior.attempts_left,
                                'mission_status', v_mstatus);
    end if;
    raise exception 'the event id was used for another proof' using errcode = '55000', hint = 'eventReused';
  end if;

  -- 5a. what only the database knows (400): the images are the caller's, of this delivery mission, unused, and not the same twice
  if p_sig is not null and p_sig = p_photo then
    raise exception 'the same photo twice' using errcode = '22023', hint = 'photoUsed:photo_id';
  end if;
  for v_field, v_id in select t.f, t.i from (values ('signature_photo_id', p_sig), ('photo_id', p_photo)) as t (f, i) where t.i is not null loop
    select ph.used_at into v_ph from core.mission_photos ph where ph.id = v_id and ph.driver_id = v_actor and ph.mission_id = v_mid for update;
    if not found then raise exception 'photo unknown or of another mission' using errcode = '22023', hint = 'unknownPhoto:' || v_field; end if;
    if v_ph.used_at is not null then raise exception 'photo already used' using errcode = '22023', hint = 'photoUsed:' || v_field; end if;
  end loop;
  -- 5b. the kind the parcel's level takes (regles.md section 4: the strongest proof wins). Cash on delivery needs an agent without a code.
  if not (case v_level when 'codeOrPhotoWithPosition' then true when 'codeOrSignatureAndPhoto' then p_kind = 'signatureAndPhoto' else false end) then
    return jsonb_build_object('outcome', 'kindNotAllowed', 'reason', null, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  v_untrusted := abs(extract(epoch from (p_client_sent_at - p_at))) > p_skew_s;
  v_time := least(p_occurred_at, p_at);
  v_event_time := greatest(v_time, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), v_time));
  v_prev := greatest(coalesce(v_arrived, v_accepted), v_accepted,
                     coalesce((select max(a.occurred_at) from core.proof_attempts a where a.driver_id = v_actor), v_accepted),
                     coalesce((select max(e.occurred_at) from core.status_events e where e.actor_id = v_actor), v_accepted));
  v_loc := case when p_lat is null then null else public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography end;
  perform set_config('app.at', p_at::text, true);

  -- 5. a state that no longer allows the proof: the phone may have queued it, so the offline rules apply to every proof without a code,
  --    but not the validity cap of the offline check (PROVISIONAL, lead ruling): a photo is no code, and the window is not a limit for it
  if v_ostatus = 'canceled' or v_mstatus <> 'arrived' or v_pstatus <> 'in_transit' then
    if v_mstatus in ('proposed', 'refused', 'expired', 'accepted') then
      raise exception 'the proof is not allowed in this state' using errcode = '55000', hint = 'illegalMove';
    end if;
    v_ended := least(case when v_ostatus = 'canceled' then v_oended end, v_finished,
                     (select max(e.occurred_at) from core.status_events e
                       where e.subject_type = 'parcel' and e.subject_id = p_parcel and e.from_status = 'in_transit'));
    if v_ended is null then raise exception 'the proof is not allowed in this state' using errcode = '55000', hint = 'illegalMove'; end if;
    if p_occurred_at > v_ended then
      v_reason := 'missionEnded';
    elsif p_occurred_at < v_prev then v_reason := 'timeOutOfWindow';
    elsif v_untrusted then v_reason := 'clockUntrusted';
    else v_reason := 'stateChanged'; end if;
    v_proof := core.store_image_proofs(p_parcel, p_sig, p_photo, v_time, v_loc, p_at);
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, 0, v_untrusted, 'rejected', v_reason, v_proof);
    perform core.driver_proof_alert(case when v_reason = 'stateChanged' then 'proofStateChanged' else 'proofRejected' end,
            case when v_reason = 'stateChanged' then 'R407' else 'R402' end, 'agent', v_actor, 'parcel', p_parcel::text,
            jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- 6. the gate of R401 applies to every kind: a wrong code was rejected for this parcel, or the count is at the limit
  if exists (select 1 from core.proof_attempts a where a.parcel_id = p_parcel and a.mission_id = v_mid and a.verdict = 'rejected' and a.reason = 'codeInvalid')
     or coalesce(v_dc.failed_attempts, 0) >= p_limit then
    return jsonb_build_object('outcome', 'gate', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;

  -- 7. the time checks (no compare, no count)
  if p_occurred_at < v_prev then v_reason := 'timeOutOfWindow';
  elsif v_untrusted then v_reason := 'clockUntrusted';
  else v_reason := null; end if;
  v_proof := core.store_image_proofs(p_parcel, p_sig, p_photo, v_time, v_loc, p_at);
  if v_reason is not null then
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, reason, proof_id)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, 0, v_untrusted, 'rejected', v_reason, v_proof);
    perform core.driver_proof_alert('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', v_reason),
                                    'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- verified: the same moves as a right code
  insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                   offline_failed_attempts, clock_untrusted, verdict, proof_id)
    values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, true, 0, v_untrusted, 'verified', v_proof);
  update core.parcels set status = 'handed_over' where id = p_parcel;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'the parcel was not updated' using errcode = '55000'; end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at, location, accuracy_m, clock_untrusted)
    values (v_order, 'parcel', p_parcel, 'in_transit', 'handed_over', v_actor, v_event_time, p_at, v_loc, p_accuracy, v_untrusted);
  if not exists (select 1 from core.parcels p where p.order_id = v_order and p.status = 'in_transit') then
    update core.missions set status = 'finished', finished_at = v_event_time where id = v_mid;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'mission', v_mid, 'arrived', 'finished', v_actor, v_event_time, p_at);
    v_mstatus := 'finished';
  end if;
  select count(*), count(*) filter (where p.status = 'handed_over'), count(*) filter (where p.status in ('handed_over', 'returned', 'lost'))
    into v_total, v_handed, v_final from core.parcels p where p.order_id = v_order and p.status <> 'canceled';
  if v_total > 0 and v_final = v_total and v_ostatus = 'in_transit' then
    update core.orders set status = case when v_handed = v_total then 'delivered' else 'partially_delivered' end where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'order', v_order, 'in_transit', case when v_handed = v_total then 'delivered' else 'partially_delivered' end,
              v_actor, v_event_time, p_at);
  end if;
  perform core.proof_far_alert(p_parcel, v_actor, p_event, v_loc, p_accuracy, p_at);
  return jsonb_build_object('outcome', 'verified', 'reason', null, 'attempts_left', null, 'mission_status', v_mstatus);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the data already there -----------------------------------------------------------------------------------------------------------------
select set_config('role', 'fastgo_order_writer', true);
-- A parcel already back at the depot keeps no code.
delete from core.delivery_codes c where c.parcel_id in (select p.id from core.parcels p where p.status = 'at_depot');
-- #436: the delivery missions already stuck (accepted or arrived, nothing in transit) are ended at the time of the order's last event, by the
-- system, and their cash is recorded. An offer with nothing left to take is withdrawn (close_empty_delivery keeps the others).
do $$
declare
  r record;
begin
  for r in select m.order_id, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = m.order_id), m.accepted_at, m.offered_at) as at
             from core.missions m
            where m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null
              and (m.status = 'proposed' or not exists (select 1 from core.parcels p where p.order_id = m.order_id and p.status = 'in_transit'))
            order by m.order_id loop
    perform 1 from core.orders o where o.id = r.order_id for no key update;
    perform core.close_empty_delivery(r.order_id, r.at, null);
  end loop;
end $$;
select set_config('role', 'none', true);
