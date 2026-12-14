-- GH-26 (26a): dispatch and incidents. Staff assign and unassign a driver, reschedule a failed pickup, retry, return or find a parcel, and
-- declare then validate a loss. Decisions: PLAN-PR-26.md (section 4, R1 to R8), supervisor review 7518706371 (Plan OK, 7 Dec 2026).
-- Where a rule has no value from the cahier or from GOFAST, the column or the setting stays NULL and says so in a comment (PROVISIONAL).
-- Numbered 0017 at first, renumbered 0028 when the PR opened (rule of 14 Dec: above the highest on main, 0023; 0024 to 0027 are
-- taken by open branches).
--
-- Parts, in order: rights (R8, S2), events (R3), parcels (R2, R5), missions (B1, R4), loss (R1), orders (reschedule), revokes (S4),
-- ownership of the definers.

-- ---- rights: R8 and S2 --------------------------------------------------------------------------------------------------------
-- One list of staff roles per mode, read from the STORED role (RV-19). A test compares it cell by cell with RIGHTS of packages/domain
-- (cahier p.51-52): confirm = DR05, cancel = DR06, queue = DR07 (a read: used by 26b), assign = DR08, incident = DR10,
-- lost = DR11 (declare: "D" or "A"), lostValidate = DR11 "D" only (Ops).
create function core.order_mode_allows(p_mode text, p_role text) returns boolean
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(case p_mode
    when 'confirm'      then p_role in ('agent', 'operations', 'admin')
    when 'cancel'       then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'queue'        then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'assign'       then p_role in ('operations', 'logistics', 'admin')
    when 'incident'     then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'lost'         then p_role in ('agent', 'operations', 'logistics')
    when 'lostValidate' then p_role = 'operations'
    else false end, false)
$$;

-- R8: assert_order_actor of 0016, kept line for line (the account row FOR SHARE is the first read, B1 of #23), with the staff modes now read
-- from order_mode_allows. The owner modes (cancel, creator) are unchanged. The staff-only modes never look at the owner.
-- The function is owned by fastgo_order_writer (CREATE OR REPLACE is refused to the migrator): drop and create, rights given back below.
drop function core.assert_order_actor(uuid, text);
create function core.assert_order_actor(p_order uuid, p_mode text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- FOR SHARE (B1 of #23): a close that commits first is seen as closed; a close that comes later waits for this transaction.
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  perform 1 from core.orders o
   where o.id = p_order
     and case p_mode
           when 'cancel' then o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
                              or core.order_mode_allows('cancel', v_role)
           when 'creator' then o.created_by = v_actor and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id())
           when 'confirm' then core.order_mode_allows('confirm', v_role)
           when 'assign' then core.order_mode_allows('assign', v_role)
           when 'incident' then core.order_mode_allows('incident', v_role)
           when 'lost' then core.order_mode_allows('lost', v_role)
           when 'lostValidate' then core.order_mode_allows('lostValidate', v_role)
           else false end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;

-- ---- events: R3 (R502), B5 -------------------------------------------------------------------------------------------------------
-- The reason of an event. `reason_code` is one of GOFAST's five reasons for a failed delivery (reponses-gofast.md:50; the list of the domain,
-- FAILURE_REASONS, compared with this CHECK by a test). NULL means: the reason is free text, no list (a staff move: return, loss, unassign).
-- `reason_note` NULL means: no note. `other` ("autre") needs a note (commentaire obligatoire). A move to `returning` or `lost` carries a code
-- or a note, whoever writes it. The app login has no right on these two columns: the note never reaches tracking or the recipient link (R405).
alter table core.status_events
  add column reason_code text,
  add column reason_note text,
  add constraint status_events_reason_code check (reason_code is null or reason_code in
    ('recipientAbsent', 'phoneUnreachable', 'recipientRefused', 'addressIncorrect', 'other')),
  add constraint status_events_reason_note check (reason_note is null or reason_note <> ''),
  -- RV-23: written for NULL on purpose (no code is not `other`).
  add constraint status_events_reason_other check (reason_code is distinct from 'other' or reason_note is not null),
  add constraint status_events_reason_required check (to_status not in ('returning', 'lost') or reason_code is not null or reason_note is not null);
grant insert (reason_code, reason_note) on core.status_events to fastgo_order_writer;
-- S4 / RV-21: every event is written by a definer (cancel_order, confirm_order, record_order_created, and those of 26a); no code of the API
-- inserts one. The app login loses INSERT with its policy (0004:236), so it cannot write a reason either.
revoke insert on core.status_events from fastgo_app;
drop policy status_events_insert on core.status_events;

-- ---- loss: R1, DR11, technique-api.md:65 ------------------------------------------------------------------------------------
-- A loss is declared (Ops, Agt, Log), then validated by Ops: never by the person who declared it (403 SAME_ACTOR). The declaration is a row of its
-- own; the parcel moves to `lost` only at the validation. Only the definers below write it: the app login has no right on the table.
create table core.loss_declarations (
  id uuid primary key default gen_random_uuid(),
  parcel_id uuid not null references core.parcels (id),
  order_id uuid not null references core.orders (id),
  declared_by uuid not null references core.accounts (id),
  declared_at timestamptz not null,
  reason_note text not null check (reason_note <> ''),
  -- RV-23: validated_by and validated_at are NULL while the declaration is open, and set together by validate_loss.
  validated_by uuid references core.accounts (id),
  validated_at timestamptz,
  constraint loss_declarations_validation check ((validated_by is null) = (validated_at is null)),
  -- R1: the table refuses a self-validation for any writer; the API answers SAME_ACTOR before it gets here.
  constraint loss_declarations_other_validator check (validated_by is null or validated_by <> declared_by)
);
-- One open declaration per parcel.
create unique index loss_declarations_one_open on core.loss_declarations (parcel_id) where validated_by is null;
create index loss_declarations_order on core.loss_declarations (order_id);
alter table core.loss_declarations enable row level security;
alter table core.loss_declarations force row level security;
revoke all on core.loss_declarations from public;
-- Reads for the back-office screens come with 26b, through a definer: no policy and no grant for the app login here.

grant select, insert on core.loss_declarations to fastgo_order_writer;
grant update (validated_by, validated_at) on core.loss_declarations to fastgo_order_writer;
create policy order_writer_select on core.loss_declarations for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.loss_declarations for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.loss_declarations for update to fastgo_order_writer using (true) with check (true);
grant select (attempts) on core.parcels to fastgo_order_writer;
-- Q7: the declaration and the validation are written to gestion.audit_events, and nothing else of 26a.
grant usage on schema gestion to fastgo_order_writer;
grant insert (actor_id, actor_role, action, entity, entity_id, details) on gestion.audit_events to fastgo_order_writer;
create policy audit_insert_order_writer on gestion.audit_events for insert to fastgo_order_writer with check (true);

-- A declaration as the API reads it (the app login has no right on the table). Internal: not granted to the app.
create function core.loss_json(p_id uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('id', d.id, 'parcel_id', d.parcel_id, 'order_id', d.order_id, 'declared_by', d.declared_by,
                            'declared_at', d.declared_at, 'reason', d.reason_note, 'validated_by', d.validated_by, 'validated_at', d.validated_at)
    from core.loss_declarations d where d.id = p_id
$$;

-- Locks what a move on one parcel touches, in the order of #23 and lock_order: the account row FOR SHARE (in assert_order_actor), the order,
-- its pickup missions, then every parcel of the order by id. It decides nothing; it says what the API needs to decide (RV-22).
create function core.lock_parcel(p_parcel uuid, p_mode text) returns jsonb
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
  select p.status, p.attempts into v_parcel from core.parcels p where p.id = p_parcel;
  return jsonb_build_object(
    'order_id', v_order, 'order_status', v_status, 'parcel_status', v_parcel.status, 'attempts', v_parcel.attempts,
    'parcels', (select jsonb_agg(jsonb_build_object('id', p.id, 'status', p.status) order by p.id) from core.parcels p where p.order_id = v_order),
    'open_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p_parcel and d.validated_by is null));
end $$;

-- The same for a declaration: the rights are those of the validation (Ops only), and the answer adds the declaration.
create function core.lock_loss(p_declaration uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_parcel uuid;
  v_locked jsonb;
  v_d record;
begin
  select d.parcel_id into v_parcel from core.loss_declarations d where d.id = p_declaration;
  if not found then raise exception 'declaration not found' using errcode = 'no_data_found'; end if;
  v_locked := core.lock_parcel(v_parcel, 'lostValidate');
  select d.id into v_d from core.loss_declarations d where d.id = p_declaration for no key update;
  return v_locked || jsonb_build_object('declaration', core.loss_json(p_declaration));
end $$;

-- Declares a loss: compare-and-set on the parcel state the API saw under the lock, and a state from which the domain allows `lost`
-- (PARCEL_NEXT: the net, the rule is the domain's). The parcel does not move.
create function core.declare_loss(p_parcel uuid, p_expected_status text, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_id uuid;
  v_at timestamptz;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'lost');
  perform core.lock_parcel(p_parcel, 'lost');
  select p.status into v_status from core.parcels p where p.id = p_parcel;
  if v_status is distinct from p_expected_status or v_status not in ('taken', 'at_depot', 'in_transit', 'delivery_failed', 'returning') then
    raise exception 'parcel state conflict: expected %, found %', p_expected_status, v_status using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  insert into core.loss_declarations (parcel_id, order_id, declared_by, declared_at, reason_note)
    values (p_parcel, v_order, v_actor, v_at, p_reason) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'lossDeclared', 'loss_declaration', v_id::text,
            jsonb_build_object('order_id', v_order, 'parcel_id', p_parcel));
  return core.loss_json(v_id);
end $$;

-- Validates it. The declarer cannot (loss_declarations_other_validator, raised by the first UPDATE, before anything else is written). Compare-and-set
-- on the parcel and on the order as the API read them; the order outcome is the one the domain derived (nextOrderOutcome), only checked here to be
-- a state of the table.
create function core.validate_loss(p_declaration uuid, p_expected_parcel_status text, p_order_from text, p_order_to text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_d record;
  v_parcel_status text;
  v_order_status text;
  v_at timestamptz;
begin
  select d.parcel_id, d.order_id, d.reason_note into v_d from core.loss_declarations d where d.id = p_declaration;
  if not found then raise exception 'declaration not found' using errcode = 'no_data_found'; end if;
  perform core.lock_parcel(v_d.parcel_id, 'lostValidate');
  perform 1 from core.loss_declarations d where d.id = p_declaration for no key update;
  -- The order outcome is the domain's (nextOrderOutcome), but the app login chooses what it sends: only what a loss can produce passes. The order's own
  -- state (no change), or an outcome that a parcel turning `lost` can give; never `delivered` (a lost parcel is not handed over) or a state of the front of the line.
  if p_order_to is distinct from p_order_from and p_order_to not in ('picked_up', 'in_transit', 'partially_delivered', 'returned', 'lost') then
    raise exception 'order outcome not producible by a loss: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  v_at := core.history_time(v_d.order_id, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.loss_declarations set validated_by = v_actor, validated_at = v_at where id = p_declaration and validated_by is null;
  if not found then raise exception 'state conflict: declaration already validated' using errcode = 'serialization_failure'; end if;
  select p.status into v_parcel_status from core.parcels p where p.id = v_d.parcel_id;
  select o.status into v_order_status from core.orders o where o.id = v_d.order_id;
  if v_parcel_status is distinct from p_expected_parcel_status or v_parcel_status not in ('taken', 'at_depot', 'in_transit', 'delivery_failed', 'returning')
     or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_parcel_status, v_order_status using errcode = 'serialization_failure';
  end if;
  update core.parcels set status = 'lost' where id = v_d.parcel_id;
  -- B5: a move to `lost` carries a note: the reason of the declaration.
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_d.order_id, 'parcel', v_d.parcel_id, v_parcel_status, 'lost', v_actor, v_at, v_d.reason_note);
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_d.order_id;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_d.order_id, 'order', v_d.order_id, p_order_from, p_order_to, v_actor, v_at, case when p_order_to = 'lost' then v_d.reason_note end);
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'lossValidated', 'loss_declaration', p_declaration::text,
            jsonb_build_object('order_id', v_d.order_id, 'parcel_id', v_d.parcel_id));
  return core.loss_json(p_declaration);
end $$;

revoke execute on function core.loss_json(uuid) from public;
revoke execute on function core.lock_parcel(uuid, text) from public;
revoke execute on function core.lock_loss(uuid) from public;
revoke execute on function core.declare_loss(uuid, text, text, timestamptz) from public;
revoke execute on function core.validate_loss(uuid, text, text, text, timestamptz) from public;
grant execute on function core.lock_parcel(uuid, text) to fastgo_app;
grant execute on function core.lock_loss(uuid) to fastgo_app;
grant execute on function core.declare_loss(uuid, text, text, timestamptz) to fastgo_app;
grant execute on function core.validate_loss(uuid, text, text, text, timestamptz) to fastgo_app;

-- ---- parcels: R2, R501, DR10 --------------------------------------------------------------------------------------------------
-- The staff moves on one parcel (packages/domain STAFF_PARCEL_MOVES): retry = delivery_failed -> at_depot, found = lost -> at_depot,
-- return = at_depot or delivery_failed -> returning. R2: never `in_transit`: in 26 a parcel on the road has no delivery mission, so nobody
-- carries it; the next delivery leaves with a driver (#49, #50). The rules (which move, how many attempts) are the domain's, decided by the
-- API under lock_parcel; here only the net: the pair of states must be one of the three, then compare-and-set on the parcel and on the order as
-- the API read them. The order outcome is the one the domain derived (nextOrderOutcome). One event for the parcel, one for the order if it moved.
create function core.move_parcel(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_order_status text;
  v_attempts integer;
  v_at timestamptz;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.lock_parcel(p_parcel, 'incident');
  if not ((p_to = 'at_depot' and p_from in ('delivery_failed', 'lost')) or (p_to = 'returning' and p_from in ('at_depot', 'delivery_failed'))) then
    raise exception 'move refused: % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  -- R3, B5: a return carries a reason (free text, code NULL); retry and found need none.
  if p_to = 'returning' and coalesce(p_reason_note, '') = '' then
    raise exception 'reason required for a return' using errcode = 'invalid_parameter_value';
  end if;
  -- A retry, a found and a return leave the parcel on the way (`at_depot`, `returning`), so the order never finishes by them: its own state, or `in_transit`.
  if p_order_to is distinct from p_order_from and p_order_to is distinct from 'in_transit' then
    raise exception 'order outcome not producible by this move: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  select p.status, p.attempts into v_status, v_attempts from core.parcels p where p.id = p_parcel;
  select o.status into v_order_status from core.orders o where o.id = v_order;
  if v_status is distinct from p_from or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_status, v_order_status using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.parcels set status = p_to where id = p_parcel;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'parcel', p_parcel, p_from, p_to, v_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, v_actor, v_at, case when p_order_to in ('returning', 'lost') then nullif(p_reason_note, '') end);
  end if;
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;

revoke execute on function core.move_parcel(uuid, text, text, text, text, text, timestamptz) from public;
grant execute on function core.move_parcel(uuid, text, text, text, text, text, timestamptz) to fastgo_app;

-- ---- parcels: R5, R501 ---------------------------------------------------------------------------------------------------------
-- `attempts` counts the moves TO delivery_failed (R501: two failed attempts, then no retry), nothing else: a second write that leaves the
-- parcel there, a write to another column, and a move away do not change it. Only the trigger counts: the app login has no right on the
-- column (the driver's failure of #49 and #50 goes through a definer, and through this trigger). A write that sets `attempts` itself together
-- with the move is kept as written (a fixture, an admin correction by a login that has the right); nobody else can. The trigger runs as the caller.
revoke update (attempts) on core.parcels from fastgo_app;
create function core.parcels_count_attempts() returns trigger
  language plpgsql set search_path = pg_catalog, core as $$
begin
  if old.status is distinct from 'delivery_failed' and new.status = 'delivery_failed' and new.attempts = old.attempts then
    new.attempts := old.attempts + 1;
  end if;
  return new;
end $$;
create trigger parcels_count_attempts before update of status on core.parcels
  for each row execute function core.parcels_count_attempts();

-- ---- missions: R4, B1, DR08 --------------------------------------------------------------------------------------------------
-- Assign and unassign a pickup mission (staff: Ops, Log, Adm). A mission is `proposed` to a driver; the driver's accept is the driver app's
-- (#49, #50), not here. expires_at stays NULL: GOFAST gave no delay ("à mesurer au pilote", reponses-gofast.md), see RV-07.
-- `withdrawn`: a proposal taken back by staff before the driver answered (the order did not move, so it is not `driverRemoved`).
alter table core.missions drop constraint missions_end_reason_check;
alter table core.missions add constraint missions_end_reason_check
  check (end_reason in ('driverRemoved', 'pickupFailed', 'orderCanceled', 'withdrawn'));
-- B1: one active pickup mission per order, whoever writes (the API checks under lock_order first; this is the net, mapped to 409).
create unique index missions_one_active_pickup on core.missions (order_id)
  where kind = 'pickup' and status in ('proposed', 'accepted', 'arrived') and end_reason is null;
-- S4: the app login no longer writes a mission by itself; only the definers do, after lock_order.
revoke insert on core.missions from fastgo_app;
drop policy missions_insert on core.missions;
grant select (driver_id) on core.missions to fastgo_order_writer;
grant insert (order_id, driver_id, kind, status, offered_at) on core.missions to fastgo_order_writer;
create policy order_writer_insert on core.missions for insert to fastgo_order_writer with check (true);

-- What assigning needs the API to decide on: lock_order (DR08) and whether the person is an active driver account and whether an
-- active pickup mission exists. It decides nothing.
-- S4 (RV-22): the driver's account row is held FOR SHARE here, so it cannot be deactivated between this read and assign_mission's check
-- (that gave 22023, a 500).
-- LOCK ORDER RULE (refines 0016's "the account row first"): the ACTOR's own account row first (assert_order_actor), then the order,
-- its missions and parcels, and ANY OTHER account row (here the driver's) last. A writer that deactivates a driver (#49/#50) must
-- follow it too: lock the order rows it touches before the driver's account row, or it can deadlock with assign (40P01, a 409).
create function core.lock_assign(p_order uuid, p_driver uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
  v_eligible boolean;
begin
  v := core.lock_order(p_order, 'assign');
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  v_eligible := found;
  return v || jsonb_build_object(
    'driver_eligible', v_eligible,
    'active_mission', (select jsonb_build_object('id', m.id, 'status', m.status) from core.missions m
                        where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null));
end $$;

-- The same from a mission id: the order is found without a lock (its id never changes), locked as lock_order does, then the mission is
-- read again under the lock.
create function core.lock_mission(p_mission uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v jsonb;
begin
  select m.order_id into v_order from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  v := core.lock_order(v_order, 'assign');
  return v || jsonb_build_object('order_id', v_order,
    'mission', (select jsonb_build_object('id', m.id, 'kind', m.kind, 'status', m.status, 'end_reason', m.end_reason, 'driver_id', m.driver_id)
                  from core.missions m where m.id = p_mission));
end $$;

-- Assign: compare-and-set on the order status the API saw; the driver is checked again (and the account row held FOR SHARE, as
-- assert_order_actor holds the actor's); an active pickup mission is a state conflict (40001), as the unique index is (23505).
create function core.assign_mission(p_order uuid, p_driver uuid, p_order_status text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_at timestamptz;
  v_mission uuid;
begin
  perform core.assert_order_actor(p_order, 'assign');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_order_status or v_status <> 'confirmed' then
    raise exception 'state conflict: order %', v_status using errcode = 'serialization_failure';
  end if;
  -- The driver row is locked after the order and mission rows (lock order for the driver routes, #49/#50); lock_assign already holds it.
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  if not found then raise exception 'driver not eligible' using errcode = 'invalid_parameter_value'; end if;
  perform 1 from core.missions m
   where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'state conflict: order already has an active pickup mission' using errcode = 'serialization_failure'; end if;
  v_at := core.history_time(p_order, p_at);
  perform set_config('app.at', v_at::text, true);
  insert into core.missions (order_id, driver_id, kind, status, offered_at) values (p_order, p_driver, 'pickup', 'proposed', v_at)
    returning id into v_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    values (p_order, 'mission', v_mission, null, 'proposed', v_actor, v_at);
  return jsonb_build_object('mission_id', v_mission, 'order_id', p_order, 'driver_id', p_driver, 'kind', 'pickup', 'status', 'proposed');
end $$;

-- Unassign: a `proposed` mission finishes `withdrawn` and the order stays `confirmed`; an `accepted` or `arrived` one finishes `driverRemoved`
-- and the order goes `assigned` to `confirmed` (packages/domain cascadesOf). The pair is the domain's, decided by the API; here the net:
-- compare-and-set on the mission and the order as the API saw them, then the pair must be one of the two.
-- B2 (R3): `p_reason_note` is the staff member's optional reason, stored as the note of the events (NULL: none).
create function core.unassign_mission(p_mission uuid, p_from text, p_order_from text, p_order_to text, p_reason text, p_reason_note text, p_at timestamptz) returns jsonb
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
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  select m.kind, m.status, m.end_reason into v_kind, v_mission_status, v_end from core.missions m where m.id = p_mission;
  if v_mission_status is distinct from p_from or v_status is distinct from p_order_from or v_end is not null then
    raise exception 'state conflict: mission %, order %', v_mission_status, v_status using errcode = 'serialization_failure';
  end if;
  if v_kind <> 'pickup' then raise exception 'move refused: not a pickup mission' using errcode = 'invalid_parameter_value'; end if;
  if p_reason is null or p_reason not in ('withdrawn', 'driverRemoved') then
    raise exception 'reason refused: %', p_reason using errcode = 'invalid_parameter_value';
  end if;
  if (p_reason = 'withdrawn') is distinct from (p_from = 'proposed') then
    raise exception 'reason does not fit the state: % from %', p_reason, p_from using errcode = 'invalid_parameter_value';
  end if;
  if not ((p_reason = 'withdrawn' and p_order_from = 'confirmed' and p_order_to = 'confirmed')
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

revoke execute on function core.lock_assign(uuid, uuid) from public;
revoke execute on function core.lock_mission(uuid) from public;
revoke execute on function core.assign_mission(uuid, uuid, text, timestamptz) from public;
revoke execute on function core.unassign_mission(uuid, text, text, text, text, text, timestamptz) from public;
grant execute on function core.lock_assign(uuid, uuid) to fastgo_app;
grant execute on function core.lock_mission(uuid) to fastgo_app;
grant execute on function core.assign_mission(uuid, uuid, text, timestamptz) to fastgo_app;
grant execute on function core.unassign_mission(uuid, text, text, text, text, text, timestamptz) to fastgo_app;

-- ---- orders: B2 reschedule, R7 ----------------------------------------------------------------------------------------------------
-- `pickup_failed` -> `confirmed` with a new pickup window (DR10: Ops, Agt, Log, Adm). The pickup mission of the failed pickup already ended
-- (pickupFailed), so the order simply waits for a new assignment. R7 (answer A of the supervisor, comment on #26, 8 Dec 19:43Z): a scheduled
-- order's pickup starts before its delivery slot ends. The rule is packages/domain checkOrderSlots, decided by the API; here the net.
grant select (service, pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end) on core.orders to fastgo_order_writer;
grant update (pickup_slot_start, pickup_slot_end) on core.orders to fastgo_order_writer;

create function core.lock_reschedule(p_order uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
begin
  v := core.lock_order(p_order, 'incident');
  return v || (select jsonb_build_object('service', o.service, 'pickup_slot_start', o.pickup_slot_start, 'pickup_slot_end', o.pickup_slot_end,
                                         'delivery_slot_start', o.delivery_slot_start, 'delivery_slot_end', o.delivery_slot_end)
                 from core.orders o where o.id = p_order);
end $$;

-- B2 (R3): `p_reason_note` is the staff member's optional reason, stored as the note of the event (NULL: none).
create function core.reschedule_order(p_order uuid, p_from text, p_start timestamptz, p_end timestamptz, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_delivery_end timestamptz;
  v_at timestamptz;
begin
  perform core.assert_order_actor(p_order, 'incident');
  select o.status, o.delivery_slot_end into v_status, v_delivery_end from core.orders o where o.id = p_order for no key update;
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_from or v_status <> 'pickup_failed' then
    raise exception 'state conflict: order %', v_status using errcode = 'serialization_failure';
  end if;
  if p_start is null or p_end is null or p_end <= p_start or p_end <= p_at then
    raise exception 'pickup window invalid or already over' using errcode = 'invalid_parameter_value';
  end if;
  if v_delivery_end is not null and p_start >= v_delivery_end then
    raise exception 'pickup starts at or after the end of the delivery slot' using errcode = 'invalid_parameter_value';
  end if;
  -- The net of the domain rule (checkOrderSlots): a delivery slot already over is never kept by a reschedule.
  if v_delivery_end is not null and v_delivery_end <= p_at then
    raise exception 'delivery slot already over' using errcode = 'invalid_parameter_value';
  end if;
  v_at := core.history_time(p_order, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.orders set status = 'confirmed', pickup_slot_start = p_start, pickup_slot_end = p_end where id = p_order;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (p_order, 'order', p_order, 'pickup_failed', 'confirmed', v_actor, v_at, nullif(p_reason_note, ''));
  return jsonb_build_object('id', p_order, 'status', 'confirmed', 'pickup_slot_start', p_start, 'pickup_slot_end', p_end);
end $$;

revoke execute on function core.lock_reschedule(uuid) from public;
revoke execute on function core.reschedule_order(uuid, text, timestamptz, timestamptz, text, timestamptz) from public;
grant execute on function core.lock_reschedule(uuid) to fastgo_app;
grant execute on function core.reschedule_order(uuid, text, timestamptz, timestamptz, text, timestamptz) to fastgo_app;

-- ---- RV-21: COD amount ----------------------------------------------------------------------------------------------------------------
-- No app code writes `cod_millimes` (0004 granted it); COD gets its own route (#187), through a definer.
revoke update (cod_millimes) on core.parcels from fastgo_app;

-- ---- ownership of the definers (kept at the end of the file; each ruling adds its functions here) ----------------------------------
revoke execute on function core.order_mode_allows(text, text) from public;
revoke execute on function core.assert_order_actor(uuid, text) from public;
grant create on schema core to fastgo_order_writer;
alter function core.order_mode_allows(text, text) owner to fastgo_order_writer;
alter function core.assert_order_actor(uuid, text) owner to fastgo_order_writer;
alter function core.loss_json(uuid) owner to fastgo_order_writer;
alter function core.lock_parcel(uuid, text) owner to fastgo_order_writer;
alter function core.lock_loss(uuid) owner to fastgo_order_writer;
alter function core.declare_loss(uuid, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.validate_loss(uuid, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.move_parcel(uuid, text, text, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.lock_assign(uuid, uuid) owner to fastgo_order_writer;
alter function core.lock_mission(uuid) owner to fastgo_order_writer;
alter function core.assign_mission(uuid, uuid, text, timestamptz) owner to fastgo_order_writer;
alter function core.unassign_mission(uuid, text, text, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.lock_reschedule(uuid) owner to fastgo_order_writer;
alter function core.reschedule_order(uuid, text, timestamptz, timestamptz, text, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
