-- GH-230 LIV-10 R502: the photo of a failed pickup or delivery, taken by the driver (POST /v1/missions/{id}/photos, GET /v1/photos/{id}).
-- Slice 1 of P1c: the photo only. The `pickupFailed` and `deliveryFailed` events that use it (and set `used_at`) come in a later slice.
--
-- * The API scans the file (ClamAV) and puts it in the object store BEFORE the database sees it, so a row of core.mission_photos always
--   points at a clean, stored file: `core.files.scanned_at` is set by the definer, never NULL here (the policy below refuses a NULL).
-- * The driver login (fastgo_app) has NO right on the table, nor on core.files. Writes go through ONE definer owned by the NOLOGIN
--   `fastgo_driver_writer` (as 0033); the caller comes from the request (`core.app_user_id()`), never from a parameter. The role has
--   no UPDATE on the table (RV-21): `used_at` is set by the later event definers, with their own grant.
-- * The same lock order as 0033: the driver's account row FOR SHARE, then the order FOR NO KEY UPDATE, then the mission FOR UPDATE.
-- * Reads: the driver sees his own rows only (policy); staff read the file through `core.photo_file`, which checks the role first.
-- * The answers of the definer (the API turns them into the contract's): P0002 another driver's or an unknown mission (404); 55000 with
--   the hint `illegalMove` a mission that was never accepted (409 on `status`); the verdict `ended` a mission that can no longer take the
--   photo (200 `stored: false`); `open` (dry run, nothing written) and `stored`. A dry run (every file value NULL) lets the API answer
--   before it scans or stores anything.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the table ---------------------------------------------------------------------------------------------------------------------
-- RV-23: `used_at` is NULL until a failure event uses the photo (usable once); every other column is NOT NULL.
create table core.mission_photos (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references core.missions (id),
  file_id uuid not null unique references core.files (id),
  driver_id uuid not null references core.accounts (id),
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index mission_photos_mission on core.mission_photos (mission_id);
alter table core.mission_photos enable row level security;
alter table core.mission_photos force row level security;
revoke all on core.mission_photos from public;

-- ---- what the writer may read and write --------------------------------------------------------------------------------------------
-- The mission's end reason: `withdrawn` is a proposal taken back, a mission that was never accepted (409, not "ended").
grant select (end_reason) on core.missions to fastgo_driver_writer;

grant select (id, mission_id, file_id, driver_id) on core.mission_photos to fastgo_driver_writer;
grant insert (id, mission_id, file_id, driver_id, created_at) on core.mission_photos to fastgo_driver_writer;
-- The driver sees his own rows only; staff (the roles that read orders) read them through `core.photo_file`.
create policy driver_writer_select_mine on core.mission_photos for select to fastgo_driver_writer
  using (driver_id = core.app_user_id());
create policy driver_writer_select_staff on core.mission_photos for select to fastgo_driver_writer
  using (core.staff_reads_orders());
create policy driver_writer_insert on core.mission_photos for insert to fastgo_driver_writer
  with check (driver_id = core.app_user_id());

-- The file row: written already scanned (scanned_at never NULL), read only when a photo points at it.
grant insert (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at) on core.files to fastgo_driver_writer;
grant select (id, storage_key, mime_type, scanned_at) on core.files to fastgo_driver_writer;
create policy driver_writer_insert on core.files for insert to fastgo_driver_writer with check (scanned_at is not null);
create policy driver_writer_select on core.files for select to fastgo_driver_writer
  using (exists (select 1 from core.mission_photos p where p.file_id = files.id));

-- ---- the definers, created by their owner ------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- Stores the photo of a mission of the caller. Returns (verdict, photo id): 'open' (dry run: every file value is NULL; nothing is
-- written), 'ended' (the mission can no longer take it: finished, or the order has ended), 'stored' (the file row and the photo row are
-- written, the id is the `photo_id`). The checks are made under the locks both times, so the dry run and the write cannot disagree for
-- longer than the gap between the two calls (the second call checks again).
create function core.create_mission_photo(p_mission uuid, p_key text, p_mime text, p_size integer, p_sha text, p_at timestamptz)
  returns table (o_verdict text, o_photo uuid)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_order_status text;
  v_status text;
  v_end text;
  v_file uuid := gen_random_uuid();
  v_photo uuid := gen_random_uuid();
begin
  if p_mission is null or p_at is null then
    raise exception 'p_mission and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- The four file values come together or not at all.
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  -- The last line (RV-22): the API checked the type and the size first, with a 400 on `file`.
  if p_key is not null and (p_key !~ '^photo/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or p_mime not in ('image/jpeg', 'image/png') or p_size not between 1 and 5242880 or p_sha !~ '^[0-9a-f]{64}$') then
    raise exception 'the file values are not those of a photo' using errcode = '22023', hint = 'file';
  end if;
  -- RV-19, RV-20: as accept_mission, the stored account decides, FOR SHARE and first.
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- Another driver's mission and an unknown one are the same answer, in any state of the mission.
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.driver_id = v_actor;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  -- LOCK ORDER (0012 lock_order): the order, then the mission.
  select o.status into v_order_status from core.orders o where o.id = v_order for no key update;
  select m.status, m.end_reason into v_status, v_end from core.missions m where m.id = p_mission and m.driver_id = v_actor for update;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;

  -- A mission that was never accepted (proposed, refused, expired, or a proposal taken back by staff): 409 illegalMove.
  if v_status in ('proposed', 'refused', 'expired') or (v_status = 'finished' and v_end = 'withdrawn') then
    raise exception 'a mission % takes no photo', v_status using errcode = '55000', hint = 'illegalMove';
  end if;
  -- LIV-10: the photo of a queued request that arrives too late (cancel, finished, a pickup taken from the driver: `driverRemoved`).
  if v_status = 'finished' or v_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    return query select 'ended'::text, null::uuid;
    return;
  end if;
  if p_key is null then
    return query select 'open'::text, null::uuid;
    return;
  end if;

  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at);
  insert into core.mission_photos (id, mission_id, file_id, driver_id, created_at)
    values (v_photo, p_mission, v_file, v_actor, p_at);
  return query select 'stored'::text, v_photo;
end $$;

-- Staff read of a photo (GET /v1/photos/{id}): the object key and the type of the file, for the roles that read orders (the same list
-- as GET /v1/parcels). An unknown photo, and one whose file is not marked scanned, are "not found".
create function core.photo_file(p_photo uuid) returns table (o_key text, o_mime text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_photo is null then raise exception 'p_photo is required' using errcode = 'null_value_not_allowed'; end if;
  if not core.staff_reads_orders() then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  return query select f.storage_key, f.mime_type
    from core.mission_photos p join core.files f on f.id = p.file_id
   where p.id = p_photo and f.scanned_at is not null;
  if not found then raise exception 'photo not found' using errcode = 'no_data_found'; end if;
end $$;

revoke execute on function core.create_mission_photo(uuid, text, text, integer, text, timestamptz) from public;
revoke execute on function core.photo_file(uuid) from public;
grant execute on function core.create_mission_photo(uuid, text, text, integer, text, timestamptz) to fastgo_app;
grant execute on function core.photo_file(uuid) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
