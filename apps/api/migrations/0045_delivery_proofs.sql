-- GH-230 LIV-05 LIV-06 LIV-07 R401 R402: the delivery leg, the delivery codes and the proof by code (P1c slice 3).
-- Numbered 0045: main has 0041_phone_order.sql, and #256 may take 0042, so this one stays above both.
--
-- * `accept_mission` (0033) is replaced: accepting a DELIVERY mission is the departure (PROVISIONAL team choice, see `Mission` in the
--   contract). In the same transaction the parcels of the order `taken` or `at_depot` go `in_transit`, and the order goes `picked_up` ->
--   `in_transit`, each with its history row, as the pickup does. The codes are made by the API (the HMAC key is not in the database):
--   `delivery_code_targets` says which parcels need one, `make_delivery_codes` stores them, once (a replay makes none).
-- * `delivery_codes` gets the offline fingerprint of R402 (salt, iterations, fingerprint). The app never reads any of it: the table's
--   column grants of 0004 leave the new columns out, and the writer below is the only reader.
-- * `driver_mission_items` gives `MissionParcels.items` (barcode and `offline_check`) of the caller's missions.
-- * `parcel_proof` is the whole of `POST /v1/parcels/{id}/proofs` after the body check, in the answer order of the contract (steps 2 to
--   7). It RETURNS the 422 outcomes (a raise would roll back the count of wrong codes), and RAISES the 404 and the 409s (nothing written).
-- * R401 count: `delivery_codes.failed_attempts`, changed under the row lock of the parcel (T53). The limit is an argument (PROVISIONAL, the
--   API's `provisional.ts`). The code compare is constant time (`core.ct_equal`) on two HMACs.
-- * Alerts (R401, R402, R404, R407) go to `gestion.staff_alerts` (0035), whose kinds are extended here. R403 (distance) has no value, so it
--   raises nothing.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- columns and tables -------------------------------------------------------------------------------------------------------------
-- RV-23: all three offline columns are set together or none (a code made before this migration, or by the order's owner, has none: its
-- parcel then gets no `offline_check`). No grant to the app: column grants of 0004 name the old columns only.
alter table core.delivery_codes
  add column offline_salt bytea,
  add column offline_iterations integer,
  add column offline_fingerprint text,
  add column code_sealed text,
  add constraint delivery_codes_offline_all_or_none check (
    (offline_salt is null) = (offline_iterations is null) and (offline_salt is null) = (offline_fingerprint is null)),
  add constraint delivery_codes_offline_salt check (offline_salt is null or octet_length(offline_salt) = 16),
  add constraint delivery_codes_offline_iterations check (offline_iterations is null or offline_iterations >= 1),
  add constraint delivery_codes_offline_fingerprint check (offline_fingerprint is null or offline_fingerprint ~ '^[0-9a-f]{2}$');
-- SUI-02 (Helmi, 16 Dec 2026: no SMS of the code): `code_sealed` is the code itself, sealed by the API (AES-256-GCM, base64 of iv|ciphertext|tag; the
-- key comes from the API's HMAC key, which the database never sees), kept for the recipient link, which is not built yet. Nothing reads it:
-- the app has no grant on it, no definer returns it.

-- One row per proof the server answered with a verdict: the replay by event id (per driver), the gate of R401, the attempts. The proof itself
-- (`core.proofs`) is stored for a verified or rejected one; an online wrong code stores NO proof, only this row (so the replay answers the same 422).
-- verdict: `verified`, `rejected` (offline, or a state that changed), `codeInvalid` (online wrong code, 422), `agentRequired` (422 at the limit).
create table core.proof_attempts (
  id uuid primary key default gen_random_uuid(),
  parcel_id uuid not null references core.parcels (id),
  mission_id uuid not null references core.missions (id),
  driver_id uuid not null references core.accounts (id),
  client_event_id uuid not null,
  occurred_at timestamptz not null,
  received_at timestamptz not null,
  checked_offline boolean not null,
  offline_failed_attempts integer not null check (offline_failed_attempts >= 0),
  clock_untrusted boolean not null default false,
  verdict text not null check (verdict in ('verified', 'rejected', 'codeInvalid', 'agentRequired')),
  reason text check (reason in ('codeInvalid', 'timeOutOfWindow', 'clockUntrusted', 'missionEnded', 'stateChanged')),
  attempts_left integer check (attempts_left >= 0),
  proof_id uuid references core.proofs (id),
  constraint proof_attempts_reason check ((verdict = 'rejected') = (reason is not null)),
  constraint proof_attempts_event unique (driver_id, client_event_id)
);
create index proof_attempts_parcel on core.proof_attempts (parcel_id);
-- The floor of an offline proof reads the driver's latest attempt and latest history row.
create index proof_attempts_driver on core.proof_attempts (driver_id, occurred_at);
create index status_events_actor on core.status_events (actor_id, occurred_at);
alter table core.proof_attempts enable row level security;
alter table core.proof_attempts force row level security;
revoke all on core.proof_attempts from public;

-- The alert kinds of this slice (R401 agent, R402 agent, R404 operations, R407 agent).
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind check (kind in
  ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
   'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged'));

-- Equal strings in a time that does not depend on where they differ (two HMACs of the same length: the lengths are public).
create function core.ct_equal(a text, b text) returns boolean
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select octet_length(a) = octet_length(b)
     and coalesce((select bit_or(get_byte(convert_to(a, 'UTF8'), i) # get_byte(convert_to(b, 'UTF8'), i))
                     from generate_series(0, octet_length(a) - 1) i), 0) = 0
$$;
revoke execute on function core.ct_equal(text, text) from public;
grant execute on function core.ct_equal(text, text) to fastgo_driver_writer;

-- ---- what the writer may read and write ---------------------------------------------------------------------------------------------
grant usage on schema gestion to fastgo_driver_writer;

-- Orders: `picked_up -> in_transit` at the acceptance, `in_transit -> delivered | partially_delivered` at the last proof (the policy of 0037 is replaced).
grant select (ended_at) on core.orders to fastgo_driver_writer;
drop policy driver_writer_update on core.orders;
create policy driver_writer_update on core.orders for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = orders.id and m.driver_id = core.app_user_id()))
  with check (status in ('assigned', 'picked_up', 'pickup_failed', 'in_transit', 'delivered', 'partially_delivered'));

-- Parcels: `taken | at_depot -> in_transit` (a delivery accepted) and `in_transit -> handed_over` (a verified proof), only while the caller's DELIVERY
-- mission of that order is `accepted` or `arrived`. A second permissive policy next to the pickup one of 0037.
grant select (barcode, position) on core.parcels to fastgo_driver_writer;
create policy driver_writer_update_delivery on core.parcels for update to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = parcels.order_id and m.driver_id = core.app_user_id()
                    and m.kind = 'delivery' and m.status in ('accepted', 'arrived')))
  with check (status in ('in_transit', 'handed_over'));

-- The history: the move of a parcel out of `in_transit` is read (R402 `missionEnded`), and the mission's end is written.
grant select (from_status) on core.status_events to fastgo_driver_writer;

-- Missions: the end of a delivery mission (`status`, `finished_at` are granted by 0033 and 0037). Nothing new.

-- Proofs: written by the definer (the id is made there, so no RETURNING and no SELECT right).
grant insert (id, parcel_id, kind, code_verified, captured_at, location) on core.proofs to fastgo_driver_writer;
create policy driver_writer_insert on core.proofs for insert to fastgo_driver_writer
  with check (exists (select 1 from core.parcels p join core.missions m on m.order_id = p.order_id
                       where p.id = proofs.parcel_id and m.driver_id = core.app_user_id() and m.kind = 'delivery'));

-- Delivery codes: of the parcels of his delivery missions. The hash and the salt are read by the definers only.
grant select (id, parcel_id, code_hash, failed_attempts, expires_at, offline_salt, offline_iterations, offline_fingerprint)
  on core.delivery_codes to fastgo_driver_writer;
grant insert (parcel_id, code_hash, code_sealed, expires_at, offline_salt, offline_iterations, offline_fingerprint) on core.delivery_codes to fastgo_driver_writer;
grant update (failed_attempts) on core.delivery_codes to fastgo_driver_writer;
create policy driver_writer_select on core.delivery_codes for select to fastgo_driver_writer
  using (exists (select 1 from core.parcels p join core.missions m on m.order_id = p.order_id
                  where p.id = delivery_codes.parcel_id and m.driver_id = core.app_user_id() and m.kind = 'delivery'));
create policy driver_writer_insert on core.delivery_codes for insert to fastgo_driver_writer
  with check (exists (select 1 from core.parcels p join core.missions m on m.order_id = p.order_id
                       where p.id = delivery_codes.parcel_id and m.driver_id = core.app_user_id() and m.kind = 'delivery'));
create policy driver_writer_update on core.delivery_codes for update to fastgo_driver_writer
  using (exists (select 1 from core.parcels p join core.missions m on m.order_id = p.order_id
                  where p.id = delivery_codes.parcel_id and m.driver_id = core.app_user_id() and m.kind = 'delivery'))
  with check (exists (select 1 from core.parcels p join core.missions m on m.order_id = p.order_id
                       where p.id = delivery_codes.parcel_id and m.driver_id = core.app_user_id() and m.kind = 'delivery'));

-- Attempts: internal to the writer.
grant select (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, verdict, reason, attempts_left) on core.proof_attempts to fastgo_driver_writer;
grant insert (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline, offline_failed_attempts,
              clock_untrusted, verdict, reason, attempts_left, proof_id) on core.proof_attempts to fastgo_driver_writer;
create policy driver_writer_select on core.proof_attempts for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on core.proof_attempts for insert to fastgo_driver_writer with check (driver_id = core.app_user_id());

-- Alerts: insert only, never read back.
grant insert (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at) on gestion.staff_alerts to fastgo_driver_writer;
create policy driver_writer_insert on gestion.staff_alerts for insert to fastgo_driver_writer with check (driver_id = core.app_user_id());

-- ---- the definers, created by their owner -------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- Accept (LIV-03), now with the departure of a delivery mission. Returns 'accepted', or 'replay' when the driver had already accepted it.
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
    -- LIV-05, the departure (PROVISIONAL, Helmi to confirm): the parcels this leg covers (`taken`, `at_depot`) leave, the order goes En route.
    -- The mission is `accepted` first: the parcels policy of the writer lets the UPDATE through only then. Each UPDATE is checked for one row.
    for v_p in select p.id, p.status from core.parcels p where p.order_id = v_order and p.status in ('taken', 'at_depot') order by p.id for update loop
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

-- The parcels of the caller's accepted or arrived DELIVERY mission that are `in_transit` and have no code yet. Nothing for any other mission.
create function core.delivery_code_targets(p_mission uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id
    from core.missions m join core.parcels p on p.order_id = m.order_id
   where m.id = p_mission and m.driver_id = core.app_user_id() and m.kind = 'delivery' and m.status in ('accepted', 'arrived')
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
     and p.status = 'in_transit'
     and not exists (select 1 from core.delivery_codes c where c.parcel_id = p.id)
   order by p.position, p.id
$$;

-- Stores the codes the API made: p_codes is a JSON array of {parcel_id, code_hash, code_sealed, salt_hex, fingerprint, iterations}. Only for a parcel that
-- is `in_transit` on the caller's accepted or arrived delivery mission and has no code: any other entry is skipped. Returns the parcels that got
-- a code NOW (a replay, or a second call, returns none: the first code stays). Same lock order as every writer.
create function core.make_delivery_codes(p_mission uuid, p_codes jsonb, p_expires_at timestamptz, p_at timestamptz) returns setof uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_kind text;
  v_status text;
  e jsonb;
  v_parcel uuid;
  v_n integer;
begin
  if p_mission is null or p_codes is null or p_expires_at is null or p_at is null or jsonb_typeof(p_codes) <> 'array' then
    raise exception 'p_mission, p_codes (an array), p_expires_at and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status into v_kind, v_status from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  if v_kind <> 'delivery' or v_status not in ('accepted', 'arrived') then
    raise exception 'a % % mission makes no codes', v_status, v_kind using errcode = '55000', hint = 'illegalMove';
  end if;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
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

-- LIV-04, R402: `MissionParcels.items` of the caller's missions p_ids, one row per parcel. Rows only for a mission that is `accepted`, `arrived` or
-- `finished` (an offer shows the totals only). The offline columns are NULL unless this is the caller's `delivery` mission in `accepted` or
-- `arrived`, the parcel is `in_transit`, it has an offline code that has not expired and has an attempt left (the R401 limit p_limit minus the
-- failures counted), and no proof rejected with `codeInvalid` exists. `valid_until` is FIXED: the mission's `accepted_at` plus the validity (p_validity_s seconds), cut at the code's expiry (the same value as the
-- offline time check of `parcel_proof`, whenever it is read).
create function core.driver_mission_items(p_ids uuid[], p_limit integer, p_validity_s integer, p_at timestamptz)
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
    left join core.delivery_codes c on c.parcel_id = p.id
    cross join lateral (
      select (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and p.status = 'in_transit'
              and c.offline_salt is not null and c.failed_attempts < p_limit and c.expires_at > p_at
              and m.accepted_at + make_interval(secs => p_validity_s) > p_at
              and not exists (select 1 from core.proof_attempts a where a.parcel_id = p.id and a.verdict = 'rejected' and a.reason = 'codeInvalid')) as ok) k
   where m.id = any (p_ids) and m.driver_id = core.app_user_id() and m.status in ('accepted', 'arrived', 'finished')
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
   order by m.id, p.position, p.id
$$;

-- R401, R402, LIV-06: one proof by code. The caller is the request's actor. THE ORDER OF THE ANSWERS is the contract's (parcel-proofs.yaml):
--   (the API has answered the 400 on the body) 2. 404: the parcel is not on a delivery mission of the caller; then, the last line of the time
--   400 (22023 occurred_at: before the acceptance, or more than 5 minutes ahead of the reception); 3. replay by (driver, event id), the first
--   verdict again; 4. the event id for another parcel or time: 55000 eventReused; 5. a state that does not allow the proof: online 55000
--   illegalMove, offline by time (`missionEnded`, or `stateChanged` after the compare); 6. the gate of R401: 'gate'; 7. the compare.
-- Returns a JSON object: outcome (verified | rejected | codeInvalid | agentRequired | gate), reason, attempts_left, mission_status.
-- p_code_hash is the API's HMAC of the typed code with the parcel, compared with the stored one in constant time.
create function core.parcel_proof(p_parcel uuid, p_event uuid, p_occurred_at timestamptz, p_client_sent_at timestamptz,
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
   order by (m.status in ('accepted', 'arrived')) desc, m.offered_at desc limit 1;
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
      insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
        values ('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'missionEnded'),
                'proof:' || p_parcel::text || ':rejected:missionEnded', p_at) on conflict do nothing;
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
    insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
      values (case when v_reason = 'stateChanged' then 'proofStateChanged' else 'proofRejected' end,
              case when v_reason = 'stateChanged' then 'R407' else 'R402' end, 'agent', v_actor, 'parcel', p_parcel::text,
              jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at) on conflict do nothing;
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- The code row: every parcel of a delivery has one (the API makes it at the acceptance); a missing one cannot be proved.
  if v_dc.id is null then raise exception 'the parcel has no code' using errcode = '55000', hint = 'illegalMove'; end if;

  -- 6. the gate of R401: a proof rejected with `codeInvalid`, or the count at the limit. An ONLINE proof with a code that has expired is for an agent
  --    too; offline, the expiry is a time check of step 7 (`timeOutOfWindow` when captured after it).
  if exists (select 1 from core.proof_attempts a where a.parcel_id = p_parcel and a.verdict = 'rejected' and a.reason = 'codeInvalid')
     or v_dc.failed_attempts >= p_limit or (not p_offline and p_at > v_dc.expires_at) then
    if not p_offline and p_at > v_dc.expires_at and v_dc.failed_attempts < p_limit then
      -- the code is dead: an agent hears of the parcel (R401), once
      insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
        values ('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'codeExpired'),
                'proof:' || p_parcel::text || ':agent', p_at) on conflict do nothing;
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
      insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
        values ('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', v_reason),
                'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at) on conflict do nothing;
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
      insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
        values ('proofTampered', 'R404', 'operations', v_actor, 'parcel', p_parcel::text, jsonb_build_object('offline_failed_attempts', p_offline_failed),
                'proof:' || p_parcel::text || ':tampered', p_at) on conflict do nothing;
      insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
        values ('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at)
        on conflict do nothing;
      return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, attempts_left)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted, 'agentRequired', 0);
    insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
      values ('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at)
      on conflict do nothing;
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
    insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
      values ('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at)
      on conflict do nothing;
    return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
  end if;
  insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                   offline_failed_attempts, clock_untrusted, verdict, attempts_left)
    values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted,
            case when v_count >= p_limit then 'agentRequired' else 'codeInvalid' end, greatest(p_limit - v_count, 0));
  if v_count >= p_limit then
    insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
      values ('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at)
      on conflict do nothing;
    return jsonb_build_object('outcome', 'agentRequired', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;
  return jsonb_build_object('outcome', 'codeInvalid', 'reason', null, 'attempts_left', p_limit - v_count, 'mission_status', v_mstatus);
end $$;

revoke execute on function core.delivery_code_targets(uuid) from public;
revoke execute on function core.make_delivery_codes(uuid, jsonb, timestamptz, timestamptz) from public;
revoke execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) from public;
revoke execute on function core.parcel_proof(uuid, uuid, timestamptz, timestamptz, double precision, double precision, double precision,
                                             text, boolean, integer, integer, integer, integer, timestamptz) from public;
grant execute on function core.delivery_code_targets(uuid) to fastgo_app;
grant execute on function core.make_delivery_codes(uuid, jsonb, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) to fastgo_app;
grant execute on function core.parcel_proof(uuid, uuid, timestamptz, timestamptz, double precision, double precision, double precision,
                                            text, boolean, integer, integer, integer, integer, timestamptz) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
-- RV-21: no route inserts a delivery code as the app (the API makes them through `make_delivery_codes`): the right of 0004 goes.
revoke insert on core.delivery_codes from fastgo_app;
