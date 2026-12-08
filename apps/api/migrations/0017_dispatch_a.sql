-- GH-26 (26a): dispatch and incidents. Staff assign and unassign a driver, reschedule a failed pickup, retry, return or find a parcel, and
-- declare then validate a loss. Decisions: PLAN-PR-26.md (section 4, R1 to R8), supervisor review 7518706371 (Plan OK, 7 Dec 2026).
-- Where a rule has no value from the cahier or from GOFAST, the column or the setting stays NULL and says so in a comment (PROVISIONAL).
-- Numbered 0017 on top of 0016 (#23); renumbered at the merge if the order changes.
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
  add constraint status_events_reason_other check (reason_code <> 'other' or reason_note is not null),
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
revoke create on schema core from fastgo_order_writer;
