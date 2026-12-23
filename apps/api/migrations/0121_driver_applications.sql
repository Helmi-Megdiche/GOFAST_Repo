-- GH-62 (BO-11, FE-05, DR19): the applications of people who want to drive. 0119 and 0120 belong to other open lanes.
--
-- * The public can only create: a captcha gives an upload token (only its sha256 is stored), documents are added one by one, then the
--   application is sent. Until then it is a `draft` with no personal column; staff never see a draft.
-- * No right at all for the app, the worker, the read-only login or PUBLIC on the two tables: only definers (RV-21). The staff ones check
--   the STORED role (RV-19, core.driver_staff_actor) and belong to fastgo_driver_writer, as the public ones.
-- * Every write of one application locks its row first: no document is added to a sent application, two decisions cannot both win, a
--   replaced file's object is always queued for erasure.
-- * PROVISIONAL (no figure in the cahier or GOFAST's answers): a draft is erased 24 hours after its start, a refused application 30 days
--   after the decision, one never decided 90 days after it was sent. An accepted one is kept with the driver's file.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_driver_writer', 'fastgo_account_eraser'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the schema ----------------------------------------------------------------------------------------------------------------------
create sequence core.driver_application_ref_seq;
create function core.driver_application_ref(n bigint) returns text
  language sql immutable set search_path = pg_catalog as $$
  select 'CL-' || case when n < 1000 then lpad(n::text, 4, '0') else n::text end
$$;
revoke execute on function core.driver_application_ref(bigint) from public;

create table core.driver_applications (
  id uuid primary key default gen_random_uuid(),
  reference text unique,
  status text not null default 'draft'
    constraint driver_applications_status check (status in ('draft', 'received', 'accepted', 'refused')),
  token_hash text not null unique constraint driver_applications_token_hash check (token_hash ~ '^[0-9a-f]{64}$'),
  started_at timestamptz not null,
  stored_uploads integer not null default 0 constraint driver_applications_stored check (stored_uploads >= 0),
  full_name text,
  phone_e164 text,
  vehicle_kind text,
  submitted_at timestamptz,
  decided_at timestamptz,
  decided_by uuid references core.accounts (id),
  refusal_reason text,
  driver_id uuid references core.accounts (id),
  -- RV-23: every test is IS NULL / IS NOT NULL (or coalesced), so no branch can answer NULL and pass.
  constraint driver_applications_sent check (case when status = 'draft'
    then num_nonnulls(reference, full_name, phone_e164, vehicle_kind, submitted_at) = 0
    else num_nulls(reference, full_name, phone_e164, vehicle_kind, submitted_at) = 0 end),
  constraint driver_applications_decision check (case when status in ('draft', 'received')
    then num_nonnulls(decided_at, decided_by, refusal_reason, driver_id) = 0
    when status = 'accepted' then num_nulls(decided_at, decided_by, driver_id) = 0 and refusal_reason is null
    else num_nulls(decided_at, decided_by, refusal_reason) = 0 and driver_id is null end),
  constraint driver_applications_name check (full_name is null or (btrim(full_name) <> '' and char_length(full_name) <= 120)),
  constraint driver_applications_phone check (phone_e164 is null or phone_e164 ~ '^\+216[0-9]{8}$'),
  constraint driver_applications_vehicle
    check (vehicle_kind is null or vehicle_kind in ('scooter', 'moto', 'voiture', 'utilitaire_leger')),
  constraint driver_applications_reason
    check (refusal_reason is null or (btrim(refusal_reason) <> '' and char_length(refusal_reason) <= 500))
);
create index driver_applications_submitted on core.driver_applications (submitted_at desc, id desc) where submitted_at is not null;
create index driver_applications_phone on core.driver_applications (phone_e164) where phone_e164 is not null;
create index driver_applications_started on core.driver_applications (started_at) where status = 'draft';

-- The kinds are DRIVER_APPLICATION_KINDS of packages/domain (a test compares).
create table core.driver_application_files (
  application_id uuid not null references core.driver_applications (id),
  kind text not null constraint driver_application_files_kind
    check (kind in ('cin', 'licence', 'registration', 'insurance', 'vehicle_photo', 'bank_details')),
  file_id uuid not null unique references core.files (id),
  created_at timestamptz not null,
  primary key (application_id, kind)
);

alter table core.driver_applications enable row level security;
alter table core.driver_applications force row level security;
alter table core.driver_application_files enable row level security;
alter table core.driver_application_files force row level security;
revoke all on core.driver_applications, core.driver_application_files from public;

-- ---- the retention, one place ----------------------------------------------------------------------------------------------------------
create function core.driver_application_draft_keep() returns interval
  language sql immutable set search_path = pg_catalog as $$ select interval '24 hours' $$;
create function core.driver_application_refused_keep() returns interval
  language sql immutable set search_path = pg_catalog as $$ select interval '30 days' $$;
create function core.driver_application_received_keep() returns interval
  language sql immutable set search_path = pg_catalog as $$ select interval '90 days' $$;
revoke execute on function core.driver_application_draft_keep(), core.driver_application_refused_keep(),
  core.driver_application_received_keep() from public;
grant execute on function core.driver_application_draft_keep(), core.driver_application_refused_keep(),
  core.driver_application_received_keep() to fastgo_driver_writer, fastgo_account_eraser;

-- ---- what the writer may read and write ------------------------------------------------------------------------------------------------
grant select on core.driver_applications to fastgo_driver_writer;
grant insert (token_hash, started_at) on core.driver_applications to fastgo_driver_writer;
grant update (status, stored_uploads, reference, full_name, phone_e164, vehicle_kind, submitted_at, decided_at, decided_by,
  refusal_reason, driver_id) on core.driver_applications to fastgo_driver_writer;
create policy driver_writer_all on core.driver_applications for all to fastgo_driver_writer using (true) with check (true);
grant select, delete on core.driver_application_files to fastgo_driver_writer;
grant insert (application_id, kind, file_id, created_at) on core.driver_application_files to fastgo_driver_writer;
create policy driver_writer_all on core.driver_application_files for all to fastgo_driver_writer using (true) with check (true);
grant usage on sequence core.driver_application_ref_seq to fastgo_driver_writer;
grant execute on function core.driver_application_ref(bigint) to fastgo_driver_writer;

-- core.files: the writer already inserts scanned files (0036); here it also reads the size and removes a replaced file, its own prefix only.
grant select (size_bytes), delete on core.files to fastgo_driver_writer;
create policy driver_writer_application_select on core.files for select to fastgo_driver_writer
  using (storage_key like 'driverapp/%');
create policy driver_writer_application_delete on core.files for delete to fastgo_driver_writer
  using (storage_key like 'driverapp/%'
    and not exists (select 1 from core.driver_application_files f where f.file_id = files.id));
grant insert (topic, payload) on core.outbox to fastgo_driver_writer;
create policy driver_writer_file_erase on core.outbox for insert to fastgo_driver_writer with check (topic = 'file.erase');

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- ---- the public definers (the token is the proof) --------------------------------------------------------------------------------------
create function core.start_driver_application(p_hash text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_hash is null or p_at is null then
    raise exception 'token and time are required' using errcode = 'null_value_not_allowed';
  end if;
  insert into core.driver_applications (token_hash, started_at) values (p_hash, p_at);
end $$;

-- One document. A dry run (every file value NULL) lets the API answer before it scans or stores anything; the write checks again under
-- the lock on the application. `expired` is the one answer for an unknown, expired or already sent token.
create function core.add_driver_application_file(p_hash text, p_kind text, p_key text, p_mime text, p_size integer, p_sha text,
                                                 p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_app core.driver_applications;
  v_file uuid := gen_random_uuid();
  v_old uuid;
  v_key text;
begin
  if p_hash is null or p_kind is null or p_at is null then
    raise exception 'token, kind and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  select * into v_app from core.driver_applications a where a.token_hash = p_hash for update;
  if not found or v_app.status <> 'draft' or v_app.started_at + core.driver_application_draft_keep() <= p_at then
    return 'expired';
  end if;
  -- PROVISIONAL (PROVISIONAL.driverApplicationMaxStoredUploads).
  if v_app.stored_uploads >= 30 then return 'tooManyUploads'; end if;
  if p_key is null then return 'open'; end if;
  if p_key not like 'driverapp/%' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  delete from core.driver_application_files f where f.application_id = v_app.id and f.kind = p_kind returning f.file_id into v_old;
  if v_old is not null then
    delete from core.files x where x.id = v_old returning x.storage_key into v_key;
    insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key));
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at);
  insert into core.driver_application_files (application_id, kind, file_id, created_at) values (v_app.id, p_kind, v_file, p_at);
  update core.driver_applications set stored_uploads = stored_uploads + 1 where id = v_app.id;
  return 'stored';
end $$;

-- Sends the application. The same token again (while it is valid) answers the same reference and time and writes nothing. Nothing here
-- reads an account or another application: the answer tells nothing about the phone.
create function core.submit_driver_application(p_hash text, p_name text, p_phone text, p_vehicle text, p_at timestamptz,
  out o_outcome text, out o_reference text, out o_received_at timestamptz, out o_missing text[])
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_app core.driver_applications;
begin
  if p_hash is null or p_name is null or p_phone is null or p_vehicle is null or p_at is null then
    raise exception 'every value is required' using errcode = 'null_value_not_allowed';
  end if;
  select * into v_app from core.driver_applications a where a.token_hash = p_hash for update;
  if not found or v_app.started_at + core.driver_application_draft_keep() <= p_at then
    o_outcome := 'expired';
    return;
  end if;
  if v_app.status <> 'draft' then
    o_outcome := 'sent';
    o_reference := v_app.reference;
    o_received_at := v_app.submitted_at;
    return;
  end if;
  select array_agg(k.kind order by k.n) into o_missing
    from unnest(array['cin', 'licence', 'registration', 'insurance', 'vehicle_photo', 'bank_details']) with ordinality as k(kind, n)
   where not exists (select 1 from core.driver_application_files f where f.application_id = v_app.id and f.kind = k.kind);
  if o_missing is not null then
    o_outcome := 'missing';
    return;
  end if;
  o_reference := core.driver_application_ref(nextval('core.driver_application_ref_seq'));
  o_received_at := p_at;
  update core.driver_applications
     set status = 'received', reference = o_reference, full_name = p_name, phone_e164 = p_phone, vehicle_kind = p_vehicle,
         submitted_at = p_at
   where id = v_app.id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'driverApplication.received', 'driverApplication', v_app.id::text, '{}'::jsonb);
  o_outcome := 'sent';
end $$;

-- ---- the staff definers (DR19; a draft is never found) ---------------------------------------------------------------------------------
create function core.driver_application_rows(p_id uuid, p_status text, p_after_at timestamptz, p_after_id uuid, p_limit integer)
  returns table (o_id uuid, o_reference text, o_status text, o_name text, o_phone text, o_vehicle text, o_submitted_at timestamptz,
                 o_cursor_at text, o_decided_at timestamptz, o_same_phone integer, o_erase_at timestamptz, o_reason text,
                 o_decider_id uuid, o_decider_name text, o_driver_id uuid)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  return query
    select a.id, a.reference, a.status, a.full_name, a.phone_e164, a.vehicle_kind, a.submitted_at,
           to_char(a.submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), a.decided_at,
           (select count(*)::integer from core.driver_applications o
             where o.phone_e164 = a.phone_e164 and o.id <> a.id and o.status <> 'draft'),
           case a.status
             when 'received' then a.submitted_at + core.driver_application_received_keep()
             when 'refused' then a.decided_at + core.driver_application_refused_keep() end,
           a.refusal_reason, a.decided_by, w.full_name, a.driver_id
      from core.driver_applications a
      left join core.accounts w on w.id = a.decided_by
     where a.status <> 'draft'
       and (p_id is null or a.id = p_id)
       and (p_status is null or a.status = p_status)
       and (p_after_id is null or (a.submitted_at, a.id) < (p_after_at, p_after_id))
     order by a.submitted_at desc, a.id desc
     limit p_limit;
end $$;

create function core.driver_application_documents(p_id uuid)
  returns table (o_kind text, o_mime text, o_size integer, o_uploaded_at timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  return query
    select f.kind, x.mime_type, x.size_bytes, f.created_at
      from core.driver_applications a
      join core.driver_application_files f on f.application_id = a.id
      join core.files x on x.id = f.file_id
     where a.id = p_id and a.status <> 'draft'
     order by array_position(array['cin', 'licence', 'registration', 'insurance', 'vehicle_photo', 'bank_details'], f.kind);
end $$;

-- One document to read: every opening is written in the audit log.
create function core.driver_application_file(p_id uuid, p_kind text)
  returns table (o_key text, o_mime text, o_reference text)
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
begin
  return query
    select x.storage_key, x.mime_type, a.reference
      from core.driver_applications a
      join core.driver_application_files f on f.application_id = a.id and f.kind = p_kind
      join core.files x on x.id = f.file_id
     where a.id = p_id and a.status <> 'draft';
  if not found then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driverApplication.documentRead', 'driverApplication', p_id::text,
            jsonb_build_object('kind', p_kind));
end $$;

-- The driver account is made by core.create_driver in this transaction: a taken phone (23505) leaves the application received.
create function core.accept_driver_application(p_id uuid, p_phone text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_app core.driver_applications;
  v_driver uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_app from core.driver_applications a where a.id = p_id for update;
  if not found or v_app.status = 'draft' then raise exception 'application not found' using errcode = 'no_data_found'; end if;
  if v_app.status <> 'received' then
    raise exception 'already decided' using errcode = '55000', hint = 'alreadyDecided';
  end if;
  v_driver := core.create_driver(v_app.full_name, coalesce(p_phone, v_app.phone_e164));
  update core.driver_applications
     set status = 'accepted', decided_at = p_at, decided_by = core.app_user_id(), driver_id = v_driver
   where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driverApplication.accepted', 'driverApplication', p_id::text,
            jsonb_build_object('driver_id', v_driver));
end $$;

create function core.refuse_driver_application(p_id uuid, p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_status text;
begin
  if p_at is null or p_reason is null then
    raise exception 'reason and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select a.status into v_status from core.driver_applications a where a.id = p_id for update;
  if not found or v_status = 'draft' then raise exception 'application not found' using errcode = 'no_data_found'; end if;
  if v_status <> 'received' then raise exception 'already decided' using errcode = '55000', hint = 'alreadyDecided'; end if;
  update core.driver_applications
     set status = 'refused', decided_at = p_at, decided_by = core.app_user_id(), refusal_reason = p_reason
   where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driverApplication.refused', 'driverApplication', p_id::text, '{}'::jsonb);
end $$;

revoke execute on function core.start_driver_application(text, timestamptz),
  core.add_driver_application_file(text, text, text, text, integer, text, timestamptz),
  core.submit_driver_application(text, text, text, text, timestamptz),
  core.driver_application_rows(uuid, text, timestamptz, uuid, integer), core.driver_application_documents(uuid),
  core.driver_application_file(uuid, text), core.accept_driver_application(uuid, text, timestamptz),
  core.refuse_driver_application(uuid, text, timestamptz) from public;
grant execute on function core.start_driver_application(text, timestamptz),
  core.add_driver_application_file(text, text, text, text, integer, text, timestamptz),
  core.submit_driver_application(text, text, text, text, timestamptz),
  core.driver_application_rows(uuid, text, timestamptz, uuid, integer), core.driver_application_documents(uuid),
  core.driver_application_file(uuid, text), core.accept_driver_application(uuid, text, timestamptz),
  core.refuse_driver_application(uuid, text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the erasure -----------------------------------------------------------------------------------------------------------------------
grant select (id, status, reference, started_at, submitted_at, decided_at), delete on core.driver_applications to fastgo_account_eraser;
-- FOR UPDATE needs an UPDATE right; the policy's WITH CHECK refuses every actual update.
grant update (stored_uploads) on core.driver_applications to fastgo_account_eraser;
create policy eraser_select on core.driver_applications for select to fastgo_account_eraser using (true);
create policy eraser_lock on core.driver_applications for update to fastgo_account_eraser using (true) with check (false);
create policy eraser_delete on core.driver_applications for delete to fastgo_account_eraser using (true);
grant select (application_id, file_id), delete on core.driver_application_files to fastgo_account_eraser;
create policy eraser_select on core.driver_application_files for select to fastgo_account_eraser using (true);
create policy eraser_delete on core.driver_application_files for delete to fastgo_account_eraser using (true);
-- 0104 lets this role write proof erasures only: the application's erasure line too, with no actor.
create policy audit_insert_application_erased on gestion.audit_events for insert to fastgo_account_eraser
  with check (actor_id is null and action = 'driverApplication.erased');
-- 0110's policy, and a file of an application is not deleted either.
alter policy eraser_proof_delete on core.files using (
  not exists (select 1 from core.proofs p where p.file_id = files.id::text)
  and not exists (select 1 from core.mission_photos m where m.file_id = files.id)
  and not exists (select 1 from core.ticket_files t where t.file_id = files.id)
  and not exists (select 1 from core.claim_uploads u where u.file_id = files.id)
  and not exists (select 1 from core.driver_application_files d where d.file_id = files.id));

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- Erases up to p_limit whole applications past their retention (rows, files queued). A row another transaction holds is left for the next
-- call. Returns how many: the caller calls again until 0. The audit line of a sent application holds its reference and status only.
create function core.expire_driver_applications(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_app record;
  v_file uuid;
  v_key text;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_app in
    select a.id, a.status, a.reference from core.driver_applications a
     where (a.status = 'draft' and a.started_at < now() - core.driver_application_draft_keep())
        or (a.status = 'refused' and a.decided_at < now() - core.driver_application_refused_keep())
        or (a.status = 'received' and a.submitted_at < now() - core.driver_application_received_keep())
     order by a.started_at, a.id limit p_limit
     for update skip locked
  loop
    for v_file in delete from core.driver_application_files f where f.application_id = v_app.id returning f.file_id loop
      v_key := null;
      delete from core.files x where x.id = v_file returning x.storage_key into v_key;
      if v_key is not null then
        insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key));
      end if;
    end loop;
    delete from core.driver_applications a where a.id = v_app.id;
    if v_app.status <> 'draft' then
      insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
        values (null, null, 'driverApplication.erased', 'driverApplication', v_app.id::text,
                jsonb_build_object('reference', v_app.reference, 'status', v_app.status));
    end if;
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

revoke execute on function core.expire_driver_applications(integer) from public;
grant execute on function core.expire_driver_applications(integer) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
