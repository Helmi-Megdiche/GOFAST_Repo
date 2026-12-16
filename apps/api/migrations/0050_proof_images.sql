-- GH-230 LIV-07 R401 R403 R404: the photo and signature proofs, the distance alert and the escalation of repeated driver alerts (P1c slice 5).
-- Numbered 0050: main has 0049_delivery_failed.sql, so this one stays above it (the unit test of the numbers checks it). The number may be
-- renamed at merge; it appears only in the file name and in this line.
--
-- * Settings (columns of `core.pricing_settings`, PROVISIONAL, admin-editable, NULL = off, like `mission_offer_seconds` of 0048):
--   `proof_distance_alert_m` 500 (R403), `driver_alerts_escalate_count` 3 and `driver_alerts_window_hours` 168 (R404). New G items for GOFAST.
-- * `staff_alerts_kind` keeps every kind of 0048 and adds `proofFar` (R403, agent) and `driverAlertsRepeated` (R404, operations).
-- * `driver_proof_alert` is the one way a delivery-proof alert is written (R401, R402, R403, R404 tampered, R407): the insert, then the count of
--   the driver's delivery-proof alerts in the window, then ONE `driverAlertsRepeated` alert per driver and Tunis day (dedupe key), all in the
--   transaction of the proof. `proof_far_alert` is R403: the distance from the recipient's address, on a proof that passes (the proof is never
--   refused for it, the answer says nothing). No address position, no position or the setting NULL: no alert. `parcel_proof` (0047) is replaced
--   only to call them (code proofs get R403 and R404 too); its answers do not change.
-- * `parcel_proof_images` is the proof without a code (`photo`, `signatureAndPhoto`), with the lock order and the answer order of
--   `parcel_proof`: 404, the time 400, replay, eventReused, THEN the 400s on the photos (unknownPhoto, photoUsed), the kind the parcel's
--   `proof_level` takes (RETURNS `kindNotAllowed`), the state (the OFFLINE rules, since the phone may queue it: `missionEnded`,
--   `stateChanged`, 409 illegalMove when it never arrived), the R401 gate, the time checks (`timeOutOfWindow`, `clockUntrusted`), then
--   verified. One `core.proofs` row per image (`photo`, `signature`), `code_verified` false, `file_id` = the photo's file. Each image is marked
--   used when a row is stored (verified or rejected), not on a refusal. No code is compared and nothing counts for R401.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- (1) the settings ---------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column proof_distance_alert_m integer default 500,
  add column driver_alerts_escalate_count integer default 3,
  add column driver_alerts_window_hours integer default 168,
  add constraint pricing_settings_proof_distance_alert_m check (proof_distance_alert_m is null or proof_distance_alert_m > 0),
  add constraint pricing_settings_driver_alerts_escalate_count check (driver_alerts_escalate_count is null or driver_alerts_escalate_count > 0),
  add constraint pricing_settings_driver_alerts_window_hours check (driver_alerts_window_hours is null or driver_alerts_window_hours > 0);

-- ---- (2) the alert kinds ------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated'));

-- ---- (3) what the writer may read and write -----------------------------------------------------------------------------------------
grant select (proof_distance_alert_m, driver_alerts_escalate_count, driver_alerts_window_hours) on core.pricing_settings to fastgo_driver_writer;
-- The count of R404 reads the driver's own alerts (kind, time), nothing else.
grant select (kind, driver_id, created_at) on gestion.staff_alerts to fastgo_driver_writer;
create policy driver_writer_select on gestion.staff_alerts for select to fastgo_driver_writer using (driver_id = core.app_user_id());
-- The image proofs keep the photo's file.
grant insert (file_id) on core.proofs to fastgo_driver_writer;

-- ---- (4) the definers, created by their owner ---------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- R404: the alert, then the escalation. Internal: no grant to the app (RV-04). Same columns as the insert of 0047.
create function core.driver_proof_alert(p_kind text, p_rule text, p_recipient text, p_driver uuid, p_entity text, p_entity_id text,
                                        p_details jsonb, p_dedupe text, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_threshold integer;
  v_hours integer;
  v_count integer;
begin
  -- One writer per driver at a time, so that the count below sees every alert committed before this one (READ COMMITTED). Taken last, once the
  -- caller holds its order, mission and parcel locks (0033/0047 order): no other path waits for a row after this lock, so it cannot close a cycle.
  perform pg_advisory_xact_lock(hashtext('r404'), hashtext(p_driver::text));
  insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
    values (p_kind, p_rule, p_recipient, p_driver, p_entity, p_entity_id, p_details, p_dedupe, p_at) on conflict do nothing;
  select s.driver_alerts_escalate_count, s.driver_alerts_window_hours into v_threshold, v_hours from core.pricing_settings s;
  if v_threshold is null or v_hours is null then return; end if;
  select count(*) into v_count from gestion.staff_alerts a
   where a.driver_id = p_driver and a.created_at >= p_at - make_interval(hours => v_hours)
     and a.kind in ('proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'proofFar');
  if v_count >= v_threshold then
    insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
      values ('driverAlertsRepeated', 'R404', 'operations', p_driver, 'driver', p_driver::text,
              jsonb_build_object('alerts', v_count, 'window_hours', v_hours),
              'r404:' || p_driver::text || ':' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
      on conflict do nothing;
  end if;
end $$;

-- R403: the distance from the recipient's address to the proof's position (geography metres; the accuracy is not subtracted, PROVISIONAL).
create function core.proof_far_alert(p_parcel uuid, p_driver uuid, p_event uuid, p_loc public.geography, p_accuracy double precision,
                                     p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_max integer;
  v_dest public.geography;
  v_d double precision;
begin
  if p_loc is null then return; end if;
  select s.proof_distance_alert_m into v_max from core.pricing_settings s;
  if v_max is null then return; end if;
  select a.location into v_dest from core.parcels p join core.orders o on o.id = p.order_id
    join core.recipients r on r.id = o.recipient_id join core.addresses a on a.id = r.address_id where p.id = p_parcel;
  if v_dest is null then return; end if;
  v_d := public.ST_Distance(p_loc, v_dest);
  if v_d > v_max then
    perform core.driver_proof_alert('proofFar', 'R403', 'agent', p_driver, 'parcel', p_parcel::text,
                                    jsonb_build_object('distance_m', round(v_d)::integer, 'accuracy_m', p_accuracy),
                                    'proof:' || p_parcel::text || ':far:' || p_event::text, p_at);
  end if;
end $$;

-- One proof row per image; returns the id of the photo's row. Internal.
create function core.store_image_proofs(p_parcel uuid, p_sig uuid, p_photo uuid, p_time timestamptz, p_loc public.geography, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid := gen_random_uuid();
begin
  if p_sig is not null then
    insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location, file_id)
      select gen_random_uuid(), p_parcel, 'signature', false, p_time, p_loc, ph.file_id::text from core.mission_photos ph where ph.id = p_sig;
  end if;
  insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, location, file_id)
    select v_id, p_parcel, 'photo', false, p_time, p_loc, ph.file_id::text from core.mission_photos ph where ph.id = p_photo;
  update core.mission_photos set used_at = p_at where id in (p_sig, p_photo);
  return v_id;
end $$;

-- parcel_proof of 0047, with R403 and R404 (see the header). Same signature, same answers.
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
      perform core.driver_proof_alert('proofRejected', 'R402', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'missionEnded'),
                'proof:' || p_parcel::text || ':rejected:missionEnded', p_at);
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
              jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at);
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
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'codeExpired'),
                'proof:' || p_parcel::text || ':agent', p_at);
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
                'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at);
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
                'proof:' || p_parcel::text || ':tampered', p_at);
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at);
      return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, attempts_left)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted, 'agentRequired', 0);
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at);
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
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
  end if;
  insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                   offline_failed_attempts, clock_untrusted, verdict, attempts_left)
    values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted,
            case when v_count >= p_limit then 'agentRequired' else 'codeInvalid' end, greatest(p_limit - v_count, 0));
  if v_count >= p_limit then
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'agentRequired', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;
  return jsonb_build_object('outcome', 'codeInvalid', 'reason', null, 'attempts_left', p_limit - v_count, 'mission_status', v_mstatus);
end $$;
-- LIV-07: one proof without a code. p_kind is `photo` (p_sig null, a position required) or `signatureAndPhoto`. Returns a JSON object: outcome
-- (verified | rejected | gate | kindNotAllowed), reason, attempts_left (null), mission_status. 400s (22023, hint): `positionRequired`,
-- `unknownPhoto:<field>`, `photoUsed:<field>` with the field `photo_id` or `signature_photo_id`.
create function core.parcel_proof_images(p_parcel uuid, p_event uuid, p_occurred_at timestamptz, p_client_sent_at timestamptz,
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
   order by (m.status in ('accepted', 'arrived')) desc, m.offered_at desc limit 1;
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
            jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- 6. the gate of R401 applies to every kind: a wrong code was rejected for this parcel, or the count is at the limit
  if exists (select 1 from core.proof_attempts a where a.parcel_id = p_parcel and a.verdict = 'rejected' and a.reason = 'codeInvalid')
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
                                    'proof:' || p_parcel::text || ':rejected:' || v_reason, p_at);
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

revoke execute on function core.parcel_proof_images(uuid, uuid, timestamptz, timestamptz, double precision, double precision, double precision,
                                                    text, uuid, uuid, integer, integer, timestamptz) from public;
grant execute on function core.parcel_proof_images(uuid, uuid, timestamptz, timestamptz, double precision, double precision, double precision,
                                                   text, uuid, uuid, integer, integer, timestamptz) to fastgo_app;
revoke execute on function core.driver_proof_alert(text, text, text, uuid, text, text, jsonb, text, timestamptz) from public;
revoke execute on function core.proof_far_alert(uuid, uuid, uuid, public.geography, double precision, timestamptz) from public;
revoke execute on function core.store_image_proofs(uuid, uuid, uuid, timestamptz, public.geography, timestamptz) from public;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
