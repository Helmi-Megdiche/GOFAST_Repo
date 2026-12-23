-- R304, D8 ("Aucun dépassement sans accord du responsable", #493, T14): an open delivery offer whose cash grows. The offer is judged against the
-- driver's ceiling when it is made, with the parcels ready then; `accept_mission` takes every parcel ready when he answers. A parcel staff then
-- bring back to the depot (retry, or found) could take him over with no approval. Now that move withdraws the offer, in the same transaction,
-- when it makes the offer collect more cash and R304 blocks the driver (also an offer the logistics manager had approved: the approval was for
-- the smaller total). The order then waits in the dispatch queue; the driver's later accept gets 409 `notOffered`. `accept_mission` is unchanged.
--
-- Replaced function: `core.move_parcel_apply`, from its latest body (0099), changed only for this; replaced by its owner (pattern of 0099). The
-- withdrawal statements serve both cases (BOR6 and this one). It calls `gestion.cash_offer` (0118) and `gestion.cash_blocked_leg` (0118, which
-- takes the driver's cash lock); `fastgo_order_writer` may already execute both, so no new grant. Time is `p_at` (RV-08).
-- Numbered 0121: 0119 and 0120 belong to other open pull requests.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.move_parcel_apply(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text,
                                       p_at timestamptz, p_actor uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_status text;
  v_order_status text;
  v_attempts integer;
  v_at timestamptz;
  v_offer uuid;
  v_driver uuid;
  v_cash bigint;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  if not ((p_to = 'at_depot' and p_from in ('taken', 'delivery_failed', 'lost')) or (p_to = 'returning' and p_from in ('at_depot', 'delivery_failed'))) then
    raise exception 'move refused: % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  -- R3, B5: a return carries a reason (free text, code NULL); the other moves need none.
  if p_to = 'returning' and coalesce(p_reason_note, '') = '' then
    raise exception 'reason required for a return' using errcode = 'invalid_parameter_value';
  end if;
  -- None of these moves finishes the order: its own state, or `in_transit`.
  if p_order_to is distinct from p_order_from and p_order_to is distinct from 'in_transit' then
    raise exception 'order outcome not producible by this move: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  select p.status, p.attempts into v_status, v_attempts from core.parcels p where p.id = p_parcel;
  select o.status into v_order_status from core.orders o where o.id = v_order;
  if v_status is distinct from p_from or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_status, v_order_status using errcode = 'serialization_failure';
  end if;
  -- the driver still has the pickup: the parcels are not at the depot
  if p_from = 'taken' and exists (select 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup'
                                    and m.status in ('accepted', 'arrived') and m.end_reason is null) then
    raise exception 'state conflict: the pickup is not finished' using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  -- R304, D8 (#493): a parcel that comes back to the depot joins the open delivery offer of its order. What that offer collects, before.
  if p_to = 'at_depot' and p_from in ('delivery_failed', 'lost') then
    select m.id, m.driver_id into v_offer, v_driver from core.missions m
     where m.order_id = v_order and m.kind = 'delivery' and m.status = 'proposed' and m.end_reason is null
       for update;
    if found then
      v_cash := coalesce((gestion.cash_offer(v_driver, v_order, 'delivery', p_at) ->> 'to_collect_millimes')::bigint, 0);
    end if;
  end if;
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
  -- BOR6: the parcel passes through the depot, so a delivery offer nobody accepted is withdrawn and the order waits for a new one. The order
  -- is locked, as accept_mission and refuse_mission lock it first: the driver's answer and this exclude each other.
  -- An offer made once a parcel of the order had already passed through the depot is that new offer: it stays.
  if p_from = 'taken' then
    select m.id into v_offer from core.missions m
     where m.order_id = v_order and m.kind = 'delivery' and m.status = 'proposed' and m.end_reason is null
       and not exists (select 1 from core.status_events e
                        where e.order_id = v_order and e.subject_type = 'parcel' and e.subject_id <> p_parcel and e.to_status = 'at_depot'
                          and e.occurred_at <= m.offered_at)
       for update;
  elsif v_offer is not null then
    -- #493: withdrawn only if it now collects more AND R304 blocks the driver (an approval was for the smaller total). No gain, or a gain
    -- still allowed: it stays. An offer past its end that is still `proposed` is judged too: an accept may have read its clock just before.
    if not (coalesce((gestion.cash_offer(v_driver, v_order, 'delivery', p_at) ->> 'to_collect_millimes')::bigint, 0) > v_cash
            and gestion.cash_blocked_leg(v_driver, v_order, 'delivery', p_at) is not null) then
      v_offer := null;
    end if;
  end if;
  if v_offer is not null then
    update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = v_at where id = v_offer;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (v_order, 'mission', v_offer, 'proposed', 'finished', p_actor, v_at);
  end if;
  perform core.close_empty_delivery(v_order, v_at, p_actor);
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
