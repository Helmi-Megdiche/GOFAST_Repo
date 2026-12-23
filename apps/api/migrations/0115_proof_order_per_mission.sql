-- R402 R407 LIV-10 (issue #485): the time of a proof is compared with the driver's earlier actions on the SAME mission, not on all his missions.
--
-- Since 0047 the floor was the driver's latest event of all his orders. A photo taken without network at 10:00, sent at 10:20, was refused for
-- good (`timeOutOfWindow`) when the driver had acted on another mission in between, although nothing in it was wrong. The cahier asks for a check
-- of the time on reception (R402) and lets a proof leave the phone late (R407); it orders nothing between two missions.
--
-- What the wide floor guarded was a phone clock set back between two actions. That stays guarded by: `clockUntrusted` (the phone's clock at the
-- sending against the server's), the acceptance and the arrival of the mission, the order of the actions inside the mission, `missionEnded`,
-- and for a code the end of its validity.
--
-- Two functions replaced, each from its latest body, with only the floor changed: `parcel_proof` (0097) and `parcel_proof_images` (0111).
-- The floor no longer reads `status_events`: a proof received late is written there at the time of the last event of the order. After a staff
-- action at 10:20, the proof of 10:10 was stored at 10:20 and the next one, of 10:15, was refused.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The two indexes of the old floor (0047) serve nothing else.
drop index core.proof_attempts_driver;
drop index core.status_events_actor;
create index proof_attempts_mission on core.proof_attempts (mission_id, occurred_at);

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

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
   -- two tries by one driver: the proof belongs to a mission he had accepted when he made it (a late or repeated proof of the first try)
   order by coalesce(m.accepted_at <= p_occurred_at, false) desc, (m.status in ('accepted', 'arrived')) desc, (m.accepted_at is not null) desc,
            m.offered_at desc limit 1;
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
  -- The floor: this mission's acceptance and arrival, its proof attempts and its failed deliveries, at the times the phone gave. Not
  -- `status_events`: their time is raised to the last event of the order, a staff one included, so it is not the time of the driver's action.
  v_prev := greatest(coalesce(v_arrived, v_accepted), v_accepted,
                     coalesce((select max(a.occurred_at) from core.proof_attempts a where a.mission_id = v_mid), v_accepted),
                     coalesce((select max(f.occurred_at) from core.mission_failures f where f.mission_id = v_mid), v_accepted));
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
                'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:missionEnded', p_at);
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
              jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- The code row: every parcel of a delivery has one (the API makes it at the acceptance); a missing one cannot be proved.
  if v_dc.id is null then raise exception 'the parcel has no code' using errcode = '55000', hint = 'illegalMove'; end if;

  -- 6. the gate of R401: a proof rejected with `codeInvalid`, or the count at the limit. An ONLINE proof with a code that has expired is for an agent
  --    too; offline, the expiry is a time check of step 7 (`timeOutOfWindow` when captured after it).
  if exists (select 1 from core.proof_attempts a where a.parcel_id = p_parcel and a.mission_id = v_mid and a.verdict = 'rejected' and a.reason = 'codeInvalid')
     or v_dc.failed_attempts >= p_limit or (not p_offline and p_at > v_dc.expires_at) then
    if not p_offline and p_at > v_dc.expires_at and v_dc.failed_attempts < p_limit then
      -- the code is dead: an agent hears of the parcel (R401), once
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, jsonb_build_object('reason', 'codeExpired'),
                'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    end if;
    return jsonb_build_object('outcome', 'gate', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;

  -- 7. the count and the compare. The phone's own failures are added for every proof sent (capped at the limit: a bigger number says nothing more).
  v_left := p_limit - v_dc.failed_attempts;
  v_count := v_dc.failed_attempts + least(p_offline_failed, p_limit);

  if p_offline then
    -- The time checks come first and make no compare (the reason would be an oracle): not before the arrival or the acceptance, not before the
    -- driver's previous action of the mission, not after `valid_until` (the acceptance plus the offline validity, cut at the code's expiry: the value of `offline_check`); then the phone's clock.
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
                'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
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
                'proof:' || p_parcel::text || ':' || v_mid::text || ':tampered', p_at);
      perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
      return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
    end if;
    insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                     offline_failed_attempts, clock_untrusted, verdict, attempts_left)
      values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted, 'agentRequired', 0);
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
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
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', 'codeInvalid', 'attempts_left', null, 'mission_status', v_mstatus);
  end if;
  insert into core.proof_attempts (id, parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
                                   offline_failed_attempts, clock_untrusted, verdict, attempts_left)
    values (v_attempt, p_parcel, v_mid, v_actor, p_event, p_occurred_at, p_at, false, p_offline_failed, v_untrusted,
            case when v_count >= p_limit then 'agentRequired' else 'codeInvalid' end, greatest(p_limit - v_count, 0));
  if v_count >= p_limit then
    perform core.driver_proof_alert('proofCodeRepeated', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}', 'proof:' || p_parcel::text || ':' || v_mid::text || ':agent', p_at);
    return jsonb_build_object('outcome', 'agentRequired', 'reason', null, 'attempts_left', 0, 'mission_status', v_mstatus);
  end if;
  return jsonb_build_object('outcome', 'codeInvalid', 'reason', null, 'attempts_left', p_limit - v_count, 'mission_status', v_mstatus);
end $$;

create or replace function core.parcel_proof_images(p_parcel uuid, p_event uuid, p_occurred_at timestamptz, p_client_sent_at timestamptz,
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
  v_av record;
  v_gated boolean;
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
   -- two tries by one driver: the proof belongs to a mission he had accepted when he made it (a late or repeated proof of the first try)
   order by coalesce(m.accepted_at <= p_occurred_at, false) desc, (m.status in ('accepted', 'arrived')) desc, (m.accepted_at is not null) desc,
            m.offered_at desc limit 1;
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
  -- 5b. the kind the parcel's level takes (regles.md section 4: the strongest proof wins). Cash on delivery, without a code, takes a signature and
  -- a photo once an agent validated this parcel on this mission by phone (LIV-07), until a verified proof used the validation.
  select a.id, a.validated_by, a.validated_at into v_av from core.agent_validations a
   where a.parcel_id = p_parcel and a.mission_id = v_mid and a.validated_at is not null and a.used_at is null for update;
  -- A parcel already off the road: its used validation still counts for the kind, so the answer is the state one (step 5), as at any level. It
  -- hands nothing over: step 5 returns for every parcel that is not `in_transit`, and on an `in_transit` parcel a used validation counts for nothing.
  if not (case v_level when 'codeOrPhotoWithPosition' then true when 'codeOrSignatureAndPhoto' then p_kind = 'signatureAndPhoto'
                       else p_kind = 'signatureAndPhoto' and (v_av.id is not null or (v_pstatus <> 'in_transit' and exists (
                              select 1 from core.agent_validations a
                               where a.parcel_id = p_parcel and a.mission_id = v_mid and a.used_at is not null))) end) then
    return jsonb_build_object('outcome', 'kindNotAllowed', 'reason', null, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  v_untrusted := abs(extract(epoch from (p_client_sent_at - p_at))) > p_skew_s;
  v_time := least(p_occurred_at, p_at);
  v_event_time := greatest(v_time, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = v_order), v_time));
  -- The floor: this mission's acceptance and arrival, its proof attempts and its failed deliveries, at the times the phone gave. Not
  -- `status_events`: their time is raised to the last event of the order, a staff one included, so it is not the time of the driver's action.
  v_prev := greatest(coalesce(v_arrived, v_accepted), v_accepted,
                     coalesce((select max(a.occurred_at) from core.proof_attempts a where a.mission_id = v_mid), v_accepted),
                     coalesce((select max(f.occurred_at) from core.mission_failures f where f.mission_id = v_mid), v_accepted));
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
            jsonb_build_object('reason', v_reason), 'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
    return jsonb_build_object('outcome', 'rejected', 'reason', v_reason, 'attempts_left', null, 'mission_status', v_mstatus);
  end if;

  -- 6. the gate of R401 applies to every kind; an agent's validation lets `signatureAndPhoto` through, nothing else.
  v_gated := core.proof_gate_closed(p_parcel, v_mid, v_dc.failed_attempts, p_limit);
  if v_gated and not (p_kind = 'signatureAndPhoto' and v_av.id is not null) then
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
                                    'proof:' || p_parcel::text || ':' || v_mid::text || ':rejected:' || v_reason, p_at);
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
  -- LIV-07: a signature and photo use the validation, needed by the level or not, and the agent is on a proof of its own (no image), at the
  -- time of the validation.
  if p_kind = 'signatureAndPhoto' and v_av.id is not null then
    update core.agent_validations set used_at = p_at where id = v_av.id;
    insert into core.proofs (id, parcel_id, kind, code_verified, captured_at, validated_by)
      values (gen_random_uuid(), p_parcel, 'agentPhone', false, v_av.validated_at, v_av.validated_by);
  end if;
  perform core.proof_far_alert(p_parcel, v_actor, p_event, v_loc, p_accuracy, p_at);
  return jsonb_build_object('outcome', 'verified', 'reason', null, 'attempts_left', null, 'mission_status', v_mstatus);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
