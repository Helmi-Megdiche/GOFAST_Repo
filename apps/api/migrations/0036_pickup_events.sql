-- GH-230 LIV-04 R502: the `pickedUp` and `pickupFailed` events of a pickup mission (POST /v1/missions/{id}/events), slice 2 of P1c.
-- Numbered 0036: main has 0034_light_account.sql and slice 1 (PR #282) has 0035_mission_photos.sql, so this one is above both.
--
-- * Two definers owned by the NOLOGIN `fastgo_driver_writer`, in the shape of `mission_arrived` (0033): `mission_picked_up` and
--   `mission_pickup_failed`. The caller comes from the request (`core.app_user_id()`), never from a parameter.
-- * Lock order, as 0033: the driver's account row FOR SHARE, the order FOR NO KEY UPDATE, the mission FOR UPDATE, then (new) the
--   parcels of the order FOR UPDATE ordered by id (pickedUp) or the photo FOR UPDATE (pickupFailed). Nobody waits in a cycle.
-- * THE ORDER OF THE ANSWERS (the same as `mission_arrived`, and the API's first layer): 1. a mission that never takes an event
--   (`proposed`, `refused`, `expired`): 409 illegalMove; 2. the same event id already recorded by this driver: the same mission, type
--   and time answer 'replay' (200, even after the mission moved on or the photo was used), anything else is 'eventReused' (409);
--   3. any other state than `arrived` on a `pickup` mission: 409 illegalMove; 4. the time (22023 occurred_at); 5. what only the database
--   can know, 400s: a barcode that is not a parcel of the order (22023, hint unknownBarcode), a photo that is unknown or of another
--   mission (unknownPhoto) or used (photoUsed); 6. a scanned parcel that is not `to_collect`: 409 (55000, hint `parcelState:<i>`, i = its
--   index in `parcels`). The 400s of step 5 come after the replay on purpose: the replay of a `pickupFailed` finds its photo used.
-- * The event id is the mission's history row (`client_event_id`), with the event's type (`client_event_type`): `pickedUp` and
--   `pickupFailed` both end `arrived -> finished`, so the status alone cannot tell the replay of one from the other.
-- * The position (`location`, `accuracy_m`) and the `clock_untrusted` mark are kept on every row this event writes. The position never
--   refuses the event (R403); a phone clock that differs from the reception by more than the skew is marked, not refused.
-- * Values: the failure note is 1 to 2000 code points (the same PROVISIONAL technical cap as a refusal reason, MISSION_FAILURE_NOTE_*).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- columns and tables ------------------------------------------------------------------------------------------------------------
-- RV-23: `client_event_type` NULL = an event of 0033 (`arrived`) or a staff move; `accuracy_m` NULL = no position or no estimate;
-- `clock_untrusted` is NOT NULL (false by default).
alter table core.status_events
  add column client_event_type text,
  add column accuracy_m double precision,
  add column clock_untrusted boolean not null default false,
  add constraint status_events_client_event_type check (client_event_type is null or (client_event_id is not null
    and client_event_type in ('pickedUp', 'pickupFailed'))),
  add constraint status_events_accuracy check (accuracy_m is null or accuracy_m >= 0);

-- One active delivery mission per order (the pickedUp definer creates it once, `on conflict do nothing`).
create unique index missions_one_active_delivery on core.missions (order_id)
  where kind = 'delivery' and status in ('proposed', 'accepted', 'arrived') and end_reason is null;

-- The failures (R502): one row per failed pickup now, per failed parcel for a delivery later (`parcel_id`). The photo is used once (unique).
-- RV-23: reason_code NOT NULL, so `reason_code <> 'other'` is never NULL; `reason_note` NULL = no note.
create table core.mission_failures (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references core.orders (id),
  mission_id uuid not null references core.missions (id),
  parcel_id uuid references core.parcels (id),
  driver_id uuid not null references core.accounts (id),
  client_event_id uuid not null,
  reason_code text not null check (reason_code in ('recipientAbsent', 'phoneUnreachable', 'recipientRefused', 'addressIncorrect', 'other')),
  reason_note text check (reason_note is null or (char_length(reason_note) between 1 and 2000 and reason_note ~ '[^[:space:]]'
                                                  and reason_note !~ '^[[:space:]]|[[:space:]]$')),
  photo_id uuid not null unique references core.mission_photos (id),
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  constraint mission_failures_other_note check (reason_code <> 'other' or reason_note is not null)
);
create index mission_failures_mission on core.mission_failures (mission_id);
alter table core.mission_failures enable row level security;
alter table core.mission_failures force row level security;
revoke all on core.mission_failures from public;

-- ---- what the writer may read and write --------------------------------------------------------------------------------------------
-- Missions: the delivery mission it creates, and the end of the pickup (`finished_at`, `end_reason`).
grant insert (order_id, driver_id, kind, status, offered_at) on core.missions to fastgo_driver_writer;
grant update (finished_at, end_reason) on core.missions to fastgo_driver_writer;
create policy driver_writer_insert on core.missions for insert to fastgo_driver_writer
  with check (driver_id = core.app_user_id() and kind = 'delivery' and status = 'proposed');

-- Orders: `assigned -> picked_up` and `assigned -> pickup_failed` (the order states of the pickup, regles.md).
drop policy driver_writer_update on core.orders;
create policy driver_writer_update on core.orders for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = orders.id and m.driver_id = core.app_user_id()))
  with check (status in ('assigned', 'picked_up', 'pickup_failed'));

-- Parcels: the barcode is read to match the scans; `to_collect -> taken` for a scan, `to_collect -> canceled` for the rest, only while
-- the caller's pickup mission of that order is `arrived`.
grant select (barcode) on core.parcels to fastgo_driver_writer;
grant update (status) on core.parcels to fastgo_driver_writer;
create policy driver_writer_update on core.parcels for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = parcels.order_id and m.driver_id = core.app_user_id()
                    and m.kind = 'pickup' and m.status = 'arrived'))
  with check (status in ('taken', 'canceled'));

-- Photos: `used_at` is read and set once by the failure definer (RV-21: no other column, no other write). The USING has no `used_at is null`:
-- SELECT ... FOR UPDATE must still see a used photo, to answer `photoUsed` and not `unknownPhoto`; the definer checks `used_at`.
grant select (used_at) on core.mission_photos to fastgo_driver_writer;
grant update (used_at) on core.mission_photos to fastgo_driver_writer;
create policy driver_writer_update on core.mission_photos for update to fastgo_driver_writer
  using (driver_id = core.app_user_id()) with check (driver_id = core.app_user_id() and used_at is not null);

-- Failures: written by the definer, never read back by it.
grant insert (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
  on core.mission_failures to fastgo_driver_writer;
create policy driver_writer_insert on core.mission_failures for insert to fastgo_driver_writer with check (driver_id = core.app_user_id());

-- The history: the new columns of the rows it writes (the policy of 0033 still limits them to the driver's own orders).
grant select (client_event_type) on core.status_events to fastgo_driver_writer;
grant insert (reason_code, reason_note, location, accuracy_m, clock_untrusted, client_event_type) on core.status_events to fastgo_driver_writer;

-- ---- the definers, created by their owner ------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- `pickedUp` (LIV-04, R502 side): arrived -> finished on a pickup mission. The scanned parcels (barcodes) go `to_collect -> taken`, the
-- parcels of the order still `to_collect` go to `canceled` ("colis jamais remis au livreur", regles.md), the order goes `assigned ->
-- picked_up`, and the delivery mission is created `proposed` for the SAME driver (Helmi's ruling: the pickup driver delivers by default).
-- R304 (cash ceiling) and the depot route are not read here: no such data exists yet (open point of the slice).
-- Returns 'finished' or 'replay'.
create function core.mission_picked_up(p_mission uuid, p_event uuid, p_occurred_at timestamptz, p_barcodes text[],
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
       and v_prior.occurred_at = least(p_occurred_at, v_prior.received_at) then return 'replay'; end if;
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
  -- The delivery mission, once: `proposed` for the same driver (no end: expires_at NULL, as the pickup dispatch).
  insert into core.missions (order_id, driver_id, kind, status, offered_at) values (v_order, v_actor, 'delivery', 'proposed', v_time)
    on conflict (order_id) where kind = 'delivery' and status in ('proposed', 'accepted', 'arrived') and end_reason is null do nothing
    returning id into v_new;
  if v_new is not null then
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'mission', v_new, null, 'proposed', v_actor, v_time, p_at);
  end if;
  return 'finished';
end $$;

-- `pickupFailed` (R502): arrived -> finished with the end reason `pickupFailed`; the order goes `assigned -> pickup_failed` (staff reschedule
-- or cancel); the parcels stay `to_collect`. The photo is the caller's, of this mission, not used yet, and is marked used.
-- Returns 'finished' or 'replay'.
create function core.mission_pickup_failed(p_mission uuid, p_event uuid, p_occurred_at timestamptz, p_reason_code text, p_reason_note text,
                                           p_photo uuid, p_lat double precision, p_lng double precision, p_accuracy double precision,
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
  v_photo record;
  v_note text;
  v_n integer;
  v_time timestamptz;
  v_loc public.geography;
begin
  if p_mission is null or p_event is null or p_occurred_at is null or p_reason_code is null or p_photo is null
     or p_untrusted is null or p_at is null then
    raise exception 'p_mission, p_event, p_occurred_at, p_reason_code, p_photo, p_untrusted and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- The last line (RV-22): the API refused these first, with a 400 on `reason_code`, `reason_note` or `position`. The note is trimmed here too.
  if p_reason_code not in ('recipientAbsent', 'phoneUnreachable', 'recipientRefused', 'addressIncorrect', 'other') then
    raise exception 'reason_code is not in the list' using errcode = '22023', hint = 'reason_code';
  end if;
  v_note := regexp_replace(p_reason_note, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  if v_note = '' then v_note := null; end if;
  if p_reason_code = 'other' and v_note is null then
    raise exception 'reason_note is required for other' using errcode = '22023', hint = 'required';
  end if;
  if v_note is not null and char_length(v_note) > 2000 then
    raise exception 'reason_note is 1 to 2000 characters' using errcode = '22023', hint = 'reason_note';
  end if;
  if (p_lat is null) <> (p_lng is null) or (p_lat is null) <> (p_accuracy is null)
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 or p_accuracy < 0 then
    raise exception 'the position is lat, lng and accuracy together, in range' using errcode = '22023', hint = 'position';
  end if;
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
  -- 2. replay by event
  select e.subject_id, e.client_event_type, e.occurred_at, e.received_at into v_prior
    from core.status_events e where e.actor_id = v_actor and e.client_event_id = p_event;
  if found then
    if v_prior.subject_id = p_mission and v_prior.client_event_type = 'pickupFailed'
       and v_prior.occurred_at = least(p_occurred_at, v_prior.received_at) then return 'replay'; end if;
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  -- 3. the thread
  if v_status <> 'arrived' or v_kind <> 'pickup' or v_order_status <> 'assigned' then
    raise exception 'a % % mission of an order % cannot fail', v_status, v_kind, v_order_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 4. the time: bounded by the acceptance only, not by `arrived_at` (see `mission_picked_up`: offline and two-clock events, a contract bound)
  if p_occurred_at < v_accepted or p_occurred_at > p_at + interval '5 minutes' then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;
  -- 5. the photo: the caller's, of this mission, not used (locked, so two events cannot use it together)
  select ph.mission_id, ph.used_at into v_photo from core.mission_photos ph
   where ph.id = p_photo and ph.driver_id = v_actor and ph.mission_id = p_mission for update;
  if not found then raise exception 'photo unknown or of another mission' using errcode = '22023', hint = 'unknownPhoto'; end if;
  if v_photo.used_at is not null then raise exception 'photo already used' using errcode = '22023', hint = 'photoUsed'; end if;

  v_time := least(p_occurred_at, p_at);
  v_loc := case when p_lat is null then null else public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography end;
  perform set_config('app.at', p_at::text, true);
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                  client_event_id, client_event_type, reason_code, reason_note, location, accuracy_m, clock_untrusted)
    values (v_order, 'mission', p_mission, 'arrived', 'finished', v_actor, v_time, p_at, p_event, 'pickupFailed', p_reason_code, v_note,
            v_loc, p_accuracy, p_untrusted)
    on conflict (actor_id, client_event_id) where client_event_id is not null do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  update core.missions set status = 'finished', end_reason = 'pickupFailed', finished_at = v_time where id = p_mission;
  update core.orders set status = 'pickup_failed' where id = v_order;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at,
                                  reason_code, reason_note, location, accuracy_m, clock_untrusted)
    values (v_order, 'order', v_order, 'assigned', 'pickup_failed', v_actor, v_time, p_at, p_reason_code, v_note, v_loc, p_accuracy, p_untrusted);
  insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, reason_note, photo_id,
                                     occurred_at, received_at)
    values (v_order, p_mission, null, v_actor, p_event, p_reason_code, v_note, p_photo, v_time, p_at);
  update core.mission_photos set used_at = p_at where id = p_photo;
  return 'finished';
end $$;

revoke execute on function core.mission_picked_up(uuid, uuid, timestamptz, text[], double precision, double precision, double precision, boolean, timestamptz) from public;
revoke execute on function core.mission_pickup_failed(uuid, uuid, timestamptz, text, text, uuid, double precision, double precision, double precision, boolean, timestamptz) from public;
grant execute on function core.mission_picked_up(uuid, uuid, timestamptz, text[], double precision, double precision, double precision, boolean, timestamptz) to fastgo_app;
grant execute on function core.mission_pickup_failed(uuid, uuid, timestamptz, text, text, uuid, double precision, double precision, double precision, boolean, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
