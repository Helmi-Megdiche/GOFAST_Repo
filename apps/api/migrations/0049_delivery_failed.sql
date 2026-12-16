-- GH-230 LIV-06 BO-09 R501 R502: `deliveryFailed` on POST /v1/missions/{id}/events and the staff queue GET /v1/parcels (P1c slice 4).
-- Numbered 0049: main has 0048_offer_timeout.sql, so this one stays above it (the unit test of the numbers checks it).
--
-- * `mission_delivery_failed`: a definer owned by the NOLOGIN `fastgo_driver_writer`, in the shape of `mission_pickup_failed` (0037) and
--   `parcel_proof` (0047). The caller comes from the request (`core.app_user_id()`), never from a parameter. Lock order as 0033: the driver's
--   account FOR SHARE, the order FOR NO KEY UPDATE, the mission FOR UPDATE, the parcels of the order FOR UPDATE in id order, then the photos
--   and the code rows. THE ORDER OF THE ANSWERS (the contract's): 1. a mission that never takes an event (`proposed`, `refused`, `expired`):
--   409 illegalMove; 2. the same event id already recorded by this driver: same mission and time answer 'replay' (200, even after the
--   mission finished or the photos are used), else eventReused (409); 3. any other state than `arrived` on a `delivery` mission: 409
--   illegalMove; 4. the time (22023 occurred_at); 5. the 400s the database knows: a parcel that is not of this mission (22023, hint
--   `unknownParcel:<i>`), a photo that is unknown, of another mission or driver (unknownPhoto) or used, also earlier in the same body
--   (photoUsed); 6. a parcel that is not `in_transit`: 409 (55000, hint `parcelState:<i>`).
-- * Each named parcel goes `in_transit -> delivery_failed` (the trigger of 0028 adds one to `attempts`); one `mission_failures` row per
--   parcel with its own photo (marked used); `offline_failed_attempts` is added to the parcel's wrong-code count, capped at the limit,
--   exactly as `parcel_proof` does. The mission is `finished` once no parcel of the order is `in_transit` (a verified proof, a failure,
--   or an agent's decision). The order does not move: `delivery_failed` is not a final parcel state (R501, retry or return follows).
-- * The event id is kept on the history row of the FIRST parcel of the body (`client_event_type` = `deliveryFailed`) and on every failure
--   row; the replay is the failure rows of this mission with this event id.
-- * `core.parcel_queue`: the staff read of GET /v1/parcels (DR09 roles, stored role checked), owned by `fastgo_order_writer`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_driver_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what the tables accept ---------------------------------------------------------------------------------------------------------
alter table core.status_events drop constraint status_events_client_event_type;
alter table core.status_events add constraint status_events_client_event_type check (client_event_type is null or (client_event_id is not null
  and client_event_type in ('pickedUp', 'pickupFailed', 'deliveryFailed')));
create index mission_failures_parcel on core.mission_failures (parcel_id, occurred_at desc) where parcel_id is not null;

-- ---- what the writer may read and write ---------------------------------------------------------------------------------------------
-- Parcels: `in_transit -> delivery_failed` too, in the same policy as the handing over (the caller's delivery mission is `arrived`).
drop policy driver_writer_update_delivery on core.parcels;
create policy driver_writer_update_delivery on core.parcels for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = parcels.order_id and m.driver_id = core.app_user_id()
                    and m.kind = 'delivery' and m.status in ('accepted', 'arrived')))
  with check (status in ('in_transit', 'handed_over', 'delivery_failed'));
-- Failures: the replay reads its own rows (the event, the mission, the time), nothing else.
grant select (mission_id, parcel_id, client_event_id, occurred_at, received_at) on core.mission_failures to fastgo_driver_writer;
create policy driver_writer_select on core.mission_failures for select to fastgo_driver_writer using (driver_id = core.app_user_id());

-- ---- what the staff read definer reads (fastgo_order_writer) --------------------------------------------------------------------------
grant select (id, created_at) on core.orders to fastgo_order_writer;
grant select (barcode) on core.parcels to fastgo_order_writer;
grant select (id, parcel_id, reason_code, reason_note, photo_id, occurred_at) on core.mission_failures to fastgo_order_writer;
create policy order_writer_select on core.mission_failures for select to fastgo_order_writer using (true);

-- ---- the definers, created by their owner -------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- `p_parcels`: a JSON array, one object per parcel in the body's order: parcel_id, reason_code, reason_note (or null), photo_id,
-- offline_failed_attempts. `p_limit` is the R401 limit (PROVISIONAL, the API's `provisional.ts`). Returns 'recorded' or 'replay'.
create function core.mission_delivery_failed(p_mission uuid, p_event uuid, p_occurred_at timestamptz, p_parcels jsonb,
                                             p_lat double precision, p_lng double precision, p_accuracy double precision,
                                             p_untrusted boolean, p_limit integer, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_kind text;
  v_status text;
  v_accepted timestamptz;
  v_prior record;
  v_photo record;
  v_item jsonb;
  v_ord integer;
  v_parcel uuid;
  v_photo_id uuid;
  v_code text;
  v_note text;
  v_off integer;
  v_pstatus text;
  v_seen_parcels uuid[] := '{}';
  v_seen_photos uuid[] := '{}';
  v_n integer;
  v_time timestamptz;
  v_event_time timestamptz;
  v_loc public.geography;
  v_first boolean := true;
begin
  if p_mission is null or p_event is null or p_occurred_at is null or p_parcels is null or p_untrusted is null or p_limit is null
     or p_at is null then
    raise exception 'p_mission, p_event, p_occurred_at, p_parcels, p_untrusted, p_limit and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- The last line (RV-22): the API refused these first with a 400 on the field.
  if jsonb_typeof(p_parcels) <> 'array' or jsonb_array_length(p_parcels) < 1 or p_limit < 1 then
    raise exception 'parcels is a list of one or more' using errcode = '22023', hint = 'parcels';
  end if;
  if (p_lat is null) <> (p_lng is null) or (p_lat is null) <> (p_accuracy is null)
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 or p_accuracy < 0 then
    raise exception 'the position is lat, lng and accuracy together, in range' using errcode = '22023', hint = 'position';
  end if;
  for v_item, v_ord in select t.value, (t.ord - 1)::integer from jsonb_array_elements(p_parcels) with ordinality as t (value, ord) loop
    v_code := v_item ->> 'reason_code';
    v_note := regexp_replace(v_item ->> 'reason_note', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    if v_note = '' then v_note := null; end if;
    if v_code is null or v_code not in ('recipientAbsent', 'phoneUnreachable', 'recipientRefused', 'addressIncorrect', 'other') then
      raise exception 'reason_code is not in the list' using errcode = '22023', hint = 'reason_code';
    end if;
    if v_code = 'other' and v_note is null then
      raise exception 'reason_note is required for other' using errcode = '22023', hint = 'required:' || v_ord::text;
    end if;
    if v_note is not null and char_length(v_note) > 2000 then
      raise exception 'reason_note is 1 to 2000 characters' using errcode = '22023', hint = 'reason_note';
    end if;
    if jsonb_typeof(v_item -> 'offline_failed_attempts') is distinct from 'number' or (v_item ->> 'offline_failed_attempts')::numeric < 0
       or (v_item ->> 'offline_failed_attempts')::numeric <> trunc((v_item ->> 'offline_failed_attempts')::numeric) then
      raise exception 'offline_failed_attempts is a whole number from 0' using errcode = '22023', hint = 'offline_failed_attempts:' || v_ord::text;
    end if;
    if (v_item ->> 'parcel_id') is null or (v_item ->> 'photo_id') is null or (v_item ->> 'parcel_id')::uuid = any (v_seen_parcels) then
      raise exception 'parcels: a parcel and a photo each, no parcel twice' using errcode = '22023', hint = 'parcels';
    end if;
    v_seen_parcels := v_seen_parcels || (v_item ->> 'parcel_id')::uuid;
  end loop;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.accepted_at into v_kind, v_status, v_accepted
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  -- 1. a mission that never takes an event
  if v_status in ('proposed', 'refused', 'expired') then
    raise exception 'a mission % cannot take this event', v_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 2. replay by event: this mission's failure rows with this event id and this time; the id on any other event is eventReused
  select f.occurred_at, f.received_at into v_prior
    from core.mission_failures f where f.mission_id = p_mission and f.client_event_id = p_event and f.parcel_id is not null limit 1;
  if found then
    if v_prior.occurred_at = least(p_occurred_at, v_prior.received_at) then return 'replay'; end if;
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  perform 1 from core.status_events e where e.actor_id = v_actor and e.client_event_id = p_event;
  if found then raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused'; end if;
  -- 3. the thread: `deliveryFailed` is for a delivery mission that has arrived
  if v_status <> 'arrived' or v_kind <> 'delivery' then
    raise exception 'a % % mission cannot fail a delivery', v_status, v_kind using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 4. the time (5 minutes = MISSION_EVENT_MAX_SKEW_MS), bounded by the acceptance only, as the other events
  if p_occurred_at < v_accepted or p_occurred_at > p_at + interval '5 minutes' then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;
  -- 5. what only the database knows (400s): every parcel is of this mission's order, then every photo is the caller's, of this mission, not used
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
  for v_item, v_ord in select t.value, (t.ord - 1)::integer from jsonb_array_elements(p_parcels) with ordinality as t (value, ord) order by t.ord loop
    perform 1 from core.parcels p where p.id = (v_item ->> 'parcel_id')::uuid and p.order_id = v_order;
    if not found then
      raise exception 'parcels[%]: not a parcel of this mission', v_ord using errcode = '22023', hint = 'unknownParcel:' || v_ord::text;
    end if;
  end loop;
  for v_item, v_ord in select t.value, (t.ord - 1)::integer from jsonb_array_elements(p_parcels) with ordinality as t (value, ord) order by t.ord loop
    v_photo_id := (v_item ->> 'photo_id')::uuid;
    select ph.used_at into v_photo from core.mission_photos ph
     where ph.id = v_photo_id and ph.driver_id = v_actor and ph.mission_id = p_mission for update;
    if not found then raise exception 'photo unknown or of another mission' using errcode = '22023', hint = 'unknownPhoto:' || v_ord::text; end if;
    if v_photo.used_at is not null or v_photo_id = any (v_seen_photos) then
      raise exception 'photo already used' using errcode = '22023', hint = 'photoUsed:' || v_ord::text;
    end if;
    v_seen_photos := v_seen_photos || v_photo_id;
  end loop;
  -- 6. each parcel is still on the road
  for v_item, v_ord in select t.value, (t.ord - 1)::integer from jsonb_array_elements(p_parcels) with ordinality as t (value, ord) order by t.ord loop
    select p.status into v_pstatus from core.parcels p where p.id = (v_item ->> 'parcel_id')::uuid;
    if v_pstatus <> 'in_transit' then
      raise exception 'parcels[%] is not in transit', v_ord using errcode = '55000', hint = 'parcelState:' || v_ord::text;
    end if;
  end loop;

  v_time := least(p_occurred_at, p_at);
  -- The history reads in order: a queued event never writes before the last event of the order.
  v_event_time := greatest(v_time, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), v_time));
  v_loc := case when p_lat is null then null else public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography end;
  perform set_config('app.at', p_at::text, true);
  -- Parcels in the body's order. The first one's history row carries the event id (the same id on another event that committed
  -- meanwhile ends here, nothing written yet); each parcel has its own failure row and photo.
  for v_item in select t.value from jsonb_array_elements(p_parcels) with ordinality as t (value, ord) order by t.ord loop
    v_parcel := (v_item ->> 'parcel_id')::uuid;
    v_code := v_item ->> 'reason_code';
    v_note := regexp_replace(v_item ->> 'reason_note', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    if v_note = '' then v_note := null; end if;
    v_photo_id := (v_item ->> 'photo_id')::uuid;
    v_off := least((v_item ->> 'offline_failed_attempts')::numeric, p_limit::numeric)::integer;
    update core.parcels set status = 'delivery_failed' where id = v_parcel;
    get diagnostics v_n = row_count;
    if v_n <> 1 then raise exception 'the parcel % was not updated', v_parcel using errcode = '55000'; end if;
    if v_first then
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                      client_event_id, client_event_type, reason_code, reason_note, location, accuracy_m, clock_untrusted)
        values (v_order, 'parcel', v_parcel, 'in_transit', 'delivery_failed', v_actor, v_event_time, p_at, p_event, 'deliveryFailed', v_code,
                v_note, v_loc, p_accuracy, p_untrusted)
        on conflict (actor_id, client_event_id) where client_event_id is not null do nothing;
      get diagnostics v_n = row_count;
      if v_n = 0 then raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused'; end if;
      v_first := false;
    else
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                      reason_code, reason_note, location, accuracy_m, clock_untrusted)
        values (v_order, 'parcel', v_parcel, 'in_transit', 'delivery_failed', v_actor, v_event_time, p_at, v_code, v_note, v_loc,
                p_accuracy, p_untrusted);
    end if;
    insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, reason_note, photo_id,
                                       occurred_at, received_at)
      values (v_order, p_mission, v_parcel, v_actor, p_event, v_code, v_note, v_photo_id, v_time, p_at);
    update core.mission_photos set used_at = p_at where id = v_photo_id;
    -- R401: the wrong codes the phone refused offline are counted, capped at the limit (as `parcel_proof`).
    if v_off > 0 then
      update core.delivery_codes set failed_attempts = failed_attempts + v_off where parcel_id = v_parcel;
    end if;
  end loop;
  -- The mission finishes when no parcel of the order is still on the road (each is settled: handed over, failed, lost, or an agent's decision).
  if not exists (select 1 from core.parcels p where p.order_id = v_order and p.status = 'in_transit') then
    update core.missions set status = 'finished', finished_at = v_event_time where id = p_mission;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                    location, accuracy_m, clock_untrusted)
      values (v_order, 'mission', p_mission, 'arrived', 'finished', v_actor, v_event_time, p_at, v_loc, p_accuracy, p_untrusted);
  end if;
  return 'recorded';
end $$;

revoke execute on function core.mission_delivery_failed(uuid, uuid, timestamptz, jsonb, double precision, double precision, double precision,
                                                        boolean, integer, timestamptz) from public;
grant execute on function core.mission_delivery_failed(uuid, uuid, timestamptz, jsonb, double precision, double precision, double precision,
                                                       boolean, integer, timestamptz) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the staff read: GET /v1/parcels (BO-09, DR09) -----------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The parcels in any of `p_status`, the newest failure first (`at` of the latest failure), then the parcels that never failed, the newest
-- order first. The keyset is (g, t, id): g 0 = has a failure, t = its time, else g 1 and t = the order's creation; t and id descend inside a
-- group. `attempts` is the parcel's own count (R501). The roles are DR09 (the stored role of the caller, RV-19).
create function core.parcel_queue(p_status text[], p_after_g integer, p_after_t timestamptz, p_after_id uuid, p_limit integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid, cursor_g integer, cursor_t text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  with q as (
    select p.id as pid, p.barcode as pbarcode, p.order_id as poid, o.tracking_number as ptn, p.status as pstatus, p.attempts as pattempts,
           f.reason_code as freason, f.reason_note as fnote, f.occurred_at as fat, f.photo_id as fphoto,
           case when f.id is null then 1 else 0 end as g, coalesce(f.occurred_at, o.created_at) as t
      from core.parcels p
      join core.orders o on o.id = p.order_id
      left join lateral (select x.id, x.reason_code, x.reason_note, x.occurred_at, x.photo_id from core.mission_failures x
                          where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.status = any (p_status)
  )
  select q.pid, q.pbarcode, q.poid, q.ptn, q.pstatus, q.pattempts, q.freason, q.fnote, q.fat, q.fphoto, q.g,
         to_char(q.t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from q
   where p_after_id is null or q.g > p_after_g or (q.g = p_after_g and (q.t < p_after_t or (q.t = p_after_t and q.pid < p_after_id)))
   order by q.g, q.t desc, q.pid desc
   limit p_limit;
end $$;

revoke execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) from public;
grant execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
