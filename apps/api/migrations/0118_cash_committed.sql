-- R304, D8 ("Aucun dépassement sans accord du responsable", RA14, #489), LIV-05: the cash ceiling at the end of a pickup, and the missions
-- already given. (1) The ceiling counts held + committed + this mission: `committed` is what the driver's other active missions will bring in.
-- (2) `pickedUp` makes no delivery mission when that leg collects cash and R304 blocks the driver: the order waits in the dispatch queue.
-- (3) The queue says who still has the parcels.
--
-- Replaced functions, each from its latest body, changed only for this; each by its owner (pattern of 0055). Time is `p_at` (RV-08).
-- * `gestion.cash_offer` (0117): `committed_millimes` in the answer and in the ceiling test.
-- * `gestion.cash_blocked_system` (0117): same signature and errors; it now calls `gestion.cash_blocked_leg`, so it takes the driver's cash
--   lock EXCLUSIVE (shared before): two offers to one driver at once must not each miss the other.
-- * `gestion.approve_cash_ceiling` (0117): the approved total includes the committed cash.
-- * `core.mission_picked_up` (0037): reads R304 for the delivery leg; answers `finishedToDispatch` / `replayToDispatch` when not offered.
-- * `core.dispatch_queue` (0097): one more column, `held_by` (dropped and created again: the result type changes).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer, fastgo_cash_writer and fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- (1) cash ------------------------------------------------------------------------------------------------------------------------------
grant select (expires_at) on core.missions to fastgo_cash_writer;
grant usage on schema gestion to fastgo_driver_writer;
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- What the driver's OTHER active missions of a segment will still bring in (not the leg `p_order` + `p_kind`, the one being judged). An offer
-- past its end does not count. A started mission also counts the parcels handed over whose cash is recorded only when it finishes (cash in his
-- hands, not yet in `cash_held`); `order_cash_lines` leaves out every recorded entry, so nothing counts twice. The COD of a parcel still
-- `taken` or `at_depot` under a started delivery is not on the road with him.
create function gestion.cash_committed(p_driver uuid, p_segment text, p_order uuid, p_kind text, p_at timestamptz) returns bigint
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(sum(l.amount), 0)::bigint
    from core.missions m
    join core.orders o on o.id = m.order_id
   cross join lateral (
     select f.kind, f.parcel_id, f.amount from core.order_cash_lines(m.order_id, m.kind, false) f
      where not (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and f.kind = 'cod'
                 and exists (select 1 from core.parcels p where p.id = f.parcel_id and p.status in ('taken', 'at_depot')))
     union
     select g.kind, g.parcel_id, g.amount from core.order_cash_lines(m.order_id, m.kind, true) g
      where m.status in ('accepted', 'arrived')) l
   where m.driver_id = p_driver and m.end_reason is null
     and (m.status in ('accepted', 'arrived') or (m.status = 'proposed' and (m.expires_at is null or m.expires_at >= p_at)))
     and case when o.owner_company_id is not null then 'b2b' else 'b2c' end = p_segment
     and not (m.order_id = p_order and m.kind = p_kind)
$$;
revoke execute on function gestion.cash_committed(uuid, text, uuid, text, timestamptz) from public;

create or replace function gestion.cash_offer(p_driver uuid, p_order uuid, p_kind text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_segment text;
  v_to_collect bigint;
  v_held bigint;
  v_committed bigint;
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
  v_committed := gestion.cash_committed(p_driver, v_segment, p_order, p_kind, p_at);
  return jsonb_build_object('segment', v_segment, 'held_millimes', v_held, 'committed_millimes', v_committed,
    'to_collect_millimes', v_to_collect, 'ceiling_millimes', v_ceiling,
    'blocked', case when v_oldest is not null and p_at >= gestion.cash_due_at(v_oldest, v_cutoff) then 'cashNotRemitted'
                    when v_held + v_committed + v_to_collect > v_ceiling then 'cashCeiling' end);
end $$;

-- R304 before an offer of one leg to one driver: null when it collects nothing or nothing blocks, else the reason. It takes the driver's cash
-- lock EXCLUSIVE until the end of the transaction: a second offer waits, then counts this one. Volatile: the read after the lock sees what
-- the holder of the lock committed.
create function gestion.cash_blocked_leg(p_driver uuid, p_order uuid, p_kind text, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if not exists (select 1 from core.order_cash_lines(p_order, p_kind, false)) then return null; end if;
  perform gestion.cash_lock_driver(p_driver);
  return gestion.cash_offer(p_driver, p_order, p_kind, p_at) ->> 'blocked';
end $$;
revoke execute on function gestion.cash_blocked_leg(uuid, uuid, text, timestamptz) from public;
grant execute on function gestion.cash_blocked_leg(uuid, uuid, text, timestamptz) to fastgo_order_writer, fastgo_driver_writer;

create or replace function gestion.cash_blocked_system(p_driver uuid, p_mission uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_order uuid;
  v_kind text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select m.order_id, m.kind into v_order, v_kind from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  return gestion.cash_blocked_leg(p_driver, v_order, v_kind, p_at);
end $$;

create or replace function gestion.approve_cash_ceiling(p_mission uuid, p_reason text, p_total bigint, p_via text, p_at timestamptz) returns void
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
  v_total := (v_offer ->> 'held_millimes')::bigint + (v_offer ->> 'committed_millimes')::bigint + (v_offer ->> 'to_collect_millimes')::bigint;
  if v_total > p_total then
    raise exception 'the total is above the approved one' using errcode = 'DR304', hint = 'cashApprovalOutdated';
  end if;
  select o.tracking_number into v_tracking from core.orders o where o.id = v_order;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (core.app_user_id(), v_role, 'cashCeilingApproved', 'mission', p_mission::text,
          (v_offer - 'blocked') || jsonb_build_object('driver_id', v_driver, 'order_id', v_order, 'tracking_number', v_tracking, 'via', p_via,
                                                      'reason', p_reason, 'total_millimes', v_total, 'approved_total_millimes', p_total));
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- (2) the end of a pickup -----------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- `pickedUp` (LIV-04, R502 side): arrived -> finished on a pickup mission. The scanned parcels (barcodes) go `to_collect -> taken`, the
-- parcels of the order still `to_collect` go to `canceled` ("colis jamais remis au livreur", regles.md), the order goes `assigned ->
-- picked_up`, and the delivery mission is created `proposed` for the SAME driver (Helmi's ruling: the pickup driver delivers by default)
-- unless R304 blocks him for that leg. The depot route is not read here.
-- Returns 'finished' or 'replay'; 'finishedToDispatch' or 'replayToDispatch' when the delivery is not offered to him.
create or replace function core.mission_picked_up(p_mission uuid, p_event uuid, p_occurred_at timestamptz, p_barcodes text[],
                                       p_lat double precision, p_lng double precision, p_accuracy double precision,
                                       p_untrusted boolean, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_order_status text;
  v_kind text;
  v_status text;
  v_accepted timestamptz;
  v_prior record;
  v_n integer;
  v_time timestamptz;
  v_loc public.geography;
  v_new uuid;
  v_offered boolean := true;
  r record;
begin
  if p_mission is null or p_event is null or p_occurred_at is null or p_barcodes is null or p_untrusted is null or p_at is null then
    raise exception 'p_mission, p_event, p_occurred_at, p_barcodes, p_untrusted and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- The last line (RV-22): the API refused these first, with a 400 on `parcels` or `position`.
  if cardinality(p_barcodes) < 1 or array_position(p_barcodes, null) is not null or exists (select 1 from unnest(p_barcodes) b where b = '') then
    raise exception 'parcels: at least one barcode, none empty' using errcode = '22023', hint = 'parcels';
  end if;
  if (select count(distinct b) from unnest(p_barcodes) b) <> cardinality(p_barcodes) then
    raise exception 'parcels: a barcode named twice' using errcode = '22023', hint = 'duplicate';
  end if;
  if (p_lat is null) <> (p_lng is null) or (p_lat is null) <> (p_accuracy is null)
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 or p_accuracy < 0 then
    raise exception 'the position is lat, lng and accuracy together, in range' using errcode = '22023', hint = 'position';
  end if;
  -- RV-19, RV-20: as accept_mission, FOR SHARE and first.
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  select o.status into v_order_status from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.accepted_at into v_kind, v_status, v_accepted
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  -- 1. a mission that never takes an event
  if v_status in ('proposed', 'refused', 'expired') then
    raise exception 'a mission % cannot take this event', v_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 2. replay by event, after the locks
  select e.subject_id, e.client_event_type, e.occurred_at, e.received_at into v_prior
    from core.status_events e where e.actor_id = v_actor and e.client_event_id = p_event;
  if found then
    if v_prior.subject_id = p_mission and v_prior.client_event_type = 'pickedUp'
       and v_prior.occurred_at = least(p_occurred_at, v_prior.received_at) then
      -- the delivery was offered when a delivery mission of this order exists for him (also one the dispatcher gave him since)
      perform 1 from core.missions m where m.order_id = v_order and m.kind = 'delivery' and m.driver_id = v_actor;
      return case when found then 'replay' else 'replayToDispatch' end;
    end if;
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  -- 3. the thread
  if v_status <> 'arrived' or v_kind <> 'pickup' or v_order_status <> 'assigned' then
    raise exception 'a % % mission of an order % cannot be picked up', v_status, v_kind, v_order_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 4. the time (5 minutes = MISSION_EVENT_MAX_SKEW_MS). Bounded by the acceptance only, as the contract says (createMissionEvent): it is
  -- not compared with `arrived_at`. That is itself an `occurred_at` (clamped to the reception), and events queued offline (LIV-10) or taken
  -- on two clocks can reach the server a few seconds out of order; refusing them would lose a real pickup. A tighter bound is a contract change.
  if p_occurred_at < v_accepted or p_occurred_at > p_at + interval '5 minutes' then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;
  -- 5. the barcodes: each one a parcel of this order (the parcels are locked, in id order, whoever scans the others)
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
  for r in select b.code, b.ord from unnest(p_barcodes) with ordinality as b (code, ord) order by b.ord loop
    if not exists (select 1 from core.parcels p where p.order_id = v_order and p.barcode = r.code) then
      raise exception 'parcels: unknown barcode' using errcode = '22023', hint = 'unknownBarcode';
    end if;
  end loop;
  -- 6. each scanned parcel is still `to_collect`
  for r in select b.code, b.ord from unnest(p_barcodes) with ordinality as b (code, ord) order by b.ord loop
    if (select p.status from core.parcels p where p.order_id = v_order and p.barcode = r.code) <> 'to_collect' then
      raise exception 'parcels[%] is not to collect', r.ord - 1 using errcode = '55000', hint = 'parcelState:' || (r.ord - 1)::text;
    end if;
  end loop;

  v_time := least(p_occurred_at, p_at);
  v_loc := case when p_lat is null then null else public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography end;
  perform set_config('app.at', p_at::text, true);
  -- The mission's row carries the event id; the same id on another event that committed meanwhile ends here, nothing written yet.
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                  client_event_id, client_event_type, location, accuracy_m, clock_untrusted)
    values (v_order, 'mission', p_mission, 'arrived', 'finished', v_actor, v_time, p_at, p_event, 'pickedUp', v_loc, p_accuracy, p_untrusted)
    on conflict (actor_id, client_event_id) where client_event_id is not null do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  -- The parcels first, then the mission (B1). The parcels policy lets the writer update them only while the caller's pickup mission of the
  -- order is `arrived`: finishing the mission first would make every UPDATE below change 0 rows without an error (RV-21), and the history
  -- would no longer match the rows. Each UPDATE is checked for one row. `p.barcode = any (p_barcodes)` is NULL for a parcel with no
  -- barcode, and `case when NULL` takes the else branch: a parcel without a barcode is not scanned, so it goes to `canceled` (RV-23).
  for r in select p.id, coalesce(p.barcode = any (p_barcodes), false) as scanned from core.parcels p
            where p.order_id = v_order and p.status = 'to_collect' order by p.id loop
    update core.parcels set status = case when r.scanned then 'taken' else 'canceled' end where id = r.id;
    get diagnostics v_n = row_count;
    if v_n <> 1 then raise exception 'the parcel % was not updated', r.id using errcode = '55000'; end if;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                    location, accuracy_m, clock_untrusted)
      values (v_order, 'parcel', r.id, 'to_collect', case when r.scanned then 'taken' else 'canceled' end, v_actor, v_time, p_at,
              v_loc, p_accuracy, p_untrusted);
  end loop;
  update core.missions set status = 'finished', finished_at = v_time where id = p_mission;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'the mission was not updated' using errcode = '55000'; end if;

  -- The order: at least one parcel is scanned (checked above), so it is `picked_up` (Prise en charge).
  update core.orders set status = 'picked_up' where id = v_order;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                  location, accuracy_m, clock_untrusted)
    values (v_order, 'order', v_order, 'assigned', 'picked_up', v_actor, v_time, p_at, v_loc, p_accuracy, p_untrusted);
  -- The delivery mission, once: `proposed` for the same driver (no end: expires_at NULL, as the pickup dispatch), unless the delivery
  -- collects cash and R304 blocks him. Judged here, after the pickup mission is finished and its own cash recorded (0052's trigger), at the
  -- server's time. Blocked: no mission, the order waits in the dispatch queue (`core.delivery_waiting`) and he keeps the parcels.
  if gestion.cash_blocked_leg(v_actor, v_order, 'delivery', p_at) is not null then
    v_offered := false;
  else
    insert into core.missions (order_id, driver_id, kind, status, offered_at) values (v_order, v_actor, 'delivery', 'proposed', v_time)
      on conflict (order_id) where kind = 'delivery' and status in ('proposed', 'accepted', 'arrived') and end_reason is null do nothing
      returning id into v_new;
  end if;
  if v_new is not null then
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'mission', v_new, null, 'proposed', v_actor, v_time, p_at);
  end if;
  return case when v_offered then 'finished' else 'finishedToDispatch' end;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- (3) the dispatch queue --------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

drop function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer);
create function core.dispatch_queue(p_zone uuid, p_service text, p_after_slot timestamptz, p_after_wait timestamptz, p_after_id uuid, p_limit integer)
  returns table (order_id uuid, tracking_number text, service text, slot_start timestamptz, slot_end timestamptz,
                 departure_zone_id uuid, departure_zone_name text, arrival_zone_id uuid, arrival_zone_name text,
                 parcel_count integer, cod_total bigint, payment_mode text, fragile boolean, bulky boolean,
                 waiting_since timestamptz, refusals integer, cursor_slot text, cursor_wait text,
                 leg text, delivery_start timestamptz, delivery_end timestamptz, held_by jsonb)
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
         w.leg, w.delivery_start, w.delivery_end,
         -- R304: who still has the parcels of a delivery that waits (the driver of the pickup, not offered it or who refused it)
         case when w.leg = 'delivery' and exists (select 1 from core.parcels x
                                                   where x.order_id = o.id and x.status = 'taken' and x.id in (select core.delivery_ready_parcels(o.id)))
              then (select jsonb_build_object('driver_id', m.driver_id, 'name', coalesce(a.full_name, ''))
                      from core.missions m join core.accounts a on a.id = m.driver_id
                     where m.order_id = o.id and m.kind = 'pickup' and m.status = 'finished' and m.end_reason is null
                     order by m.offered_at desc, m.created_at desc, m.id desc limit 1) end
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

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
