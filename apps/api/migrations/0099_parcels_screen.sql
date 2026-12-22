-- BO-08 BO-09 BO-06 DR07 DR09 DR10 R208 R501 R503 T18 #443 (BOR6): the parcels and returns screen (A08). The tabs, the search and one parcel;
-- a picked up parcel received at the depot; its measured weight; the delivery offers nobody answered, and taking one back.
-- Numbered 0099: 0098 belongs to an open pull request. Replaced functions are the latest bodies, changed only for this; each is replaced by its
-- owner (pattern of 0097). Time is `p_at` (RV-08); the hours of R503 and D2 are parameters (PROVISIONAL, apps/api/src/provisional.ts).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- rights -----------------------------------------------------------------------------------------------------------------------------
-- the moves of one parcel with their reasons
grant select (from_status, reason_code, reason_note) on core.status_events to fastgo_order_writer;
-- R208: the two weights, and the measured one is written by weigh_parcel only
grant select (weight_declared_g, weight_measured_g) on core.parcels to fastgo_order_writer;
grant update (weight_measured_g) on core.parcels to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- what staff do next ------------------------------------------------------------------------------------------------------------------
-- The SQL twin of `parcelNextStep` (packages/domain), so that the queue sorts and shows ONE computation; an int test keeps the two equal.
create function core.parcel_next_step(p_status text, p_attempts integer, p_loss_open boolean, p_failed_at timestamptz, p_slot_start timestamptz,
                                      p_order_status text, p_answer_hours integer, p_keep_hours integer)
  returns table (action text, deadline_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select s.action,
         case s.action
           when 'awaitRecipient' then p_failed_at + make_interval(hours => p_answer_hours)
           when 'decideReturn' then p_failed_at + make_interval(hours => p_keep_hours)
           when 'newAttempt' then coalesce(p_slot_start, case when p_status = 'at_depot' then p_failed_at + make_interval(hours => p_keep_hours) end)
         end
    from (select case
                   when p_loss_open then 'validateLoss'
                   when p_status = 'returning' then 'handBack'
                   when p_status not in ('delivery_failed', 'at_depot') then null
                   -- H4: a parcel found after its order ended has no new attempt
                   when (p_status = 'at_depot' and p_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
                        or p_attempts >= core.delivery_attempts_max() then 'decideReturn'
                   when p_status = 'at_depot' or p_slot_start is not null then 'newAttempt'
                   else 'awaitRecipient'
                 end as action) s
$$;
revoke execute on function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer) from public;

-- Everything the screen shows of some parcels. Internal: the callers check the role.
create function core.parcel_facts(p_ids uuid[], p_answer_hours integer, p_keep_hours integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, order_status text, status text, "position" integer,
                 attempts integer, sender_name text, failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, order_created_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id, p.barcode, p.order_id, o.tracking_number, o.status, p.status, p.position, p.attempts, o.sender_name,
         f.reason_code, f.reason_note, f.occurred_at, f.photo_id,
         -- SUI-03 (T12): the window is shown while the parcel is still `delivery_failed`
         case when p.status = 'delivery_failed' then c.start_at end,
         case when p.status = 'delivery_failed' then c.end_at end,
         case when p.status = 'delivery_failed' then c.chosen_at end,
         (select t.ref from core.tickets t where t.order_id = p.order_id and t.category in ('damage', 'loss') and t.status <> 'resolved'
           order by t.created_at, t.ref limit 1),
         n.action, n.deadline_at, o.created_at
    from core.parcels p
    join core.orders o on o.id = p.order_id
    left join lateral (select x.id, x.reason_code, x.reason_note, x.occurred_at, x.photo_id from core.mission_failures x
                        where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
    left join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
    cross join lateral core.parcel_next_step(
      p.status, p.attempts,
      exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null),
      f.occurred_at, case when p.status in ('delivery_failed', 'at_depot') then c.start_at end,
      o.status, p_answer_hours, p_keep_hours) n
   where p.id = any (p_ids)
$$;
revoke execute on function core.parcel_facts(uuid[], integer, integer) from public;

-- The tabs of A08 (ParcelQueueName). A parcel can be in two (failed and at the depot).
create function core.parcel_tab_members() returns table (tab text, parcel_id uuid)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select 'undelivered', p.id from core.parcels p
   where p.status = 'delivery_failed'
      or (p.status = 'at_depot' and exists (select 1 from core.mission_failures x where x.parcel_id = p.id))
  union all
  select 'returning', p.id from core.parcels p where p.status = 'returning'
  union all
  select 'at_depot', p.id from core.parcels p where p.status = 'at_depot'
  union all
  select 'lost_damaged', p.id from core.parcels p
   where p.status = 'lost'
      or exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null)
      or exists (select 1 from core.tickets t where t.order_id = p.order_id and t.category = 'damage' and t.status <> 'resolved')
$$;
revoke execute on function core.parcel_tab_members() from public;

create function core.parcel_tab_counts() returns table (tab text, n integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query select m.tab, count(*)::integer from core.parcel_tab_members() m group by m.tab;
end $$;
revoke execute on function core.parcel_tab_counts() from public;
grant execute on function core.parcel_tab_counts() to fastgo_app;

-- One tab, soonest deadline first (no deadline last), then the newest order, then the id. The keyset is that triple.
create function core.parcel_tab(p_tab text, p_after_deadline timestamptz, p_after_created timestamptz, p_after_id uuid, p_limit integer,
                                p_answer_hours integer, p_keep_hours integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_deadline text, cursor_created text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  select f.parcel_id, f.barcode, f.order_id, f.tracking_number, f.status, f.attempts, f.sender_name,
         f.failure_reason, f.failure_note, f.failure_at, f.failure_photo,
         f.recipient_slot_start, f.recipient_slot_end, f.recipient_slot_chosen_at, f.claim_ref, f.next_action, f.deadline_at,
         coalesce(to_char(f.deadline_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'infinity'),
         to_char(f.order_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from core.parcel_facts(array(select m.parcel_id from core.parcel_tab_members() m where m.tab = p_tab), p_answer_hours, p_keep_hours) f
   where p_after_id is null
      or coalesce(f.deadline_at, 'infinity') > p_after_deadline
      or (coalesce(f.deadline_at, 'infinity') = p_after_deadline
          and (f.order_created_at < p_after_created or (f.order_created_at = p_after_created and f.parcel_id > p_after_id)))
   order by coalesce(f.deadline_at, 'infinity'), f.order_created_at desc, f.parcel_id
   limit p_limit;
end $$;
revoke execute on function core.parcel_tab(text, timestamptz, timestamptz, uuid, integer, integer, integer) from public;
grant execute on function core.parcel_tab(text, timestamptz, timestamptz, uuid, integer, integer, integer) to fastgo_app;

-- A barcode (one parcel) or a tracking number (every parcel of the order, by position). Both NULL: nothing, after the role check.
create function core.parcel_search(p_barcode text, p_tracking text, p_after_position integer, p_after_id uuid, p_limit integer,
                                   p_answer_hours integer, p_keep_hours integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_position integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ids uuid[];
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  if p_barcode is not null then
    v_ids := array(select p.id from core.parcels p where p.barcode = p_barcode);
  else
    v_ids := array(select p.id from core.orders o join core.parcels p on p.order_id = o.id where o.tracking_number = p_tracking);
  end if;
  return query
  select f.parcel_id, f.barcode, f.order_id, f.tracking_number, f.status, f.attempts, f.sender_name,
         f.failure_reason, f.failure_note, f.failure_at, f.failure_photo,
         f.recipient_slot_start, f.recipient_slot_end, f.recipient_slot_chosen_at, f.claim_ref, f.next_action, f.deadline_at,
         coalesce(f.position, 0)
    from core.parcel_facts(v_ids, p_answer_hours, p_keep_hours) f
   where p_after_id is null or (coalesce(f.position, 0), f.parcel_id) > (p_after_position, p_after_id)
   order by coalesce(f.position, 0), f.parcel_id
   limit p_limit;
end $$;
revoke execute on function core.parcel_search(text, text, integer, uuid, integer, integer, integer) from public;
grant execute on function core.parcel_search(text, text, integer, uuid, integer, integer, integer) to fastgo_app;

-- ---- the list by state (as 0057, plus the fields of BOR6) --------------------------------------------------------------------------------
drop function core.parcel_queue(text[], integer, timestamptz, uuid, integer);
create function core.parcel_queue(p_status text[], p_after_g integer, p_after_t timestamptz, p_after_id uuid, p_limit integer,
                                  p_answer_hours integer, p_keep_hours integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_g integer, cursor_t text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  with q as (
    select p.id as pid, case when f.at is null then 1 else 0 end as g, coalesce(f.at, o.created_at) as t
      from core.parcels p
      join core.orders o on o.id = p.order_id
      left join lateral (select x.occurred_at as at from core.mission_failures x
                          where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.status = any (p_status)
  ), page as (
    select q.pid, q.g, q.t from q
     where p_after_id is null or q.g > p_after_g or (q.g = p_after_g and (q.t < p_after_t or (q.t = p_after_t and q.pid < p_after_id)))
     order by q.g, q.t desc, q.pid desc
     limit p_limit
  )
  select x.parcel_id, x.barcode, x.order_id, x.tracking_number, x.status, x.attempts, x.sender_name,
         x.failure_reason, x.failure_note, x.failure_at, x.failure_photo,
         x.recipient_slot_start, x.recipient_slot_end, x.recipient_slot_chosen_at, x.claim_ref, x.next_action, x.deadline_at,
         page.g, to_char(page.t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from page
    join core.parcel_facts(array(select pid from page), p_answer_hours, p_keep_hours) x on x.parcel_id = page.pid
   order by page.g, page.t desc, page.pid desc;
end $$;
revoke execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer, integer, integer) from public;
grant execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer, integer, integer) to fastgo_app;

-- ---- one parcel -------------------------------------------------------------------------------------------------------------------------
create function core.parcel_detail(p_parcel uuid, p_answer_hours integer, p_keep_hours integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  select jsonb_build_object(
           'parcel_id', f.parcel_id, 'barcode', coalesce(f.barcode, ''), 'order_id', f.order_id, 'tracking_number', f.tracking_number,
           'order_status', f.order_status, 'status', f.status, 'position', coalesce(f.position, 1),
           'parcel_count', (select count(*) from core.parcels x where x.order_id = f.order_id),
           'attempts', f.attempts, 'failure_reason', f.failure_reason, 'failure_note', f.failure_note, 'failure_at', f.failure_at,
           'failure_photo', f.failure_photo, 'slot_start', f.recipient_slot_start, 'slot_end', f.recipient_slot_end,
           'slot_chosen_at', f.recipient_slot_chosen_at, 'sender_name', f.sender_name,
           'recipient_name', (select r.name from core.recipients r where r.id = o.recipient_id),
           'next_action', f.next_action, 'deadline_at', f.deadline_at, 'claim_ref', f.claim_ref,
           'weight_declared_g', p.weight_declared_g, 'weight_measured_g', p.weight_measured_g,
           -- R504: as hand_back_parcel reads it
           'return_fee_millimes', coalesce(o.return_fee_millimes, (select s.return_fee_millimes from core.pricing_settings s)),
           'loss_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p.id
                                 order by (d.validated_by is null) desc, d.declared_at desc, d.id desc limit 1),
           'delivery_mission', (select jsonb_build_object('mission_id', m.id, 'status', m.status, 'driver_name',
                                         (select a.full_name from core.accounts a where a.id = m.driver_id and a.status <> 'closed'))
                                  from core.missions m
                                 where m.order_id = f.order_id and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived')
                                   and m.end_reason is null),
           'moves', coalesce((select jsonb_agg(jsonb_build_object(
                                 'from', e.from_status, 'to', e.to_status, 'at', e.occurred_at, 'actor_role', a.role,
                                 'actor_name', case when a.status <> 'closed' and a.role in
                                   ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'driver')
                                   then a.full_name end,
                                 'reason_code', e.reason_code, 'reason_note', e.reason_note) order by e.occurred_at, e.seq)
                                from core.status_events e left join core.accounts a on a.id = e.actor_id
                               where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id), '[]'::jsonb))
    into v
    from core.parcel_facts(array[p_parcel], p_answer_hours, p_keep_hours) f
    join core.parcels p on p.id = f.parcel_id
    join core.orders o on o.id = f.order_id;
  if v is null then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  return v;
end $$;
revoke execute on function core.parcel_detail(uuid, integer, integer) from public;
grant execute on function core.parcel_detail(uuid, integer, integer) to fastgo_app;

-- ---- the lock, with what the depot and the scale need (as 0028, three more keys) ---------------------------------------------------------
create or replace function core.lock_parcel(p_parcel uuid, p_mode text) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_status text;
  v_parcel record;
begin
  -- Only the modes of the dispatch routes: an owner's mode must never read an open declaration (supervisor, round 1 of 26a).
  if p_mode is null or p_mode not in ('lost', 'lostValidate', 'incident') then
    raise exception 'forbidden: lock_parcel mode %', p_mode using errcode = 'insufficient_privilege';
  end if;
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, p_mode);
  select o.status into v_status from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  select p.status, p.attempts, p.weight_declared_g, p.weight_measured_g into v_parcel from core.parcels p where p.id = p_parcel;
  return jsonb_build_object(
    'order_id', v_order, 'order_status', v_status, 'parcel_status', v_parcel.status, 'attempts', v_parcel.attempts,
    'parcels', (select jsonb_agg(jsonb_build_object('id', p.id, 'status', p.status) order by p.id) from core.parcels p where p.order_id = v_order),
    'open_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p_parcel and d.validated_by is null),
    'pickup_open', exists (select 1 from core.missions m
                            where m.order_id = v_order and m.kind = 'pickup' and m.status in ('accepted', 'arrived') and m.end_reason is null),
    'weight_declared_g', v_parcel.weight_declared_g, 'weight_measured_g', v_parcel.weight_measured_g);
end $$;

-- ---- the depot: `taken` -> `at_depot` (as 0097, plus this move and the withdrawal of the offer) ------------------------------------------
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
    if found then
      update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = v_at where id = v_offer;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
        values (v_order, 'mission', v_offer, 'proposed', 'finished', p_actor, v_at);
    end if;
  end if;
  perform core.close_empty_delivery(v_order, v_at, p_actor);
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;

-- ---- #443: a delivery offer taken back by staff (as 0028, plus the delivery leg) ---------------------------------------------------------
create or replace function core.unassign_mission(p_mission uuid, p_from text, p_order_from text, p_order_to text, p_reason text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_kind text;
  v_mission_status text;
  v_end text;
  v_at timestamptz;
begin
  select m.order_id into v_order from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'assign');
  select o.status into v_status from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.end_reason into v_kind, v_mission_status, v_end from core.missions m where m.id = p_mission for no key update;
  if v_mission_status is distinct from p_from or v_status is distinct from p_order_from or v_end is not null then
    raise exception 'state conflict: mission %, order %', v_mission_status, v_status using errcode = 'serialization_failure';
  end if;
  if p_reason is null or p_reason not in ('withdrawn', 'driverRemoved') then
    raise exception 'reason refused: %', p_reason using errcode = 'invalid_parameter_value';
  end if;
  if (p_reason = 'withdrawn') is distinct from (p_from = 'proposed') then
    raise exception 'reason does not fit the state: % from %', p_reason, p_from using errcode = 'invalid_parameter_value';
  end if;
  if v_kind = 'delivery' then
    -- once accepted, the parcels are on the road: only an offer can be taken back, and the order does not move
    if not (p_reason = 'withdrawn' and p_order_from in ('picked_up', 'in_transit') and p_order_to = p_order_from) then
      raise exception 'move refused: delivery, order % to %', p_order_from, p_order_to using errcode = 'invalid_parameter_value';
    end if;
  elsif not ((p_reason = 'withdrawn' and p_order_from = 'confirmed' and p_order_to = 'confirmed')
          or (p_reason = 'driverRemoved' and p_order_from = 'assigned' and p_order_to = 'confirmed')) then
    raise exception 'move refused: order % to %', p_order_from, p_order_to using errcode = 'invalid_parameter_value';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.missions set status = 'finished', end_reason = p_reason, finished_at = v_at where id = p_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'mission', p_mission, p_from, 'finished', v_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, v_actor, v_at, nullif(p_reason_note, ''));
  end if;
  return jsonb_build_object('mission_id', p_mission, 'order_id', v_order, 'status', 'finished', 'end_reason', p_reason, 'order_status', p_order_to);
end $$;

-- ---- R208: the measured weight ------------------------------------------------------------------------------------------------------------
-- The API decides (domain: the weighable states, the tolerance); here the net, under the lock. The same weight again writes nothing.
create function core.weigh_parcel(p_parcel uuid, p_from text, p_weight_g integer, p_over boolean, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_locked jsonb;
  v_order uuid;
  v_before integer;
  v_declared integer;
begin
  v_locked := core.lock_parcel(p_parcel, 'incident');
  v_order := (v_locked ->> 'order_id')::uuid;
  v_before := (v_locked ->> 'weight_measured_g')::integer;
  v_declared := (v_locked ->> 'weight_declared_g')::integer;
  if v_before is not distinct from p_weight_g then
    return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'weight_declared_g', v_declared, 'weight_measured_g', v_before);
  end if;
  if (v_locked ->> 'parcel_status') is distinct from p_from or p_from not in ('taken', 'at_depot', 'delivery_failed')
     or (v_locked ->> 'order_status') in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    raise exception 'state conflict: parcel %, order %', v_locked ->> 'parcel_status', v_locked ->> 'order_status' using errcode = 'serialization_failure';
  end if;
  perform set_config('app.at', p_at::text, true);
  update core.parcels set weight_measured_g = p_weight_g where id = p_parcel;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'parcelWeighed', 'parcel', p_parcel::text,
            jsonb_build_object('order_id', v_order, 'parcel_id', p_parcel, 'before_g', v_before, 'after_g', p_weight_g));
  if p_over then
    insert into core.outbox (topic, payload)
      values ('sms.weight', jsonb_build_object('order_id', v_order, 'parcel_id', p_parcel, 'measured_g', p_weight_g, 'declared_g', v_declared));
  end if;
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'weight_declared_g', v_declared, 'weight_measured_g', p_weight_g);
end $$;
revoke execute on function core.weigh_parcel(uuid, text, integer, boolean, timestamptz) from public;
grant execute on function core.weigh_parcel(uuid, text, integer, boolean, timestamptz) to fastgo_app;

-- The sender's phone, language and parcel number, read when the SMS leaves (R105: nothing for a closed account; nothing for a
-- weight staff corrected since).
create function core.sms_weight_payload(p_order uuid, p_parcel uuid, p_measured_g integer) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', o.sender_phone, 'parcel_number', coalesce(p.barcode, o.tracking_number),
           'locale', coalesce((select a.locale from core.accounts a where a.id = o.owner_account_id),
                              (select a.locale from core.accounts a where a.id = o.created_by), 'fr'))
    from core.orders o join core.parcels p on p.order_id = o.id and p.id = p_parcel
   where o.id = p_order and o.sender_phone is not null and p.weight_measured_g = p_measured_g
     and not exists (select 1 from core.accounts a where a.id = o.owner_account_id and a.status = 'closed')
$$;
revoke execute on function core.sms_weight_payload(uuid, uuid, integer) from public;
grant execute on function core.sms_weight_payload(uuid, uuid, integer) to fastgo_worker;

-- ---- #443: the offers nobody answered yet (DR07, DR08) ------------------------------------------------------------------------------------
create function core.dispatch_offers(p_at timestamptz, p_after_offered timestamptz, p_after_id uuid, p_limit integer)
  returns table (mission_id uuid, order_id uuid, tracking_number text, kind text, driver_name text, offered_at timestamptz,
                 expires_at timestamptz, cursor_offered text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select m.id, m.order_id, o.tracking_number, m.kind,
         (select a.full_name from core.accounts a where a.id = m.driver_id and a.status <> 'closed'),
         m.offered_at, m.expires_at,
         to_char(m.offered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from core.missions m join core.orders o on o.id = m.order_id
   where m.status = 'proposed' and m.end_reason is null
     -- as accept_mission: at expires_at the offer is still on
     and (m.expires_at is null or m.expires_at >= p_at)
     and (p_after_id is null or (m.offered_at, m.id) > (p_after_offered, p_after_id))
   order by m.offered_at, m.id
   limit p_limit;
end $$;
revoke execute on function core.dispatch_offers(timestamptz, timestamptz, uuid, integer) from public;
grant execute on function core.dispatch_offers(timestamptz, timestamptz, uuid, integer) to fastgo_app;

-- ---- the waiting delivery (as 0097): since when also counts an offer staff took back -------------------------------------------------------
create or replace function core.dispatch_waiting()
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
                   where e.order_id = o.id and e.subject_type = 'mission' and m.kind = 'delivery'
                     and (e.to_status in ('refused', 'expired') or (e.to_status = 'finished' and m.end_reason = 'withdrawn')))),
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
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
