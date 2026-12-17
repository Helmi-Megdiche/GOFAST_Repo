-- GH-38 SUI-04 R503 R904 T12 T50: the recipient's SMS at the useful moments (driver departure, failed delivery, delivered) and the R503 return
-- of a parcel the recipient did not answer for. Numbered 0058: 0057 is SUI-03's.
--
-- * The three SMS are written to `core.outbox` by a TRIGGER on `core.status_events` (AFTER INSERT), in the transaction of the change. One place sees
--   every writer of the history (the driver's accept and failed-delivery definers, the proofs, staff moves, any later one); a replay of a mission
--   event inserts no event (`on conflict do nothing`), so the trigger does not fire twice. The row holds the topic and the order id only; the phone,
--   the number and the language are read when the SMS leaves (`core.sms_tracking_payload`, 0011: nothing for a closed account, R105).
--     sms.departure : a DELIVERY mission becomes `accepted` (the leg starts: the order is `in_transit` from the first one and stays so through the
--                     retries, so the order's own event cannot tell a retry leg; each leg is one departure).
--     sms.failed    : the parcel event `deliveryFailed` that carries the mission event id (mission_delivery_failed writes it on the first parcel
--                     only: one SMS per failed-delivery event, however many parcels failed in it).
--     sms.delivered : the order event to `delivered` or `partially_delivered`, once per order (no earlier such event). Nothing for returned,
--                     lost or canceled.
-- * R503: `core.recipient_return_candidates` lists the parcels due (delivery_failed, a try left, the latest failure older than the answer delay,
--   no live recipient choice) and `core.recipient_return_parcel` moves one to `returning`, re-checking all that under the order lock. The move itself
--   is the staff return's SQL: `core.move_parcel` is split into the lock + `core.move_parcel_apply`, which both call (actor = the staff member, or NULL
--   for the system).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;

-- ---- the trigger ------------------------------------------------------------------------------------------------------------------------
-- Created by the migrator (it needs the right to run the function to create the trigger), then given to the writer, as 0011 does.
create function core.recipient_sms_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.subject_type = 'mission' and new.to_status = 'accepted' then
    if exists (select 1 from core.missions m where m.id = new.subject_id and m.kind = 'delivery') then
      insert into core.outbox (topic, payload) values ('sms.departure', jsonb_build_object('order_id', new.order_id));
    end if;
  elsif new.subject_type = 'parcel' and new.to_status = 'delivery_failed' and new.client_event_type = 'deliveryFailed' then
    insert into core.outbox (topic, payload) values ('sms.failed', jsonb_build_object('order_id', new.order_id));
  elsif new.subject_type = 'order' and new.to_status in ('delivered', 'partially_delivered') then
    if not exists (select 1 from core.status_events e
                    where e.order_id = new.order_id and e.subject_type = 'order' and e.to_status in ('delivered', 'partially_delivered')
                      and e.id <> new.id) then
      insert into core.outbox (topic, payload) values ('sms.delivered', jsonb_build_object('order_id', new.order_id));
    end if;
  end if;
  return null;
end $$;
revoke execute on function core.recipient_sms_enqueue() from public;
create trigger status_events_recipient_sms after insert on core.status_events
  for each row when (new.to_status in ('accepted', 'delivery_failed', 'delivered', 'partially_delivered'))
  execute function core.recipient_sms_enqueue();
alter function core.recipient_sms_enqueue() owner to fastgo_order_writer;

select set_config('role', 'fastgo_order_writer', true);

-- ---- move_parcel = lock + apply ----------------------------------------------------------------------------------------------------------
create function core.move_parcel_apply(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text,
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
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'parcel', p_parcel, p_from, p_to, p_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, p_actor, v_at, case when p_order_to in ('returning', 'lost') then nullif(p_reason_note, '') end);
  end if;
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;
revoke execute on function core.move_parcel_apply(uuid, text, text, text, text, text, timestamptz, uuid) from public;

create or replace function core.move_parcel(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform 1 from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.lock_parcel(p_parcel, 'incident');
  return core.move_parcel_apply(p_parcel, p_from, p_to, p_order_from, p_order_to, p_reason_note, p_at, core.app_user_id());
end $$;

-- ---- R503: the return after the answer delay ---------------------------------------------------------------------------------------------
-- Due = delivery_failed, a try left, the latest failure + the delay passed, no choice of the recipient for that failure (a retry or a return
-- leaves `delivery_failed`, so a stale choice never counts: the same rule as the read of the choices, 0057).
create function core.recipient_return_due(p_parcel uuid, p_at timestamptz, p_hours integer, p_attempts_max integer) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.parcels p
      join lateral (select x.id, x.occurred_at from core.mission_failures x where x.parcel_id = p.id
                     order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.id = p_parcel and p.status = 'delivery_failed' and p.attempts < p_attempts_max
       and f.occurred_at + make_interval(hours => p_hours) <= p_at
       and not exists (select 1 from core.recipient_slot_choices c where c.parcel_id = p.id and c.failure_id = f.id))
$$;

create function core.recipient_return_candidates(p_at timestamptz, p_hours integer, p_attempts_max integer, p_limit integer) returns table (
    parcel_id uuid, order_id uuid, order_status text, parcels jsonb)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id, p.order_id, o.status,
         (select jsonb_agg(jsonb_build_object('id', x.id, 'status', x.status) order by x.id) from core.parcels x where x.order_id = p.order_id)
    from core.parcels p join core.orders o on o.id = p.order_id
   where p.status = 'delivery_failed' and core.recipient_return_due(p.id, p_at, p_hours, p_attempts_max)
   order by p.id
   limit p_limit
$$;

-- The order and its parcels as they are under the lock (same lock order as below), for the caller to derive the order outcome from; null when
-- the parcel is gone. The locks are held to the end of the transaction, so the move that follows sees the same state.
create function core.recipient_return_snapshot(p_parcel uuid) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then return null; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  return (select jsonb_build_object('order_status', o.status,
            'parcels', (select jsonb_agg(jsonb_build_object('id', x.id, 'status', x.status) order by x.id) from core.parcels x where x.order_id = v_order))
            from core.orders o where o.id = v_order);
end $$;
revoke execute on function core.recipient_return_snapshot(uuid) from public;
grant execute on function core.recipient_return_snapshot(uuid) to fastgo_worker;

-- Moves one due parcel to `returning` (system actor, NULL). Same lock order as lock_parcel; everything is re-checked under the lock, so a
-- parcel staff moved meanwhile, or one the recipient answered for, is left alone (false). The order outcome is the domain's (the caller derived it).
create function core.recipient_return_parcel(p_parcel uuid, p_order_from text, p_order_to text, p_at timestamptz, p_hours integer,
                                             p_attempts_max integer) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then return false; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  if not core.recipient_return_due(p_parcel, p_at, p_hours, p_attempts_max) then return false; end if;
  if (select o.status from core.orders o where o.id = v_order) is distinct from p_order_from then return false; end if;
  perform core.move_parcel_apply(p_parcel, 'delivery_failed', 'returning', p_order_from, p_order_to, 'recipientNoAnswer', p_at, null);
  return true;
end $$;

-- R501 (SMS text): does a failed parcel of the order still have a try left? When none has, the failure SMS does not invite to pick a window.
create function core.recipient_retry_left(p_order uuid, p_attempts_max integer) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.parcels p where p.order_id = p_order and p.status = 'delivery_failed' and p.attempts < p_attempts_max)
      or not exists (select 1 from core.parcels p where p.order_id = p_order and p.status = 'delivery_failed')
$$;
revoke execute on function core.recipient_retry_left(uuid, integer) from public;
grant execute on function core.recipient_retry_left(uuid, integer) to fastgo_worker;

revoke execute on function core.recipient_return_due(uuid, timestamptz, integer, integer) from public;
revoke execute on function core.recipient_return_candidates(timestamptz, integer, integer, integer) from public;
revoke execute on function core.recipient_return_parcel(uuid, text, text, timestamptz, integer, integer) from public;
grant execute on function core.recipient_return_candidates(timestamptz, integer, integer, integer) to fastgo_worker;
grant execute on function core.recipient_return_parcel(uuid, text, text, timestamptz, integer, integer) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
