-- SEC8 (FE-05, BO-11), PROVISIONAL (security pass 31 Dec 2026, cahier silent): an application never sent lives 2 hours instead of 24, and
-- holds 30 MB in all: the files it has now, one for each kind, so six papers of 5 MB fit. A replaced file no longer counts: its object
-- waits in the outbox for the erasing pass. The 30 stored files of 0125, replaced ones included, still limit how often a file is replaced.
create or replace function core.driver_application_draft_keep() returns interval
  language sql immutable set search_path = pg_catalog as $$ select interval '2 hours' $$;

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- 0125's function, with the total. The dry run gives the size too (NULL from an API of before this migration: then only the write checks
-- the total), so a file over it is refused before it is scanned or stored.
create or replace function core.add_driver_application_file(p_hash text, p_kind text, p_key text, p_mime text, p_size integer, p_sha text,
                                                            p_at timestamptz, p_turn bigint)
  returns table (o_outcome text, o_turn bigint)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_app core.driver_applications;
  v_file uuid := gen_random_uuid();
  v_old uuid;
  v_key text;
  v_size integer;
  v_held bigint;
begin
  if p_hash is null or p_kind is null or p_at is null or (p_key is not null and p_turn is null) then
    raise exception 'token, kind, time and the turn of a file are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is not null and p_size is null) or (p_key is null) <> (p_sha is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  select * into v_app from core.driver_applications a where a.token_hash = p_hash for update;
  if not found or v_app.status <> 'draft' or v_app.started_at + core.driver_application_draft_keep() <= p_at then
    return query select 'expired'::text, null::bigint;
    return;
  end if;
  -- PROVISIONAL (PROVISIONAL.driverApplicationMaxStoredUploads, PROVISIONAL.driverApplicationMaxStoredBytes).
  select coalesce(sum(x.size_bytes), 0) into v_held
    from core.driver_application_files f join core.files x on x.id = f.file_id
   where f.application_id = v_app.id and f.kind <> p_kind;
  if v_app.stored_uploads >= 30 or v_held + coalesce(p_size, 0) > 31457280 then
    return query select 'tooManyUploads'::text, null::bigint;
    return;
  end if;
  if p_key is null then
    update core.driver_applications set last_turn = v_app.last_turn + 1 where id = v_app.id;
    return query select 'open'::text, v_app.last_turn + 1;
    return;
  end if;
  if p_key not like 'driverapp/%' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from core.driver_application_files f
              where f.application_id = v_app.id and f.kind = p_kind and f.turn > p_turn) then
    -- #502: an upload received after this one is already stored. The answer is what it would be had this one been stored and then
    -- replaced: `stored`, counted, its object queued for erasure.
    insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', p_key, 'size_bytes', p_size));
  else
    delete from core.driver_application_files f where f.application_id = v_app.id and f.kind = p_kind returning f.file_id into v_old;
    if v_old is not null then
      delete from core.files x where x.id = v_old returning x.storage_key, x.size_bytes into v_key, v_size;
      insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key, 'size_bytes', v_size));
    end if;
    insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
      values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at);
    insert into core.driver_application_files (application_id, kind, file_id, created_at, turn)
      values (v_app.id, p_kind, v_file, p_at, p_turn);
  end if;
  update core.driver_applications set stored_uploads = stored_uploads + 1 where id = v_app.id;
  return query select 'stored'::text, p_turn;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
