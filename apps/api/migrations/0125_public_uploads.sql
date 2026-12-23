-- #502 and #497: the uploads the public can make.
--
-- * #502: the last upload RECEIVED wins. The dry run of core.add_driver_application_file gives the upload its turn (under the lock on
--   the application); the write of an upload whose kind already holds a later turn links nothing and queues its own object for erasure.
--   The scan of one file can take much longer than the scan of the next: the order of the writes says nothing.
-- * #497: core.public_upload_usage is what the public has put in the store and nobody has dealt with, in three areas; the API refuses a
--   new file past a ceiling (PROVISIONAL.publicUploadCeilings) and the worker reads the figure. It returns counts and sizes only.
-- * The definer keeps its owner and its callers; it takes one more argument and returns the turn.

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

-- ---- the turns (#502) ------------------------------------------------------------------------------------------------------------------
alter table core.driver_applications add column last_turn bigint not null default 0;
alter table core.driver_application_files add column turn bigint not null default 0;
grant update (last_turn) on core.driver_applications to fastgo_driver_writer;
grant insert (turn) on core.driver_application_files to fastgo_driver_writer;

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

drop function core.add_driver_application_file(text, text, text, text, integer, text, timestamptz);
-- One document. A dry run (every file value NULL) lets the API answer before it scans or stores anything, and gives the upload its turn;
-- the write gives that turn back and checks again under the lock on the application. `expired` is the one answer for an unknown, expired
-- or already sent token.
create function core.add_driver_application_file(p_hash text, p_kind text, p_key text, p_mime text, p_size integer, p_sha text,
                                                 p_at timestamptz, p_turn bigint) returns table (o_outcome text, o_turn bigint)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_app core.driver_applications;
  v_file uuid := gen_random_uuid();
  v_old uuid;
  v_key text;
  v_size integer;
begin
  if p_hash is null or p_kind is null or p_at is null or (p_key is not null and p_turn is null) then
    raise exception 'token, kind, time and the turn of a file are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  select * into v_app from core.driver_applications a where a.token_hash = p_hash for update;
  if not found or v_app.status <> 'draft' or v_app.started_at + core.driver_application_draft_keep() <= p_at then
    return query select 'expired'::text, null::bigint;
    return;
  end if;
  -- PROVISIONAL (PROVISIONAL.driverApplicationMaxStoredUploads).
  if v_app.stored_uploads >= 30 then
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

revoke execute on function core.add_driver_application_file(text, text, text, text, integer, text, timestamptz, bigint) from public;
grant execute on function core.add_driver_application_file(text, text, text, text, integer, text, timestamptz, bigint) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the figure (#497) -----------------------------------------------------------------------------------------------------------------
create index files_contact_created on core.files (created_at) where storage_key like 'contact/%';
-- The eraser already reads the application tables, claim_uploads and the keys of core.files (its policies): it adds the size and the time.
grant select (size_bytes, created_at) on core.files to fastgo_account_eraser;

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- Always three rows. `driverApplications`: the files of applications nobody decided, and the replaced ones whose object the daily pass has
-- not deleted yet (else one kind sent again and again would fill the store unseen: 30 files an application); `claimUploads`: uploaded and
-- not sent; `contact`: the files of the contact form of the 24 hours before p_at.
create function core.public_upload_usage(p_at timestamptz) returns table (o_area text, o_files bigint, o_bytes bigint)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  return query
    select 'driverApplications'::text, count(*), coalesce(sum(s.size), 0)::bigint
      from (
        select x.size_bytes::bigint as size
          from core.driver_applications a
          join core.driver_application_files f on f.application_id = a.id
          join core.files x on x.id = f.file_id
         where a.status in ('draft', 'received')
        union all
        select (o.payload ->> 'size_bytes')::bigint
          from core.outbox o
         where o.topic = 'file.erase' and o.processed_at is null and o.payload ? 'size_bytes'
      ) s
    union all
    select 'claimUploads'::text, count(*), coalesce(sum(x.size_bytes), 0)::bigint
      from core.claim_uploads u join core.files x on x.id = u.file_id
    union all
    select 'contact'::text, count(*), coalesce(sum(x.size_bytes), 0)::bigint
      from core.files x
     where x.storage_key like 'contact/%' and x.created_at > p_at - interval '24 hours';
end $$;

revoke execute on function core.public_upload_usage(timestamptz) from public;
grant execute on function core.public_upload_usage(timestamptz) to fastgo_app, fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
