-- CLX8 (SUI-05, LIV-07, D9): the photo and signature files of a proof of delivery are erased 12 months after it was taken. 0103 belongs
-- to another open lane.
--
-- * D9 (docs/spec/reponses-gofast.md): PROVISIONAL, to be confirmed by GOFAST's legal advisor. The duration is in ONE place,
--   `core.proof_file_keep()`.
-- * The stored object, its core.files row and its core.mission_photos row go; the core.proofs row stays (time, code, kind, position) with
--   `file_id` NULL. Never touched: the photo of a failure (core.mission_failures) and the attachment of a claim (core.ticket_files).
-- * Two steps, so no reader ever sees a row whose object is gone: `core.expire_proof_files` removes the rows and leaves one 'file.erase'
--   outbox row per file, in one transaction; the worker then deletes the object and calls `core.finish_file_erasure`, which empties the
--   payload and writes the audit entry (R805).
-- * Definers owned by the NOLOGIN `fastgo_account_eraser` (the role that erases personal data), for the worker only.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what the eraser may read and write ----------------------------------------------------------------------------------------------
grant usage on schema gestion to fastgo_account_eraser;

grant select (id, parcel_id, kind, captured_at, created_at, file_id), update (file_id) on core.proofs to fastgo_account_eraser;
create policy eraser_proof_select on core.proofs for select to fastgo_account_eraser using (true);
-- It can only detach a file, never attach or change one.
create policy eraser_proof_update on core.proofs for update to fastgo_account_eraser
  using (file_id is not null) with check (file_id is null);

grant select (photo_id) on core.mission_failures to fastgo_account_eraser;
create policy eraser_proof_select on core.mission_failures for select to fastgo_account_eraser using (true);
grant select (file_id) on core.ticket_files to fastgo_account_eraser;
create policy eraser_proof_select on core.ticket_files for select to fastgo_account_eraser using (true);

-- A photo or a file that a proof, a failure or a claim still points at cannot be deleted (the foreign keys hold the last two too).
grant select (id, file_id), delete on core.mission_photos to fastgo_account_eraser;
create policy eraser_proof_select on core.mission_photos for select to fastgo_account_eraser using (true);
create policy eraser_proof_delete on core.mission_photos for delete to fastgo_account_eraser using (
  not exists (select 1 from core.mission_failures f where f.photo_id = mission_photos.id)
  and not exists (select 1 from core.proofs p where p.file_id = mission_photos.file_id::text)
  and not exists (select 1 from core.ticket_files t where t.file_id = mission_photos.file_id));

grant select (id, storage_key), delete on core.files to fastgo_account_eraser;
create policy eraser_proof_select on core.files for select to fastgo_account_eraser using (true);
create policy eraser_proof_delete on core.files for delete to fastgo_account_eraser using (
  not exists (select 1 from core.proofs p where p.file_id = files.id::text)
  and not exists (select 1 from core.mission_photos m where m.file_id = files.id)
  and not exists (select 1 from core.ticket_files t where t.file_id = files.id));

-- The outbox: the eraser adds and finishes 'file.erase' rows only. Its 'sms.code' policies (0016) are untouched.
grant insert (topic, payload), update (processed_at, payload) on core.outbox to fastgo_account_eraser;
create policy eraser_file_insert on core.outbox for insert to fastgo_account_eraser with check (topic = 'file.erase');
create policy eraser_file_select on core.outbox for select to fastgo_account_eraser using (topic = 'file.erase');
create policy eraser_file_update on core.outbox for update to fastgo_account_eraser
  using (topic = 'file.erase' and processed_at is null)
  with check (topic = 'file.erase' and processed_at is not null and payload = '{}'::jsonb);

-- The app login can have no file erased by itself: it never queues one, and it never adds a proof that holds one (the driver's definer
-- does, 0050). 0004 let it do both. It also keeps `proofs.file_id`, a text without a foreign key, to real ids of files.
alter policy proofs_insert on core.proofs with check (core.staff_writes_customers() and file_id is null
  and exists (select 1 from core.parcels p where p.id = parcel_id));
alter policy outbox_insert on core.outbox with check (topic <> 'file.erase');

grant insert (actor_id, actor_role, action, entity, entity_id, details) on gestion.audit_events to fastgo_account_eraser;
create policy audit_insert_account_eraser on gestion.audit_events for insert to fastgo_account_eraser
  with check (actor_id is null and action = 'proof.fileErased');

-- The daily pass reads the oldest proofs that still have a file.
create index proofs_captured_with_file on core.proofs (captured_at) where file_id is not null;

-- ---- the definers, created by their owner --------------------------------------------------------------------------------------------
grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- D9, PROVISIONAL: how long the image of a proof of delivery is kept. To change it, a new migration replaces this function.
create function core.proof_file_keep() returns interval
  language sql immutable parallel safe set search_path = pg_catalog
  as $$ select interval '12 months' $$;

-- Detaches the files of up to p_limit proofs past the duration, oldest first, and queues their objects. Returns how many proofs it
-- handled: the caller calls again until 0. `captured_at` is the phone's clock and has no lower bound, so `created_at` (the server's) must
-- be past the duration too. A file anything else still points at is left alone. Files are looked up by VALUE (see 0085).
create function core.expire_proof_files(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_before timestamptz := now() - core.proof_file_keep();
  v_proof record;
  v_file uuid;
  v_key text;
  v_count integer;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_proof in
    select pr.id, pr.parcel_id, pr.kind, pr.captured_at, pr.file_id
      from core.proofs pr
     where pr.file_id is not null and pr.captured_at < v_before and pr.created_at < v_before
       and not exists (select 1 from core.proofs y
                        where y.file_id = pr.file_id and (y.captured_at >= v_before or y.created_at >= v_before))
       and not exists (select 1 from core.mission_photos m join core.mission_failures f on f.photo_id = m.id
                        where m.file_id = pr.file_id::uuid)
       and not exists (select 1 from core.ticket_files t where t.file_id = pr.file_id::uuid)
     order by pr.captured_at, pr.id
     limit p_limit
       for update of pr skip locked
  loop
    update core.proofs set file_id = null where file_id = v_proof.file_id;
    get diagnostics v_count = row_count;
    -- 0: another proof of this pass held the same file, already handled
    continue when v_count = 0;
    v_done := v_done + v_count;
    v_file := v_proof.file_id::uuid;
    delete from core.mission_photos where file_id = v_file;
    v_key := null;
    delete from core.files where id = v_file returning storage_key into v_key;
    if v_key is not null then
      insert into core.outbox (topic, payload)
        values ('file.erase', jsonb_build_object('storage_key', v_key, 'proof_id', v_proof.id, 'parcel_id', v_proof.parcel_id,
                                                 'kind', v_proof.kind, 'captured_at', v_proof.captured_at));
    end if;
  end loop;
  return v_done;
end $$;

-- Called once the object is deleted: the key leaves the outbox and the erasure is written in the audit log, without it. False, and
-- nothing written, when the row is already finished.
create function core.finish_file_erasure(p_outbox uuid) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_payload jsonb;
begin
  select o.payload into v_payload from core.outbox o
   where o.id = p_outbox and o.topic = 'file.erase' and o.processed_at is null for update;
  if not found then return false; end if;
  update core.outbox set processed_at = now(), payload = '{}' where id = p_outbox;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'proof.fileErased', 'parcel', v_payload ->> 'parcel_id',
            jsonb_build_object('proof_id', v_payload -> 'proof_id', 'kind', v_payload -> 'kind', 'captured_at', v_payload -> 'captured_at'));
  return true;
end $$;

revoke execute on function core.proof_file_keep() from public;
revoke execute on function core.expire_proof_files(integer) from public;
revoke execute on function core.finish_file_erasure(uuid) from public;
grant execute on function core.proof_file_keep() to fastgo_worker;
grant execute on function core.expire_proof_files(integer) to fastgo_worker;
grant execute on function core.finish_file_erasure(uuid) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
