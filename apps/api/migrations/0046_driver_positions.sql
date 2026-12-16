-- GH-293 (LIV-02, LIV-10, R305, BO-06, DR07, DR08): driver positions, the dispatch queue and the dispatch drivers list, with the presence
-- rule of R302 and R305 read on the position. Plan: issue #293 (slice 6). Numbered 0046: main's highest is 0044 (0045 is held by another lane).
--
-- Parts: (1) the columns: platform of a phone, position_at of a driver, the setting of the refusal alert; (2) the duty periods, kept by a
-- trigger; (3) the positions; (4) what the definers of dispatch read; (5) the reasons that block a driver (R302, R305), replaced; (6) the
-- definers: record_positions, the queue and its counts, the drivers list, the enrolment with a platform; (7) ownership. The purge of the
-- positions is a worker policy, in (3)'s grants.
--
-- Positions are personal data (R405, D9): the app login, `fastgo_readonly` and the public reader have NO right on the two new tables; the
-- only reader of a position is `record_positions` (to compare a replay, for the caller's own points); no route reads them back. The worker
-- sees the id and the time of a point older than 90 days, and deletes it, nothing else.
-- 90 days is D9 (`reponses-gofast.md`, PROVISIONAL). The refusal alert threshold is G-39 (3, PROVISIONAL, nullable = no alert).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_driver_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- (1) columns ------------------------------------------------------------------------------------------------------------------------
-- R305: an iPhone needs the app open to send positions, an Android phone sends them in the background. NULL = not known (a phone enrolled
-- before this migration): it is not judged for `positionLost`.
alter table core.driver_devices
  add column platform text,
  add constraint driver_devices_platform check (platform in ('android', 'ios'));

-- The latest point of the driver, each capped at its reception (the contract's `position_at`): never later than reception and never
-- backwards. NULL = no point recorded. Presence is judged on it (R302, G-40). It lives on the duty row, which every driver who sends a
-- recorded point has (a point is only recorded while on duty).
alter table core.driver_duty add column position_at timestamptz;

-- G-39 (R303): the logistics manager is alerted after this many refusals of one order. PROVISIONAL (3), nullable: NULL = no alert.
alter table core.pricing_settings
  add column mission_refusals_alert integer default 3,
  add constraint pricing_settings_mission_refusals_alert check (mission_refusals_alert is null or mission_refusals_alert >= 1);

-- ---- (2) the duty periods -----------------------------------------------------------------------------------------------------------------
-- The API judges each point by its `occurred_at` against the periods the driver was on duty, so it needs the start and the end of every
-- period (the contract), not only the current `on_duty`. `ends_at` NULL = the period is open. One open period per driver. Written by the
-- trigger below only; nobody reads them but `record_positions`.
create table core.driver_duty_periods (
  id uuid primary key default gen_random_uuid(),
  driver_id uuid not null references core.accounts (id),
  starts_at timestamptz not null,
  ends_at timestamptz,
  constraint driver_duty_periods_order check (ends_at is null or ends_at >= starts_at)
);
create unique index driver_duty_periods_one_open on core.driver_duty_periods (driver_id) where ends_at is null;
create index driver_duty_periods_driver on core.driver_duty_periods (driver_id, starts_at);
alter table core.driver_duty_periods enable row level security;
alter table core.driver_duty_periods force row level security;
revoke all on core.driver_duty_periods from public;

-- ---- (3) the positions ----------------------------------------------------------------------------------------------------------------------
-- RV-23: `accuracy_m` is NOT NULL (the contract requires it); `received_at` is the server's reception time. One row per (driver, event): the
-- replay by event is the unique key, the content (time, point, accuracy) is compared by the definer.
create table core.driver_positions (
  id uuid primary key default gen_random_uuid(),
  driver_id uuid not null references core.accounts (id),
  event_id uuid not null,
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  location public.geometry(Point, 4326) not null,
  accuracy_m double precision not null,
  constraint driver_positions_event unique (driver_id, event_id),
  constraint driver_positions_accuracy check (accuracy_m >= 0)
);
create index driver_positions_occurred on core.driver_positions (occurred_at);
alter table core.driver_positions enable row level security;
alter table core.driver_positions force row level security;
revoke all on core.driver_positions from public;

-- ---- what the writers may read and write --------------------------------------------------------------------------------------------------
-- The driver writer: the periods, the positions of the caller, the platform of a new phone (written right after the insert, by the enrolment), `position_at`.
grant select, insert on core.driver_duty_periods to fastgo_driver_writer;
grant update (ends_at) on core.driver_duty_periods to fastgo_driver_writer;
create policy driver_writer_select on core.driver_duty_periods for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on core.driver_duty_periods for insert to fastgo_driver_writer with check (true);
create policy driver_writer_update on core.driver_duty_periods for update to fastgo_driver_writer using (true) with check (true);
grant select (driver_id, event_id, occurred_at, accuracy_m, location) on core.driver_positions to fastgo_driver_writer;
grant insert (driver_id, event_id, occurred_at, received_at, location, accuracy_m) on core.driver_positions to fastgo_driver_writer;
create policy driver_writer_select_mine on core.driver_positions for select to fastgo_driver_writer using (driver_id = core.app_user_id());
create policy driver_writer_insert_mine on core.driver_positions for insert to fastgo_driver_writer with check (driver_id = core.app_user_id());
grant select (position_at) on core.driver_duty to fastgo_driver_writer;
grant update (position_at) on core.driver_duty to fastgo_driver_writer;
grant update (platform) on core.driver_devices to fastgo_driver_writer;

-- The worker: the id and the time of a point older than 90 days (D9, PROVISIONAL), and its deletion. Nothing newer is visible to it.
grant select (id, occurred_at) on core.driver_positions to fastgo_worker;
grant delete on core.driver_positions to fastgo_worker;
create policy worker_select_expired on core.driver_positions for select to fastgo_worker
  using (occurred_at < now() - interval '90 days');
create policy worker_delete_expired on core.driver_positions for delete to fastgo_worker
  using (occurred_at < now() - interval '90 days');

-- ---- (4) what the definers of dispatch (fastgo_order_writer) read, in addition to 0044 -------------------------------------------------------
grant select (id, platform) on core.driver_devices to fastgo_order_writer;
grant select (position_at) on core.driver_duty to fastgo_order_writer;
grant select (mission_refusals_alert) on core.pricing_settings to fastgo_order_writer;
grant select (tracking_number, payment_mode, fragile, arrival_zone_id, updated_at) on core.orders to fastgo_order_writer;
grant select (size, cod_millimes) on core.parcels to fastgo_order_writer;
grant select (id, name) on core.zones to fastgo_order_writer;

-- ---- (5) the reasons that block a driver (R302, R305), replaced by their owner ---------------------------------------------------------------
-- The migrator cannot replace a function it does not own: the role is lent for these statements and the right taken back (as 0027).
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- 0044's reasons, plus R305 and the position as presence. In the contract's order of the assignment route:
--   offDuty           not on duty.
--   notAvailable      on duty, but neither a request of a phone nor a position within `driver_presence_seconds` before p_at (G-40, DA2).
--   zoneNotCovered    the pickup délégation is not in the driver's zones. With no order (p_order null): the driver has no zone at all.
--   insuranceExpired, inspectionExpired   the date is missing or before today in Africa/Tunis.
--   positionLost      R305, only a driver whose most recently seen phone is an iPhone (`platform = 'ios'`): on duty and no position within
--                     the window, whether or not requests continue. A phone of unknown platform is not judged.
--   callOnly          R305: no phone that is not removed, or the phone most recently seen was never seen (no request yet, so no session
--                     able to receive an offer).
-- `positionLost` and `callOnly` refuse `via: app` only; the caller (assign_mission, the service) leaves them out for `via: phone`.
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
  v_platform text;
  v_request_recent boolean;
  v_position_recent boolean;
begin
  select d.on_duty, d.position_at into v_on, v_position from core.driver_duty d where d.driver_id = p_driver;
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- The phone most recently seen (a never seen phone ranks last).
  select true, dv.last_seen_at, dv.platform into v_has_device, v_seen, v_platform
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
    select coalesce(o.departure_zone_id, a.zone_id) into v_zone
      from core.orders o left join core.addresses a on a.id = o.pickup_address_id where o.id = p_order;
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
  if not v_has_device or v_seen is null then
    v_reasons := array_append(v_reasons, 'callOnly');
  end if;
  return v_reasons;
end $$;

-- assign_mission of 0044, with the reasons filtered by the way: `positionLost` and `callOnly` refuse `via: app` only (BO-07). Everything else
-- is 0044's text.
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
  -- R302 and R305 again, under the lock. A phone assignment leaves out the two reasons of the app (positionLost, callOnly).
  v_reasons := array(select r from unnest(core.driver_block_reasons(p_driver, p_order, v_at)) with ordinality as t (r, i)
                      where p_via = 'app' or r not in ('positionLost', 'callOnly') order by i);
  if cardinality(v_reasons) > 0 then
    raise exception 'driver not assignable: %', v_reasons[1] using errcode = 'DR302', hint = v_reasons[1];
  end if;
  perform set_config('app.at', v_at::text, true);
  v_mission_status := case p_via when 'phone' then 'accepted' else 'proposed' end;
  insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at)
    values (p_order, p_driver, 'pickup', v_mission_status, v_at, case p_via when 'phone' then v_at end)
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
                            'status', v_mission_status, 'via', p_via, 'expires_at', null);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- (2, continued) the trigger that keeps the periods ------------------------------------------------------------------------------------
-- Owned by fastgo_driver_writer (below), so it writes the periods whoever updates the duty row (set_driver_duty, remove_driver_device, a
-- fixture). Going on opens a period at `since`; going off closes it at `since` (the new value). A period never overlaps the next: `since`
-- only moves forward (set_driver_duty, remove_driver_device: greatest).
create function core.driver_duty_track() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.on_duty then
      insert into core.driver_duty_periods (driver_id, starts_at) values (new.driver_id, new.since);
    end if;
  elsif new.on_duty and not old.on_duty then
    insert into core.driver_duty_periods (driver_id, starts_at) values (new.driver_id, new.since);
  elsif old.on_duty and not new.on_duty then
    update core.driver_duty_periods p set ends_at = greatest(new.since, p.starts_at) where p.driver_id = new.driver_id and p.ends_at is null;
  end if;
  return null;
end $$;
revoke execute on function core.driver_duty_track() from public;
create trigger driver_duty_track after insert or update of on_duty on core.driver_duty
  for each row execute function core.driver_duty_track();

-- ---- (6) the definers ---------------------------------------------------------------------------------------------------------------------------
-- POST /v1/positions (LIV-02, LIV-10, R305). The caller is the request's actor, never a parameter. p_items is the validated array of
-- samples (the API checked the shape, the 100 cap and the future `occurred_at`: nothing is written when it refuses). Returns
-- {"recorded": n, "ignored": n}.
--   * a point whose `event_id` the driver already sent with the same content is ignored; with other content: 55000 hint `eventReused`
--     and the whole batch is rolled back (a repeat inside the batch with other content too);
--   * a point taken when the driver was not on duty (judged by `occurred_at` against the duty periods, start included, end excluded) is
--     ignored and never stored;
--   * `position_at` = greatest(old, least(occurred_at, p_at)) over the recorded points: never backwards, never later than reception.
create function core.record_positions(p_items jsonb, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_item jsonb;
  v_event uuid;
  v_occurred timestamptz;
  v_lat double precision;
  v_lng double precision;
  v_acc double precision;
  v_seen jsonb := '{}'::jsonb;
  v_key text;
  v_content text;
  v_old record;
  v_recorded integer := 0;
  v_ignored integer := 0;
  v_max timestamptz;
begin
  if p_at is null or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'p_items and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- RV-19: the stored account decides, not the session's fields.
  if not exists (select 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- The duty row is locked: two batches of one driver run one after the other, and a duty change waits for this call or comes first.
  perform 1 from core.driver_duty d where d.driver_id = v_actor for update;
  for v_item in select e.value from jsonb_array_elements(p_items) as e (value) loop
    v_event := (v_item ->> 'event_id')::uuid;
    v_occurred := (v_item ->> 'occurred_at')::timestamptz;
    v_lat := (v_item ->> 'lat')::double precision;
    v_lng := (v_item ->> 'lng')::double precision;
    v_acc := (v_item ->> 'accuracy_m')::double precision;
    v_key := v_event::text;
    v_content := concat_ws('|', extract(epoch from v_occurred)::text, v_lat::text, v_lng::text, v_acc::text);
    if v_seen ? v_key then
      if v_seen ->> v_key is distinct from v_content then
        raise exception 'event id reused with other content' using errcode = '55000', hint = 'eventReused';
      end if;
      v_ignored := v_ignored + 1;
      continue;
    end if;
    v_seen := v_seen || jsonb_build_object(v_key, v_content);
    select p.occurred_at, public.ST_Y(p.location) as lat, public.ST_X(p.location) as lng, p.accuracy_m into v_old
      from core.driver_positions p where p.driver_id = v_actor and p.event_id = v_event;
    if found then
      if v_old.occurred_at is distinct from v_occurred or v_old.lat is distinct from v_lat
         or v_old.lng is distinct from v_lng or v_old.accuracy_m is distinct from v_acc then
        raise exception 'event id reused with other content' using errcode = '55000', hint = 'eventReused';
      end if;
      v_ignored := v_ignored + 1;
      continue;
    end if;
    if not exists (select 1 from core.driver_duty_periods p
                    where p.driver_id = v_actor and p.starts_at <= v_occurred and (p.ends_at is null or v_occurred < p.ends_at)) then
      v_ignored := v_ignored + 1;
      continue;
    end if;
    insert into core.driver_positions (driver_id, event_id, occurred_at, received_at, location, accuracy_m)
      values (v_actor, v_event, v_occurred, p_at, public.ST_SetSRID(public.ST_MakePoint(v_lng, v_lat), 4326), v_acc);
    v_recorded := v_recorded + 1;
    v_max := greatest(coalesce(v_max, '-infinity'::timestamptz), least(v_occurred, p_at));
  end loop;
  if v_recorded > 0 then
    update core.driver_duty d set position_at = greatest(coalesce(d.position_at, '-infinity'::timestamptz), v_max) where d.driver_id = v_actor;
  end if;
  return jsonb_build_object('recorded', v_recorded, 'ignored', v_ignored);
end $$;

-- driver_enrol of 0022 with the platform of the phone (`driver:enrol --platform android|ios`). The four-argument form stays (platform NULL).
create function core.driver_enrol(p_driver uuid, p_hash text, p_pin_hash text, p_label text, p_platform text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
begin
  if p_platform is null or p_platform not in ('android', 'ios') then
    raise exception 'platform must be android or ios' using errcode = 'check_violation';
  end if;
  v_id := core.driver_enrol(p_driver, p_hash, p_pin_hash, p_label);
  update core.driver_devices set platform = p_platform where id = v_id;
  return v_id;
end $$;

-- Who may call the dispatch reads: the stored role of the caller (RV-19), not the session's.
create function core.dispatch_actor(p_roles text[]) returns void
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' and a.role = any (p_roles)) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
end $$;

-- The orders waiting for a driver (R301): `confirmed`, no active pickup mission. An order with no pickup window or no zone at both ends
-- (made without a quote, before the API) cannot be shown by the contract's item and is left out; so is it of the count.
-- `waiting_since` is the time of the latest `confirmed` event of the order (the time of the order's last update when it has none).
create function core.dispatch_waiting() returns table (order_id uuid, waiting_since timestamptz, departure_zone uuid)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select o.id,
         coalesce((select max(e.occurred_at) from core.status_events e
                    where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'confirmed'), o.updated_at),
         coalesce(o.departure_zone_id, a.zone_id)
    from core.orders o left join core.addresses a on a.id = o.pickup_address_id
   where o.status = 'confirmed'
     and o.pickup_slot_start is not null and o.pickup_slot_end is not null
     and o.arrival_zone_id is not null and coalesce(o.departure_zone_id, a.zone_id) is not null
     and not exists (select 1 from core.missions m
                      where m.order_id = o.id and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
$$;

-- GET /v1/dispatch/queue (BO-06, DR07). Ordered by the start of the pickup slot, then `waiting_since`, then the id; the keyset is that triple.
-- `p_limit` rows are returned (the API asks for one more than the page). The cursor columns are the exact values, at microseconds.
create function core.dispatch_queue(p_zone uuid, p_service text, p_after_slot timestamptz, p_after_wait timestamptz, p_after_id uuid, p_limit integer)
  returns table (order_id uuid, tracking_number text, service text, slot_start timestamptz, slot_end timestamptz,
                 departure_zone_id uuid, departure_zone_name text, arrival_zone_id uuid, arrival_zone_name text,
                 parcel_count integer, cod_total bigint, payment_mode text, fragile boolean, bulky boolean,
                 waiting_since timestamptz, refusals integer, cursor_slot text, cursor_wait text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select o.id, o.tracking_number, o.service, o.pickup_slot_start, o.pickup_slot_end,
         w.departure_zone, dz.name, o.arrival_zone_id, az.name,
         (select count(*)::integer from core.parcels p where p.order_id = o.id),
         (select coalesce(sum(p.cod_millimes), 0)::bigint from core.parcels p where p.order_id = o.id),
         o.payment_mode, o.fragile,
         exists (select 1 from core.parcels p where p.order_id = o.id and p.size = 'large'),
         w.waiting_since,
         (select count(*)::integer from core.missions m where m.order_id = o.id and m.kind = 'pickup' and m.status in ('refused', 'expired')),
         to_char(o.pickup_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         to_char(w.waiting_since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from core.dispatch_waiting() w
    join core.orders o on o.id = w.order_id
    join core.zones dz on dz.id = w.departure_zone
    join core.zones az on az.id = o.arrival_zone_id
   where (p_zone is null or w.departure_zone = p_zone)
     and (p_service is null or o.service = p_service)
     and (p_after_id is null or (o.pickup_slot_start, w.waiting_since, o.id) > (p_after_slot, p_after_wait, p_after_id))
   order by o.pickup_slot_start, w.waiting_since, o.id
   limit p_limit;
end $$;

-- The header of the queue (A06): all the waiting orders (no filter), the drivers on a run, the drivers available, and the alert threshold.
-- Available (DispatchQueueCounts): every R302 check passes with no order (on duty, present, papers valid, one zone at least) and no mission
-- `proposed`, `accepted` or `arrived`. `positionLost` and `callOnly` are R305, not R302: they do not take a driver out of this count.
create function core.dispatch_counts(p_at timestamptz) returns table (waiting integer, drivers_on_run integer, drivers_available integer, refusals_alert_after integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select (select count(*)::integer from core.dispatch_waiting()),
         (select count(distinct m.driver_id)::integer from core.missions m where m.status in ('accepted', 'arrived') and m.end_reason is null),
         (select count(*)::integer from core.accounts a
           where a.role = 'driver' and a.status = 'active'
             and not exists (select 1 from unnest(core.driver_block_reasons(a.id, null, p_at)) r where r not in ('positionLost', 'callOnly'))
             and not exists (select 1 from core.missions m where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)),
         (select s.mission_refusals_alert from core.pricing_settings s);
end $$;

-- GET /v1/dispatch/drivers (BO-06, DR08 roles). Every active driver account judged for one order. 404 (no_data_found) for an unknown order;
-- 55000 hint `alreadyAssigned` (an active pickup mission, checked first as the assignment route does) or `notAssignable` (not `confirmed`).
-- `reasons`: for a driver on duty `onDuty` and `free` or `busy`, then every blocking reason in the order of the assignment route.
-- Ranked: eligible first (no blocking reason, the ones of the app included), then free before busy, then the fewest active missions, then
-- the name, then the id.
create function core.dispatch_drivers(p_order uuid, p_at timestamptz)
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

revoke execute on function core.driver_duty_track() from public;
revoke execute on function core.record_positions(jsonb, timestamptz) from public;
revoke execute on function core.driver_enrol(uuid, text, text, text, text) from public;
revoke execute on function core.dispatch_actor(text[]) from public;
revoke execute on function core.dispatch_waiting() from public;
revoke execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer) from public;
revoke execute on function core.dispatch_counts(timestamptz) from public;
revoke execute on function core.dispatch_drivers(uuid, timestamptz) from public;
grant execute on function core.record_positions(jsonb, timestamptz) to fastgo_app;
grant execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer) to fastgo_app;
grant execute on function core.dispatch_counts(timestamptz) to fastgo_app;
grant execute on function core.dispatch_drivers(uuid, timestamptz) to fastgo_app;

-- ---- (7) ownership of the definers --------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
alter function core.driver_duty_track() owner to fastgo_driver_writer;
alter function core.record_positions(jsonb, timestamptz) owner to fastgo_driver_writer;
alter function core.driver_enrol(uuid, text, text, text, text) owner to fastgo_driver_writer;
revoke create on schema core from fastgo_driver_writer;
grant create on schema core to fastgo_order_writer;
alter function core.dispatch_actor(text[]) owner to fastgo_order_writer;
alter function core.dispatch_waiting() owner to fastgo_order_writer;
alter function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer) owner to fastgo_order_writer;
alter function core.dispatch_counts(timestamptz) owner to fastgo_order_writer;
alter function core.dispatch_drivers(uuid, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
-- Granted by the new owner (a grant the migrator gave itself would vanish with the ownership): the staging command runs as the migrator.
select set_config('role', 'fastgo_driver_writer', true);
grant execute on function core.driver_enrol(uuid, text, text, text, text) to fastgo_migrator;

-- ---- the periods of the drivers on duty now ---------------------------------------------------------------------------------------------------
-- A driver already on duty when this migration runs has an open period from `since` (the trigger keeps them from here on).
insert into core.driver_duty_periods (driver_id, starts_at)
  select d.driver_id, d.since from core.driver_duty d where d.on_duty;
select set_config('role', 'none', true);
