-- GH-205 DA3 (LIV-03, LIV-04): the driver's missions. Plan 7703126029 (supervisor: plan OK with changes), plan-da3-posted.md.
-- Numbered 0029 at first, then 0033 at the merge with main (main has 0029_return_balance; 0030 to 0032 are taken).
--
-- * The driver gets NO right on orders, addresses or recipients. Four definers owned by the NOLOGIN `fastgo_driver_writer` (DA1, DA2)
--   read and write for him: `driver_missions` (the list and the one mission), `accept_mission`, `refuse_mission`, `mission_arrived`.
--   Executable by the app only.
-- * The caller comes from the request (`core.app_user_id()`), never from a parameter (supervisor change 1): nobody acts for another
--   driver. The stored account decides (RV-19). Another driver's mission is "not found", as an unknown one.
-- * Lock order of every write: the driver's account row FOR SHARE (as `assert_order_actor` of 0028: a close that committed first is seen,
--   one that comes later waits; RV-20), then the order FOR NO KEY UPDATE, then the mission FOR UPDATE (the order of `core.lock_order`, 0012,
--   so a customer's cancel cannot cross it), then the duty row FOR SHARE (DA2, 0027: `set_driver_duty` takes the duty row FOR UPDATE and
--   reads the missions after it). Nobody waits in a cycle. The account lock needs a column UPDATE right and a policy that never lets a
--   write through (the same pair as `order_writer_lock`, 0016): see "what the writer may read and write".
-- * Checks in the contract's order: replay by state first, then 409 `expired` / `notOffered`, then 422 `offDuty` (accept only).
--   The error is 55000 with the reason in the hint, the API turns it into the contract's answer. 22023 is a value the API should have
--   refused first (the DB is the last line, RV-22).
-- * The order moves `confirmed -> assigned` only when a PICKUP mission is accepted (regles.md, "Attribuee"); a delivery mission moves no
--   order state (supervisor change 3).
-- * Values (PROVISIONAL technical caps, supervisor 14 Dec): a refusal reason is 1 to 2000 code points after trimming; an `arrived`
--   `occurred_at` is at most 5 minutes after the reception. packages/domain/src/driver/constants.ts holds them, a test compares.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- columns ----------------------------------------------------------------------------------------------------------------------
-- RV-23: every CHECK says what NULL means. `status` is NOT NULL, so `status not in (...)` is never NULL. `(status = 'refused') = (x is not
-- null)` compares two booleans, neither is NULL.
alter table core.missions
  add column accepted_at timestamptz,
  add column refusal_reason text;

-- Rows made before this migration (DEV DATA ONLY: no staging or production database exists on 14 Dec 2026, review round 1 of DA3).
-- An accepted or arrived mission, or one with an arrival, gets the acceptance time it must have: its offer, or its arrival if that is
-- earlier. The backfill is checked by driver-missions-backfill.int.test.ts.
-- core.missions forces row-level security, even for its owner, and the migrator has no policy on it: without the two ALTERs the UPDATE
-- would match no row (0014 does the same around its backfill). Both are in this migration's transaction.
alter table core.missions no force row level security;
update core.missions
   set accepted_at = least(offered_at, coalesce(arrived_at, offered_at))
 where accepted_at is null and (status in ('accepted', 'arrived') or arrived_at is not null);
alter table core.missions force row level security;

alter table core.missions
  -- accepted and arrived always carry the acceptance time
  add constraint missions_accepted_at check (status not in ('accepted', 'arrived') or accepted_at is not null),
  -- the arrival is never before the acceptance (a NULL arrival is "not arrived yet")
  add constraint missions_arrived_after_accept check (arrived_at is null or (accepted_at is not null and arrived_at >= accepted_at));
-- A refusal has its reason, and only a refusal has one; 1 to 2000 code points (MISSION_REFUSAL_REASON_*), something besides blanks.
-- NOT VALID: an old `refused` row has no reason, and the reason is free text with no list, so there is no value to backfill it with.
-- The check holds for every new row and every update from now on; a LATER migration validates it (`validate constraint`) once the old rows
-- are dealt with. Dev data only, as above.
alter table core.missions
  add constraint missions_refusal_reason check ((status = 'refused') = (refusal_reason is not null)
    and (refusal_reason is null or (char_length(refusal_reason) between 1 and 2000 and refusal_reason ~ '[^[:space:]]'
                                    and refusal_reason !~ '^[[:space:]]|[[:space:]]$'))) not valid;

-- The read-only login reads every column but the hashes (the rule of core.protect, as 0011 did for its columns).
grant select (accepted_at, refusal_reason) on core.missions to fastgo_readonly;

-- The contract scopes the event ids of a driver per driver (`event_id` of the envelope): the stored `event_id` stays a server id.
alter table core.status_events
  add column client_event_id uuid,
  -- RV-23: a client id always has its actor (a NULL actor would make the unique index below accept a repeat)
  add constraint status_events_client_event_actor check (client_event_id is null or actor_id is not null);
create unique index status_events_client_event on core.status_events (actor_id, client_event_id) where client_event_id is not null;

-- ---- what the writer may read and write -------------------------------------------------------------------------------------------
-- Every policy below limits a row to the signed-in driver's own missions: the definers also say it in their own WHERE (two layers).
-- Missions. (0027 granted `driver_id, status` and made the policy `driver_writer_select_mine`, `driver_id = core.app_user_id()`: the one
-- select policy of this role on missions, so it reads nobody else's row; the read and the writes need more columns.)
grant select (id, order_id, kind, offered_at, expires_at, accepted_at, arrived_at, finished_at) on core.missions to fastgo_driver_writer;
grant update (status, accepted_at, arrived_at, refusal_reason) on core.missions to fastgo_driver_writer;
create policy driver_writer_update on core.missions for update to fastgo_driver_writer
  using (driver_id = core.app_user_id()) with check (driver_id = core.app_user_id());

-- The driver's own account row, locked FOR SHARE first by the three writers (RV-20). A lock needs UPDATE on at least one column: the
-- right and the policy are those of `order_writer_lock` (0016), and the policy never lets a write through (WITH CHECK false).
grant update (updated_at) on core.accounts to fastgo_driver_writer;
create policy driver_writer_lock on core.accounts for update to fastgo_driver_writer
  using (id = core.app_user_id()) with check (false);

-- Orders: the columns of the mission read, and the status (locked, and moved `confirmed -> assigned` by a pickup accept).
grant select (id, tracking_number, status, service, payment_mode, total_millimes, pickup_address_id, recipient_id, sender_name,
              pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end, departure_zone_id, arrival_zone_id)
  on core.orders to fastgo_driver_writer;
grant update (status) on core.orders to fastgo_driver_writer;
create policy driver_writer_select on core.orders for select to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = orders.id and m.driver_id = core.app_user_id()));
create policy driver_writer_update on core.orders for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = orders.id and m.driver_id = core.app_user_id()))
  with check (status = 'assigned');

-- `updated_at` and `ended_at` of an order use the API's clock when the order writer or the driver writer moves it (as 0012).
create or replace function core.orders_touch() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  v_end constant text[] := array['delivered', 'partially_delivered', 'returned', 'lost', 'canceled'];
  v_at timestamptz;
begin
  if current_user in ('fastgo_order_writer', 'fastgo_driver_writer') then
    v_at := nullif(current_setting('app.at', true), '')::timestamptz;
  end if;
  v_at := coalesce(v_at, now());
  new.updated_at := v_at;
  if new.status is distinct from old.status then
    new.ended_at := case when new.status = any (v_end) then v_at else null end;
  end if;
  return new;
end $$;

-- Parcels, addresses, recipients, zones: read only, the columns of the mission read, only what hangs on one of his missions.
grant select (id, order_id, status, size, weight_declared_g, cod_millimes, proof_level) on core.parcels to fastgo_driver_writer;
create policy driver_writer_select on core.parcels for select to fastgo_driver_writer
  using (exists (select 1 from core.orders o where o.id = parcels.order_id));
grant select (id, name, address_id) on core.recipients to fastgo_driver_writer;
create policy driver_writer_select on core.recipients for select to fastgo_driver_writer
  using (exists (select 1 from core.orders o where o.recipient_id = recipients.id));
grant select (id, line, landmark, location, zone_id) on core.addresses to fastgo_driver_writer;
create policy driver_writer_select on core.addresses for select to fastgo_driver_writer
  using (exists (select 1 from core.orders o where o.pickup_address_id = addresses.id)
         or exists (select 1 from core.recipients r where r.address_id = addresses.id));
grant select (id, name) on core.zones to fastgo_driver_writer;

-- The history: the events of his own orders (the replay of an event id, the time of the last event), and one written event each.
grant select (order_id, subject_type, subject_id, to_status, actor_id, client_event_id, occurred_at, received_at) on core.status_events to fastgo_driver_writer;
grant insert (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at, client_event_id)
  on core.status_events to fastgo_driver_writer;
create policy driver_writer_select on core.status_events for select to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = status_events.order_id and m.driver_id = core.app_user_id()));
create policy driver_writer_insert on core.status_events for insert to fastgo_driver_writer
  with check (actor_id = core.app_user_id()
    and exists (select 1 from core.missions m where m.order_id = status_events.order_id and m.driver_id = core.app_user_id()));

-- ---- the definers, created by their owner -----------------------------------------------------------------------------------------
-- (The same lend of CREATE as 0027: the role switch is local to the migration's transaction.)
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- LIV-04. The signed-in driver's LIVE missions (proposed and not expired, accepted, arrived): oldest `offered_at` first, keyset on
-- (offered_at, id). `p_id` reads ONE mission of the caller in ANY state (review round 1 of DA3, S1: the replay of an event after the
-- mission was finished by a cancel still has to find it); the live filters below are for the list only. Exactly the contract's fields
-- (plus `accepted_at`, which the API reads and does not send): no phone of anybody, no earnings, `delivery_name` and both `note`s NULL while
-- `proposed` (AL05; a landmark is free text and can hold a phone number). A mission whose pickup or delivery zone is unknown (an order
-- with no quote and a recipient with no address) is not read at all: the contract's `zone_id` is never null. A `proposed` mission of an
-- order that has ended (delivered, partially_delivered, returned, lost, canceled) is not on offer, so it is not listed. Cash (supervisor change 2): a delivery mission = the COD of the parcels that are not `canceled`, plus the order total
-- when the payment is `cashDelivery`; a pickup mission = the order total when `cashPickup`; NULL when 0. A caller who is not an active
-- driver reads nothing.
create function core.driver_missions(p_statuses text[], p_after_offered timestamptz, p_after_id uuid, p_limit integer, p_at timestamptz,
                                     p_id uuid default null)
  returns table (id uuid, order_id uuid, tracking_number text, kind text, status text, offered_at timestamptz, cursor_at text,
                 expires_at timestamptz, arrived_at timestamptz, finished_at timestamptz, service text,
                 pickup_name text, pickup_street text, pickup_zone_id uuid, pickup_zone_name text, pickup_note text,
                 pickup_latitude double precision, pickup_longitude double precision, pickup_window_start timestamptz, pickup_window_end timestamptz,
                 delivery_name text, delivery_street text, delivery_zone_id uuid, delivery_zone_name text, delivery_note text,
                 delivery_latitude double precision, delivery_longitude double precision, delivery_window_start timestamptz, delivery_window_end timestamptz,
                 parcel_count integer, parcel_size text, weight_grams bigint, cash_to_collect_millimes bigint, proof_level text,
                 accepted_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, m.order_id, o.tracking_number, m.kind, m.status, m.offered_at,
         to_char(m.offered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         m.expires_at, m.arrived_at, m.finished_at, o.service,
         o.sender_name, pa.line, coalesce(o.departure_zone_id, pa.zone_id), dz.name,
         case when m.status = 'proposed' then null else nullif(pa.landmark, '') end,
         public.ST_Y(pa.location::public.geometry), public.ST_X(pa.location::public.geometry), o.pickup_slot_start, o.pickup_slot_end,
         case when m.status = 'proposed' then null else r.name end, coalesce(ra.line, ''), coalesce(o.arrival_zone_id, ra.zone_id), az.name,
         case when m.status = 'proposed' then null else nullif(ra.landmark, '') end, public.ST_Y(ra.location::public.geometry), public.ST_X(ra.location::public.geometry),
         o.delivery_slot_start, o.delivery_slot_end,
         p.n, coalesce(p.size, 'document'), p.weight,
         nullif(case when m.kind = 'delivery' then p.cod + (case when o.payment_mode = 'cashDelivery' then o.total_millimes else 0 end)
                     else (case when o.payment_mode = 'cashPickup' then o.total_millimes else 0 end) end, 0),
         coalesce(p.proof, 'codeOrPhotoWithPosition'), m.accepted_at
    from core.missions m
    join core.orders o on o.id = m.order_id
    join core.addresses pa on pa.id = o.pickup_address_id
    join core.recipients r on r.id = o.recipient_id
    left join core.addresses ra on ra.id = r.address_id
    left join core.zones dz on dz.id = coalesce(o.departure_zone_id, pa.zone_id)
    left join core.zones az on az.id = coalesce(o.arrival_zone_id, ra.zone_id)
    cross join lateral (
      select count(*)::integer as n,
             (array['document', 'small', 'medium', 'large'])[max(case pc.size when 'document' then 1 when 'small' then 2 when 'medium' then 3 else 4 end)] as size,
             coalesce(sum(pc.weight_declared_g), 0)::bigint as weight,
             coalesce(sum(pc.cod_millimes), 0)::bigint as cod,
             (array['codeOrPhotoWithPosition', 'codeOrSignatureAndPhoto', 'codeOrAgentPhoneWithSignatureAndPhoto'])
               [max(case pc.proof_level when 'codeOrPhotoWithPosition' then 1 when 'codeOrSignatureAndPhoto' then 2 else 3 end)] as proof
        from core.parcels pc where pc.order_id = m.order_id and pc.status <> 'canceled') p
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

-- Accept (LIV-03). Returns 'accepted', or 'replay' when the driver had already accepted it (nothing written).
create function core.accept_mission(p_mission uuid, p_at timestamptz) returns text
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
begin
  if p_mission is null or p_at is null then raise exception 'p_mission and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  -- RV-19: the stored account decides, not the session's fields. RV-20: the row is locked FOR SHARE, FIRST (before the order, the
  -- mission and the duty row): a close that committed first is seen as closed, one that comes later waits for this transaction.
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- The order of the mission, read WITHOUT a lock (the order id never changes): the locks below start with the order. Another driver's
  -- mission and an unknown one are the same answer.
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  -- LOCK ORDER (0012 lock_order): the order, then the mission, then (below) the duty row.
  select o.status into v_order_status from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.expires_at, m.offered_at into v_kind, v_status, v_expires, v_offered
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  -- 1. replay by state: nothing written, even after expires_at and even off duty
  if v_status = 'accepted' then return 'replay'; end if;
  -- 2. expired (the state, or a delay that has passed), then notOffered (any other state than proposed; a pickup whose order is not
  --    `confirmed` any more is not on offer either: a customer cancel that committed first, or a dispatch bug)
  if v_status = 'expired' or (v_status = 'proposed' and v_expires is not null and p_at > v_expires) then
    raise exception 'the offer is over' using errcode = '55000', hint = 'expired';
  end if;
  -- A delivery mission is not on offer once its order has ended (S4 of review round 1: a delivery mission on a canceled, lost, returned or
  -- delivered order must not be accepted, it would be listed with cash to collect). Nor one whose pickup or delivery zone is unknown (it is
  -- not read, see driver_missions).
  if v_status <> 'proposed'
     or (v_kind = 'pickup' and v_order_status is distinct from 'confirmed')
     or (v_kind = 'delivery' and v_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
     or not exists (select 1 from core.orders o join core.addresses pa on pa.id = o.pickup_address_id
                      join core.recipients r on r.id = o.recipient_id left join core.addresses ra on ra.id = r.address_id
                     where o.id = v_order and coalesce(o.departure_zone_id, pa.zone_id) is not null
                       and coalesce(o.arrival_zone_id, ra.zone_id) is not null) then
    raise exception 'the mission is not on offer' using errcode = '55000', hint = 'notOffered';
  end if;
  -- 3. off duty (DA2's row, shared: `set_driver_duty` waits for this transaction). No row is "off, never set".
  select d.on_duty into v_on from core.driver_duty d where d.driver_id = v_actor for share;
  if not coalesce(v_on, false) then
    raise exception 'the driver is not on duty' using errcode = '55000', hint = 'offDuty';
  end if;

  -- The time of the change: the API's clock, never before the offer nor the last event of the order (the history reads in order).
  v_at := greatest(p_at, v_offered, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), p_at));
  perform set_config('app.at', v_at::text, true);
  update core.missions set status = 'accepted', accepted_at = v_at where id = p_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
    values (v_order, 'mission', p_mission, 'proposed', 'accepted', v_actor, v_at, p_at);
  -- Only a PICKUP mission moves the order (regles.md "Attribuee": a driver accepts the mission): the order was `confirmed` (checked above).
  if v_kind = 'pickup' then
    update core.orders set status = 'assigned' where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
      values (v_order, 'order', v_order, 'confirmed', 'assigned', v_actor, v_at, p_at);
  end if;
  return 'accepted';
end $$;

-- Refuse (LIV-03, the motivated refusal). Returns 'refused', or 'replay'. Works off duty (contract). The reason is trimmed here too.
create function core.refuse_mission(p_mission uuid, p_reason text, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_reason text;
  v_order uuid;
  v_status text;
  v_expires timestamptz;
  v_offered timestamptz;
  v_at timestamptz;
begin
  if p_mission is null or p_reason is null or p_at is null then
    raise exception 'p_mission, p_reason and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- RV-19, RV-20: as accept_mission, FOR SHARE and first.
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- The last line (RV-22): the API refused these first, with a 400 on `reason`.
  v_reason := regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  if char_length(v_reason) not between 1 and 2000 then
    raise exception 'the reason is 1 to 2000 characters' using errcode = '22023', hint = 'reason';
  end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.status, m.expires_at, m.offered_at into v_status, v_expires, v_offered
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  if v_status = 'refused' then return 'replay'; end if;
  if v_status = 'expired' or (v_status = 'proposed' and v_expires is not null and p_at > v_expires) then
    raise exception 'the offer is over' using errcode = '55000', hint = 'expired';
  end if;
  if v_status <> 'proposed' then
    raise exception 'the mission is not on offer' using errcode = '55000', hint = 'notOffered';
  end if;

  v_at := greatest(p_at, v_offered, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), p_at));
  update core.missions set status = 'refused', refusal_reason = v_reason where id = p_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at)
    values (v_order, 'mission', p_mission, 'proposed', 'refused', v_actor, v_at, p_at);
  return 'refused';
end $$;

-- The `arrived` event (R402): accepted -> arrived. THE ORDER OF THE ANSWERS (review round 1 of DA3, N5), the same in the API's first layer:
--   1. the mission cannot take this event in any case (`proposed`, `refused`, `expired`): 409 illegalMove, nothing recorded, the id stays free;
--   2. the same event id already recorded by this driver: the same mission, type and time answer 'replay' (200, even when the mission has
--      moved on: arrived, or finished by a customer's cancel); anything else is 'eventReused' (409), before the thread is looked at;
--   3. any other state than `accepted` (`arrived` with a new id, `finished`): 409 illegalMove, nothing recorded;
--   4. the time: not before the acceptance, not after the reception plus 5 minutes (22023, hint occurred_at).
-- (A 400 on the body, which the API gives before any of these, comes first of all.) Replay by (driver, event id) reads after the locks.
-- The history keeps the phone's time clamped to the reception time (N2: a phone up to 5 minutes ahead must not push a later
-- `accepted_at` or event time into the future); `missions.arrived_at` keeps the phone's own time (the contract's `arrived_at`).
create function core.mission_arrived(p_mission uuid, p_event uuid, p_occurred_at timestamptz, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_accepted timestamptz;
  v_prior record;
  v_n integer;
begin
  if p_mission is null or p_event is null or p_occurred_at is null or p_at is null then
    raise exception 'p_mission, p_event, p_occurred_at and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- RV-19, RV-20: as accept_mission, FOR SHARE and first.
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.status, m.accepted_at into v_status, v_accepted
    from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  -- 1. a mission that never arrives
  if v_status in ('proposed', 'refused', 'expired') then
    raise exception 'a mission % cannot arrive', v_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 2. replay by event, read after the locks (two sends of the same event wait for each other here)
  select e.subject_id, e.to_status, e.occurred_at, e.received_at into v_prior
    from core.status_events e where e.actor_id = v_actor and e.client_event_id = p_event;
  if found then
    if v_prior.subject_id = p_mission and v_prior.to_status = 'arrived'
       and v_prior.occurred_at = least(p_occurred_at, v_prior.received_at) then return 'replay'; end if;
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  -- 3. the thread (the second layer: the API ran the domain's checkMissionMove first)
  if v_status is distinct from 'accepted' then
    raise exception 'a mission % cannot arrive', v_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- 4. the time (the last line: the API refused these first with a 400). 5 minutes = MISSION_EVENT_MAX_SKEW_MS.
  if p_occurred_at < v_accepted or p_occurred_at > p_at + interval '5 minutes' then
    raise exception 'occurred_at is before the acceptance or too far ahead' using errcode = '22023', hint = 'occurred_at';
  end if;

  -- The same event id on another mission, in another transaction that committed meanwhile, ends here (nothing is written yet).
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, received_at, client_event_id)
    values (v_order, 'mission', p_mission, 'accepted', 'arrived', v_actor, least(p_occurred_at, p_at), p_at, p_event)
    on conflict (actor_id, client_event_id) where client_event_id is not null do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'the event id was used for another event' using errcode = '55000', hint = 'eventReused';
  end if;
  update core.missions set status = 'arrived', arrived_at = p_occurred_at where id = p_mission;
  return 'arrived';
end $$;

revoke execute on function core.driver_missions(text[], timestamptz, uuid, integer, timestamptz, uuid) from public;
revoke execute on function core.accept_mission(uuid, timestamptz) from public;
revoke execute on function core.refuse_mission(uuid, text, timestamptz) from public;
revoke execute on function core.mission_arrived(uuid, uuid, timestamptz, timestamptz) from public;
grant execute on function core.driver_missions(text[], timestamptz, uuid, integer, timestamptz, uuid) to fastgo_app;
grant execute on function core.accept_mission(uuid, timestamptz) to fastgo_app;
grant execute on function core.refuse_mission(uuid, text, timestamptz) to fastgo_app;
grant execute on function core.mission_arrived(uuid, uuid, timestamptz, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
