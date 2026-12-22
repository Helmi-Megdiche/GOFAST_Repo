-- SUI-05 (LIV-07): the sender reads the proofs of delivery of an order (GET /v1/orders/{id}/proofs, GET /v1/proofs/{id}/image). 0083 and
-- 0084 belong to other lanes.
--
-- * Two STABLE definers owned by the NOLOGIN `fastgo_order_writer`. Each checks the owner itself (`core.app_user_id()` or
--   `core.app_company_id()`, from the request, never a parameter; NULL matches nothing), so staff, drivers and every other account get
--   "not found" (P0002), like an unknown id.
-- * Only a proof the server ACCEPTED is read: the one a `verified` attempt points at. For an image proof that is the photo's row; the
--   signature's row has no attempt and is the one of the same parcel written by the same transaction (same `created_at`, see
--   `core.store_image_proofs`, 0050). A rejected image proof of the same parcel is another transaction.
-- * An image is shown only while its file exists and was scanned; the item of its parcel stays without it (D9, erased images).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what the writer may read -----------------------------------------------------------------------------------------------------
grant select (created_at) on core.parcels to fastgo_order_writer;
grant select (id, parcel_id, kind, code_verified, captured_at, file_id, created_at) on core.proofs to fastgo_order_writer;
grant select (parcel_id, verdict, proof_id) on core.proof_attempts to fastgo_order_writer;
grant select (id, storage_key, mime_type, scanned_at) on core.files to fastgo_order_writer;
create policy order_writer_select on core.proofs for select to fastgo_order_writer using (true);
create policy order_writer_select on core.proof_attempts for select to fastgo_order_writer using (verdict = 'verified');
-- The policy below looks a proof up by its file.
create index proofs_file on core.proofs (file_id) where file_id is not null;
-- Only the files a proof points at: never an attachment or a failure photo.
create policy order_writer_select on core.files for select to fastgo_order_writer
  using (exists (select 1 from core.proofs p where p.file_id = files.id::text));

-- ---- the definers, created by their owner -----------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- One row per image of each parcel handed over, and one row with a NULL image for a parcel with none; in parcel order, photo first.
-- The file of each image is looked up by VALUE (a plpgsql variable), never by a join: the row security of core.files keeps a join on
-- `file_id::uuid` from using its primary key, and it would scan the table on every call.
create function core.order_proofs(p_order uuid)
  returns table (o_parcel uuid, o_captured_at timestamptz, o_code_verified boolean, o_image uuid, o_kind text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_proof record;
  v_image record;
  v_shown boolean;
begin
  if p_order is null then raise exception 'p_order is required' using errcode = 'null_value_not_allowed'; end if;
  perform 1 from core.orders o
    where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  for v_proof in
    select pr.id, pr.parcel_id, pr.kind, pr.captured_at, pr.code_verified, pr.created_at
      from core.parcels p
      join core.proof_attempts a on a.parcel_id = p.id and a.verdict = 'verified'
      join core.proofs pr on pr.id = a.proof_id
     where p.order_id = p_order
     order by p.position nulls last, p.created_at, p.id
  loop
    v_shown := false;
    o_parcel := v_proof.parcel_id;
    o_captured_at := v_proof.captured_at;
    o_code_verified := v_proof.code_verified;
    for v_image in
      select x.id, x.kind, x.file_id from core.proofs x
       where x.parcel_id = v_proof.parcel_id and x.file_id is not null
         and (x.id = v_proof.id or (v_proof.kind = 'photo' and x.kind = 'signature' and x.created_at = v_proof.created_at))
       order by x.kind = 'signature'
    loop
      perform 1 from core.files f where f.id = v_image.file_id::uuid and f.scanned_at is not null;
      if found then
        o_image := v_image.id;
        o_kind := v_image.kind;
        v_shown := true;
        return next;
      end if;
    end loop;
    if not v_shown then
      o_image := null;
      o_kind := null;
      return next;
    end if;
  end loop;
end $$;

-- The object key and the type of one image, under the same owner and verified rules.
create function core.proof_file(p_proof uuid) returns table (o_key text, o_mime text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_file text;
begin
  if p_proof is null then raise exception 'p_proof is required' using errcode = 'null_value_not_allowed'; end if;
  select x.file_id into v_file
    from core.proofs x
    join core.parcels p on p.id = x.parcel_id
    join core.orders o on o.id = p.order_id
   where x.id = p_proof
     and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id())
     and exists (select 1 from core.proof_attempts a join core.proofs pr on pr.id = a.proof_id
                  where a.parcel_id = x.parcel_id and a.verdict = 'verified'
                    and (pr.id = x.id or (x.kind = 'signature' and pr.kind = 'photo' and pr.created_at = x.created_at)));
  if v_file is not null then
    return query select f.storage_key, f.mime_type from core.files f where f.id = v_file::uuid and f.scanned_at is not null;
    if found then return; end if;
  end if;
  raise exception 'proof image not found' using errcode = 'no_data_found';
end $$;

revoke execute on function core.order_proofs(uuid) from public;
revoke execute on function core.proof_file(uuid) from public;
grant execute on function core.order_proofs(uuid) to fastgo_app;
grant execute on function core.proof_file(uuid) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
