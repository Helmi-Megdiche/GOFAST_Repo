-- LIV-07 R401 T15: an agent validates a delivery by phone (regles.md section 4: "à défaut, un agent valide au téléphone, avec signature et
-- photo"). The driver asks (`core.request_agent_validation`), an agent calls the recipient and validates (`core.validate_delivery`), the driver
-- hands over with `signatureAndPhoto`. A request belongs to one parcel on one delivery mission: a new try needs a new one.
-- Numbered 0111: above 0108 on main and 0110 of another branch.
--
-- Replaced functions, each from its latest body, changed only for this:
-- * `parcel_proof_images` (0097): the agent level takes `signatureAndPhoto` with an unused validation; a closed R401 gate lets it through too;
--   a verified `signatureAndPhoto` always uses the unused validation of its parcel and mission, at every level, and stores the `agentPhone`
--   proof; a lone `photo` leaves it unused. The gate is now `core.proof_gate_closed` (`parcel_proof` of 0097 is untouched and keeps its own
--   copy, which also covers an expired code online).
-- * `driver_mission_items` (0097): two more columns, the request and its validation (dropped and created again: the result type changes).
-- * `parcel_tab_members` (0099): the tab `agent_validation`. `parcel_tab` (0099): that tab sorts by the time of the request.
-- * `parcel_detail` (0099): the key `agent_validation`.
-- * A request and a validation move nothing, yet the staff screens must read the parcel again: `parcel.status` with `from_status` equal to
--   `status` (`core.live_parcel_unchanged`, the audience of 0064).
-- * `staff_alerts_kind` keeps every kind of 0097 and adds `agentValidationRequested` (R401, agent). It is not in the count of R404.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer and fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the requests --------------------------------------------------------------------------------------------------------------------------
create table core.agent_validations (
  id uuid primary key default gen_random_uuid(),
  parcel_id uuid not null references core.parcels (id),
  mission_id uuid not null references core.missions (id),
  driver_id uuid not null references core.accounts (id),
  requested_at timestamptz not null,
  validated_by uuid references core.accounts (id),
  validated_at timestamptz,
  used_at timestamptz,
  constraint agent_validations_once unique (parcel_id, mission_id),
  constraint agent_validations_validated check ((validated_by is null) = (validated_at is null)),
  constraint agent_validations_used check (used_at is null or validated_at is not null),
  -- RV-23: NULL (nobody validated yet) passes; the driver never validates his own request
  constraint agent_validations_other check (validated_by is null or validated_by <> driver_id)
);
create index agent_validations_waiting on core.agent_validations (parcel_id) where validated_at is null;
-- Definers only (RV-04, RV-21): no right at all for the app, the worker or the read-only login.
alter table core.agent_validations enable row level security;
alter table core.agent_validations force row level security;
revoke all on core.agent_validations from public;

grant select, insert (parcel_id, mission_id, driver_id, requested_at), update (used_at) on core.agent_validations to fastgo_driver_writer;
create policy driver_writer_select on core.agent_validations for select to fastgo_driver_writer using (driver_id = core.app_user_id());
create policy driver_writer_insert on core.agent_validations for insert to fastgo_driver_writer with check (driver_id = core.app_user_id());
create policy driver_writer_update on core.agent_validations for update to fastgo_driver_writer
  using (driver_id = core.app_user_id()) with check (driver_id = core.app_user_id());
grant select, update (validated_by, validated_at) on core.agent_validations to fastgo_order_writer;
create policy order_writer_select on core.agent_validations for select to fastgo_order_writer using (true);
create policy order_writer_update on core.agent_validations for update to fastgo_order_writer using (true) with check (true);
grant insert (validated_by) on core.proofs to fastgo_driver_writer;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested'));

-- ---- the driver ----------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- R401: a wrong code was rejected for this parcel on this mission, or the count of wrong codes is at the limit. Internal (RV-04).
create function core.proof_gate_closed(p_parcel uuid, p_mission uuid, p_failed integer, p_limit integer) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(p_failed, 0) >= p_limit
      or exists (select 1 from core.proof_attempts a
                  where a.parcel_id = p_parcel and a.mission_id = p_mission and a.verdict = 'rejected' and a.reason = 'codeInvalid')
$$;
revoke execute on function core.proof_gate_closed(uuid, uuid, integer, integer) from public;

-- `POST /v1/parcels/{id}/validation-requests`. The mission as `parcel_proof` picks it (the live one, else the latest), the locks in the order of
-- 0033, then the request that exists (replay by state, before any state check) and the state. Every level may ask: the phone can lock a
-- parcel after wrong codes typed offline, which the server has not heard of. The alert is written here and not by `driver_proof_alert`:
-- asking is no fault of the driver (R404).
create function core.request_agent_validation(p_parcel uuid, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_ostatus text;
  v_mid uuid;
  v_mstatus text;
  v_pstatus text;
  v_av record;
begin
  if p_parcel is null or p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  select m.id into v_mid from core.missions m where m.order_id = v_order and m.driver_id = v_actor and m.kind = 'delivery'
   order by (m.status in ('accepted', 'arrived')) desc, (m.accepted_at is not null) desc, m.offered_at desc limit 1;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  select o.status into v_ostatus from core.orders o where o.id = v_order for no key update;
  select m.status into v_mstatus from core.missions m where m.id = v_mid and m.driver_id = v_actor for update;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for update;
  select p.status into v_pstatus from core.parcels p where p.id = p_parcel;

  select a.requested_at, a.validated_at into v_av from core.agent_validations a where a.parcel_id = p_parcel and a.mission_id = v_mid;
  if found then return jsonb_build_object('requested_at', v_av.requested_at, 'validated_at', v_av.validated_at); end if;

  if v_ostatus = 'canceled' or v_mstatus <> 'arrived' or v_pstatus <> 'in_transit' then
    raise exception 'no validation in this state' using errcode = '55000', hint = 'illegalMove';
  end if;
  insert into core.agent_validations (parcel_id, mission_id, driver_id, requested_at) values (p_parcel, v_mid, v_actor, p_at);
  insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
    values ('agentValidationRequested', 'R401', 'agent', v_actor, 'parcel', p_parcel::text, '{}',
            'validation:' || p_parcel::text || ':' || v_mid::text, p_at)
    on conflict do nothing;
  perform core.live_parcel_unchanged(p_parcel);
  return jsonb_build_object('requested_at', p_at, 'validated_at', null);
end $$;
revoke execute on function core.request_agent_validation(uuid, timestamptz) from public;
grant execute on function core.request_agent_validation(uuid, timestamptz) to fastgo_app;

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

  -- LIV-07: a hand-over through a validation happened after it: the history and the mission never carry the earlier time of the photo (the
  -- images keep theirs).
  if p_kind = 'signatureAndPhoto' and v_av.id is not null then v_event_time := greatest(v_event_time, v_av.validated_at); end if;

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

drop function core.driver_mission_items(uuid[], integer, integer, timestamptz);
create function core.driver_mission_items(p_ids uuid[], p_limit integer, p_validity_s integer, p_at timestamptz)
  returns table (mission_id uuid, parcel_id uuid, barcode text, offline_salt bytea, offline_iterations integer, offline_fingerprint text,
                 max_attempts integer, valid_until timestamptz,
                validation_requested_at timestamptz, validation_validated_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, p.id, coalesce(p.barcode, ''),
         case when k.ok then c.offline_salt end, case when k.ok then c.offline_iterations end, case when k.ok then c.offline_fingerprint end,
         case when k.ok then p_limit - c.failed_attempts end,
         case when k.ok then least(m.accepted_at + make_interval(secs => p_validity_s), c.expires_at) end,
         v.requested_at, v.validated_at
    from core.missions m
    join core.parcels p on p.order_id = m.order_id
         and p.status not in ('canceled') and (m.kind = 'pickup' or p.status not in ('to_collect', 'taken', 'at_depot'))
         and (m.kind <> 'delivery' or core.delivery_leg_parcel(m.order_id, p.id, m.id, m.status, m.accepted_at))
    left join core.delivery_codes c on c.parcel_id = p.id
    left join core.agent_validations v on v.parcel_id = p.id and v.mission_id = m.id
    cross join lateral (
      select (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and p.status = 'in_transit'
              and c.offline_salt is not null and c.failed_attempts < p_limit and c.expires_at > p_at
              and m.accepted_at + make_interval(secs => p_validity_s) > p_at
              and not exists (select 1 from core.proof_attempts a where a.parcel_id = p.id and a.mission_id = m.id and a.verdict = 'rejected' and a.reason = 'codeInvalid')) as ok) k
   where m.id = any (p_ids) and m.driver_id = core.app_user_id() and m.status in ('accepted', 'arrived', 'finished')
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
   order by m.id, p.position, p.id
$$;
revoke execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) from public;
grant execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- staff ---------------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- Can this delivery be validated now? The live delivery mission, arrived, and its parcel still on the road. Internal.
create function core.delivery_validatable(p_mission uuid, p_parcel uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.missions m join core.orders o on o.id = m.order_id join core.parcels p on p.order_id = o.id
                  where m.id = p_mission and p.id = p_parcel and m.kind = 'delivery' and m.status = 'arrived' and m.end_reason is null
                    and p.status = 'in_transit' and o.status <> 'canceled')
$$;
revoke execute on function core.delivery_validatable(uuid, uuid) from public;

-- `parcel.status` of /v1/live for a parcel that did not move (contract: live.yaml), to the roles of 0064. The order writer owns it: it may
-- write into the outbox, the driver writer may not. Internal: the two definers of the validation call it, no login may.
create function core.live_parcel_unchanged(p_parcel uuid) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  insert into core.outbox (topic, payload)
  select 'live', jsonb_build_object('name', 'parcel.status',
           'data', jsonb_build_object('parcel_id', p.id, 'order_id', p.order_id, 'status', p.status, 'from_status', p.status),
           'audience', jsonb_build_object('roles', jsonb_build_array('agent', 'operations', 'logistics', 'customer_service', 'admin')))
    from core.parcels p where p.id = p_parcel
$$;
revoke execute on function core.live_parcel_unchanged(uuid) from public;
grant execute on function core.live_parcel_unchanged(uuid) to fastgo_driver_writer;

-- The contract's StaffAgentValidation. Internal: the callers check the role.
create function core.agent_validation_json(p_id uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'request_id', v.id, 'requested_at', v.requested_at,
           'driver_name', (select a.full_name from core.accounts a where a.id = v.driver_id and a.status <> 'closed'),
           'validated_at', v.validated_at,
           'validated_by_name', (select a.full_name from core.accounts a where a.id = v.validated_by and a.status <> 'closed'),
           'used_at', v.used_at,
           'open', v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id))
    from core.agent_validations v where v.id = p_id
$$;
revoke execute on function core.agent_validation_json(uuid) from public;

-- `POST /v1/parcels/{id}/delivery-validation` (roles of DR05, checked on the stored account). The order, the mission, the parcels, then the
-- request: two agents, or an agent and the driver, come one after the other. It moves no parcel. The driver is told with the message of 0061.
create function core.validate_delivery(p_parcel uuid, p_request uuid, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_mid uuid;
  v_driver uuid;
  v_validated timestamptz;
  v_m record;
begin
  if p_parcel is null or p_request is null or p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.dispatch_actor(array['agent', 'operations', 'admin']);
  select p.order_id, v.mission_id, v.driver_id into v_order, v_mid, v_driver
    from core.agent_validations v join core.parcels p on p.id = v.parcel_id
   where v.id = p_request and v.parcel_id = p_parcel;
  if not found then raise exception 'request not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.id = v_mid for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  select v.validated_at into v_validated from core.agent_validations v where v.id = p_request for update;
  -- replay by state: the first person and time, also after use
  if v_validated is not null then return core.agent_validation_json(p_request); end if;
  if not core.delivery_validatable(v_mid, p_parcel) then
    raise exception 'the request is over' using errcode = '55000', hint = 'requestOver';
  end if;
  perform set_config('app.at', p_at::text, true);
  update core.agent_validations set validated_by = v_actor, validated_at = p_at where id = p_request;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'deliveryValidated', 'parcel', p_parcel::text,
            jsonb_build_object('order_id', v_order, 'parcel_id', p_parcel, 'mission_id', v_mid, 'request_id', p_request, 'driver_id', v_driver));
  select m.kind, m.status, m.expires_at into v_m from core.missions m where m.id = v_mid;
  insert into core.outbox (topic, payload) values ('live', jsonb_build_object(
    'name', 'driver.mission',
    'data', jsonb_build_object(
      'mission_id', v_mid,
      'kind', v_m.kind,
      'status', v_m.status,
      'expires_at', case when v_m.expires_at is null then null
                         else to_char(v_m.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end),
    'audience', jsonb_build_object('accounts', jsonb_build_array(v_driver))));
  perform core.live_parcel_unchanged(p_parcel);
  return core.agent_validation_json(p_request);
end $$;
revoke execute on function core.validate_delivery(uuid, uuid, timestamptz) from public;
grant execute on function core.validate_delivery(uuid, uuid, timestamptz) to fastgo_app;

-- The tabs of A08, as 0099, plus `agent_validation`.
create or replace function core.parcel_tab_members() returns table (tab text, parcel_id uuid)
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
  union all
  select 'agent_validation', v.parcel_id from core.agent_validations v
   where v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id)
$$;

create or replace function core.parcel_tab(p_tab text, p_after_deadline timestamptz, p_after_created timestamptz, p_after_id uuid, p_limit integer,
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
         coalesce(to_char(k.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'infinity'),
         to_char(f.order_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from core.parcel_facts(array(select m.parcel_id from core.parcel_tab_members() m where m.tab = p_tab), p_answer_hours, p_keep_hours) f
    -- what the tab sorts by: the time of the request for `agent_validation` (the oldest waits first), the deadline for the others
    cross join lateral (
      select coalesce(case when p_tab = 'agent_validation'
                           then (select max(v.requested_at) from core.agent_validations v
                                  where v.parcel_id = f.parcel_id and v.validated_at is null)
                           else f.deadline_at end, 'infinity') as at) k
   where p_after_id is null
      or k.at > p_after_deadline
      or (k.at = p_after_deadline
          and (f.order_created_at < p_after_created or (f.order_created_at = p_after_created and f.parcel_id > p_after_id)))
   order by k.at, f.order_created_at desc, f.parcel_id
   limit p_limit;
end $$;

create or replace function core.parcel_detail(p_parcel uuid, p_answer_hours integer, p_keep_hours integer) returns jsonb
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
           -- LIV-07: the request of the latest try. A request of a mission the parcel left again on a later one is over.
           'agent_validation', (select core.agent_validation_json(v.id) from core.agent_validations v
                                  join core.missions vm on vm.id = v.mission_id
                                 where v.parcel_id = p.id
                                   and not exists (select 1 from core.status_events e
                                                    where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id
                                                      and e.to_status = 'in_transit' and e.occurred_at > vm.accepted_at)
                                 order by v.requested_at desc, v.id desc limit 1),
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

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
