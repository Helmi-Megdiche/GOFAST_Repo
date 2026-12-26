-- GES-10, GES-02, DR31: the files of the supplier purchases, and three more read-only sources in the documents library.
--
-- * `purchase_document` is an upload linked to a supplier purchase, as the receipt of an expense (0149): an accounting piece (R105), kept
--   120 months, never erased by a period (no setting). Added in a closed month too, not removed from one. A removed purchase keeps its row and
--   files; they are no longer listed or opened.
-- * `claim_file`, `payment_proof` and `cod_statement` copy nothing: each is listed for the staff roles its own route answers, and opened
--   through that route's own reader. Claim files need a definer (the app login reads neither table); the two others are plain reads of the
--   app under row security, as the invoices.
-- * PROVISIONAL: a claim file is kept as long as its claim (0110), a payment proof and a COD statement 120 months, as an invoice.
-- * PROVISIONAL: the file of a contact request is linked to no order and is never in the library.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_order_writer', 'fastgo_driver_writer'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the kind `purchase_document` ----------------------------------------------------------------------------------------------------------
alter table core.documents add column purchase_id uuid references gestion.supplier_purchases (id),
  drop constraint documents_kind, drop constraint documents_link;
alter table core.documents add constraint documents_kind
  check (kind in ('order_document', 'customer_document', 'contract', 'driver_document', 'vehicle_document', 'expense_receipt',
                  'staff_document', 'purchase_document'));
alter table core.documents add constraint documents_link
  check (num_nonnulls(order_id, company_id, account_id, driver_id, vehicle_id, expense_id, staff_file_id, purchase_id) = 1 and case kind
    when 'order_document' then order_id is not null
    when 'customer_document' then company_id is not null or account_id is not null
    when 'contract' then company_id is not null
    when 'vehicle_document' then vehicle_id is not null
    when 'expense_receipt' then expense_id is not null
    when 'staff_document' then staff_file_id is not null
    when 'purchase_document' then purchase_id is not null
    else driver_id is not null end);
create index documents_purchase on core.documents (purchase_id) where purchase_id is not null;

-- A page of the claim files starts from the newest file (claims/attachments.service.ts stores each under `claim/`).
create index files_claims_newest on core.files (created_at desc, id desc) where storage_key like 'claim/%';

-- the library (fastgo_order_writer)
grant select (purchase_id), insert (purchase_id) on core.documents to fastgo_order_writer;
grant select (id, supplier, reference, bought_on, removed_at) on gestion.supplier_purchases to fastgo_order_writer;
create policy order_writer_select on gestion.supplier_purchases for select to fastgo_order_writer using (true);
-- FOR SHARE needs an UPDATE right; the policy's WITH CHECK refuses every actual update.
grant update (removed_at) on gestion.supplier_purchases to fastgo_order_writer;
create policy order_writer_lock on gestion.supplier_purchases for update to fastgo_order_writer using (true) with check (false);

-- the files listed with a purchase (fastgo_driver_writer; its other columns of core.documents and core.files are granted by 0149)
grant select (purchase_id) on core.documents to fastgo_driver_writer;
create policy driver_writer_purchase_select on core.documents for select to fastgo_driver_writer using (purchase_id is not null);
create policy driver_writer_purchase_select on core.files for select to fastgo_driver_writer
  using (exists (select 1 from core.documents d where d.file_id = files.id and d.purchase_id is not null));

-- the name of a payment proof is made by the app
grant execute on function core.document_extension(text) to fastgo_app;

-- ---- who reads and adds (packages/domain documents.ts), the bodies of 0153 ----------------------------------------------------------------
create or replace function core.document_readers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'invoice' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'credit_note' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'delivery_proof' then array['operations', 'agent', 'customer_service', 'admin']
    when 'application_paper' then array['management', 'operations', 'logistics', 'admin']
    when 'order_document' then array['operations', 'agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['management', 'operations', 'agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['management', 'operations', 'accountant', 'admin']
    when 'driver_document' then array['management', 'operations', 'logistics', 'admin', 'hr']
    when 'vehicle_document' then array['management', 'operations', 'logistics', 'admin']
    when 'expense_receipt' then array['management', 'operations', 'logistics', 'accountant', 'admin']
    when 'staff_document' then array['management', 'hr']
    when 'purchase_document' then array['management', 'operations', 'accountant', 'admin']
    when 'claim_file' then array['management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'admin']
    when 'payment_proof' then array['accountant']
    when 'cod_statement' then array['management', 'operations', 'accountant', 'admin']
    else array[]::text[] end
$$;
create or replace function core.document_adders(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'order_document' then array['agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['accountant', 'admin']
    when 'driver_document' then array['logistics', 'admin', 'hr']
    when 'vehicle_document' then array['logistics', 'admin']
    when 'expense_receipt' then array['logistics', 'accountant', 'admin']
    when 'staff_document' then array['hr']
    when 'purchase_document' then array['accountant', 'admin']
    else array[]::text[] end
$$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The files of the messages of the claims (0110), internal notes included: a sent and scanned file of a claim that is not a contact request.
-- The id is the file's. The stored role decides (RV-19).
create function core.document_claim_files(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'claim_file'::text, x.id, 'claim_file'::text, n.name, x.mime_type, 'claim'::text, t.id, t.ref, x.created_at,
           null::integer, null::date, false
      from core.files x
      join core.ticket_files f on f.file_id = x.id
      join core.tickets t on t.id = f.ticket_id and t.category <> 'contact'
      left join core.orders o on o.id = t.order_id
     cross join lateral (select coalesce(x.file_name, core.claim_file_name(t.ref, x.mime_type))) n(name)
     where x.storage_key like 'claim/%' and x.scanned_at is not null and x.refused_at is null
       and f.message_id is not null
       and exists (select 1 from core.accounts me where me.id = core.app_user_id() and me.status = 'active'
                    and me.role = any (core.document_readers('claim_file')))
       and (p_only is null or x.id = p_only)
       and (p_link_id is null or (p_link_type = 'claim' and t.id = p_link_id))
       and (p_after_id is null or (x.created_at, x.id) < (p_after_at, p_after_id))
       -- found by the claim's reference or the order's tracking number
       and core.document_matches('claim_file', n.name, concat_ws(E'\n', t.ref, o.tracking_number), p_kinds, p_q, p_match_kinds)
     order by x.created_at desc, x.id desc
     limit p_limit;
end $$;
revoke execute on function core.document_claim_files(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid) from public;
grant execute on function core.document_claim_files(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid) to fastgo_app;

-- The bodies of 0153: a purchase file is linked to its purchase.
create or replace function core.document_uploads(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'upload'::text, d.id, d.kind, f.file_name, f.mime_type, l.type, l.id, l.label, d.created_at,
           case d.kind when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                       when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                       when 'vehicle_document' then s.document_vehicle_months
                       when 'staff_document' then s.document_staff_months
                       -- an accounting piece (R105): as an invoice, no setting
                       when 'expense_receipt' then 120 when 'purchase_document' then 120 end,
           d.expires_on,
           (me.role = any (core.document_managers(d.kind))
             or (d.created_by = me.id and me.role = any (core.document_adders(d.kind))))
             -- nobody removes the receipt or the purchase file of a closed month
             and not coalesce(coalesce(x.spent_on, pu.bought_on) <= gestion.fleet_books_through(), false)
      from (select a.id, a.role from core.accounts a where a.id = core.app_user_id() and a.status = 'active') me
     cross join core.pricing_settings s
      join core.documents d on d.removed_at is null and me.role = any (core.document_readers(d.kind))
      join core.files f on f.id = d.file_id and f.scanned_at is not null
      left join core.orders o on o.id = d.order_id
      left join core.companies c on c.id = d.company_id
      left join core.accounts p on p.id = coalesce(d.account_id, d.driver_id)
      left join core.vehicles v on v.id = d.vehicle_id
      left join core.accounts w on w.id = v.driver_id
      left join gestion.fleet_expenses x on x.id = d.expense_id
      left join core.vehicles xv on xv.id = x.vehicle_id
      left join gestion.staff_files h on h.id = d.staff_file_id
      left join gestion.supplier_purchases pu on pu.id = d.purchase_id
     cross join lateral (select case when d.order_id is not null then 'order' when d.driver_id is not null then 'driver'
                                     when d.vehicle_id is not null then 'vehicle'
                                     when d.expense_id is not null then 'expense'
                                     when d.staff_file_id is not null then 'staff'
                                     when d.purchase_id is not null then 'purchase' else 'customer' end,
                                coalesce(d.order_id, d.company_id, d.account_id, d.driver_id, d.vehicle_id, d.expense_id, d.staff_file_id,
                                         d.purchase_id),
                                -- an expense first: vehicle_label of no vehicle is '', not NULL
                                case when d.expense_id is not null then core.expense_label(x.spent_on, xv.plate, x.supplier)
                                     when d.purchase_id is not null then core.expense_label(pu.bought_on, pu.supplier, pu.reference)
                                     else coalesce(o.tracking_number, c.legal_name, p.full_name, h.full_name,
                                                   core.vehicle_label(v.plate, v.name, w.full_name), '') end) l(type, id, label)
     where (p_only is null or d.id = p_only)
       -- the receipts of a removed expense are neither listed nor opened
       and x.removed_at is null
       -- GES-10: the files of a removed purchase too
       and pu.removed_at is null
       and (p_link_id is null
            or (p_link_type = 'order' and d.order_id = p_link_id)
            or (p_link_type = 'driver' and d.driver_id = p_link_id)
            or (p_link_type = 'vehicle' and d.vehicle_id = p_link_id)
            or (p_link_type = 'expense' and d.expense_id = p_link_id)
            or (p_link_type = 'staff' and d.staff_file_id = p_link_id)
            or (p_link_type = 'purchase' and d.purchase_id = p_link_id)
            or (p_link_type = 'customer' and (d.company_id = p_link_id or d.account_id = p_link_id)))
       and (p_after_id is null or (d.created_at, d.id) < (p_after_at, p_after_id))
       and core.document_matches(d.kind, f.file_name, l.label, p_kinds, p_q, p_match_kinds)
     order by d.created_at desc, d.id desc
     limit p_limit;
end $$;

create or replace function core.create_document(p_kind text, p_link uuid, p_expires date, p_key text, p_mime text, p_size integer, p_sha text,
  p_name text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
  v_order uuid;
  v_company uuid;
  v_account uuid;
  v_driver uuid;
  v_vehicle uuid;
  v_expense uuid;
  v_staff uuid;
  v_purchase uuid;
  v_id uuid;
begin
  if p_kind is null or p_link is null or p_at is null then
    raise exception 'kind, link and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role = any (core.document_adders(p_kind)) for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_kind = 'order_document' then
    select o.id into v_order from core.orders o where o.id = p_link;
  elsif p_kind in ('customer_document', 'contract') then
    -- a contract: an active merchant company only; a closed company keeps the documents of a customer
    select c.id into v_company from core.companies c where c.id = p_link and (p_kind = 'customer_document' or c.status = 'active');
    if v_company is null and p_kind = 'customer_document' then
      select a.id into v_account from core.accounts a
       where a.id = p_link and a.kind = 'customer' and a.role = 'individual' and a.status = 'active' for share;
    end if;
  elsif p_kind = 'vehicle_document' then
    select v.id into v_vehicle from core.vehicles v where v.id = p_link;
  elsif p_kind = 'expense_receipt' then
    -- locked: nothing is added to an expense being removed (RV-20). A closed month takes a receipt too.
    select e.id into v_expense from gestion.fleet_expenses e where e.id = p_link and e.removed_at is null for share;
  elsif p_kind = 'staff_document' then
    -- a file is never deleted: nothing to lock
    select h.id into v_staff from gestion.staff_files h where h.id = p_link;
  elsif p_kind = 'purchase_document' then
    -- locked, as an expense: nothing is added to a purchase being removed (RV-20). A closed month takes a file too.
    select p.id into v_purchase from gestion.supplier_purchases p where p.id = p_link and p.removed_at is null for share;
  else
    select a.id into v_driver from core.accounts a where a.id = p_link and a.role = 'driver' and a.status = 'active' for share;
  end if;
  if num_nonnulls(v_order, v_company, v_account, v_driver, v_vehicle, v_expense, v_staff, v_purchase) = 0 then
    raise exception 'nothing to link to' using errcode = '22023', hint = 'linkNotFound';
  end if;
  if p_key is null then return null; end if;
  if p_key !~ '^document/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.documents (id, kind, order_id, company_id, account_id, driver_id, vehicle_id, expense_id, staff_file_id,
                              purchase_id, file_id,
                              expires_on, created_by, created_at)
    values (gen_random_uuid(), p_kind, v_order, v_company, v_account, v_driver, v_vehicle, v_expense, v_staff, v_purchase, v_file,
            p_expires, v_actor,
            p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'document.added', 'document', v_id::text,
            jsonb_build_object('kind', p_kind, 'link_id', p_link));
  return v_id;
end $$;

create or replace function core.document_links(p_kind text, p_q text) returns table (id uuid, label text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_q text := lower(p_q);
  -- a local number (8 digits) or E.164, spaces allowed
  v_phone text := case when replace(p_q, ' ', '') ~ '^[0-9]{8}$' then '+216' || replace(p_q, ' ', '') else replace(p_q, ' ', '') end;
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_adders(p_kind))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if v_q is null or char_length(v_q) < 2 then return; end if;
  if p_kind = 'order_document' then
    return query select o.id, o.tracking_number from core.orders o
      where starts_with(lower(o.tracking_number), v_q) order by o.tracking_number limit 10;
  elsif p_kind in ('customer_document', 'contract') then
    return query
      select r.id, r.label from (
        select c.id, c.legal_name as label from core.companies c
         where (p_kind = 'customer_document' or c.status = 'active')
           and (position(v_q in lower(c.legal_name)) > 0
                or exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                            where m.company_id = c.id and m.removed_at is null and a.phone_e164 = v_phone))
        union all
        select a.id, coalesce(a.full_name, '') from core.accounts a
         where p_kind = 'customer_document' and a.kind = 'customer' and a.role = 'individual' and a.status = 'active'
           and (position(v_q in lower(coalesce(a.full_name, ''))) > 0 or a.phone_e164 = v_phone)) r
       order by r.label, r.id limit 10;
  elsif p_kind = 'vehicle_document' then
    -- a plate is found with or without its spaces
    return query select v.id, core.vehicle_label(v.plate, v.name, a.full_name)
      from core.vehicles v left join core.accounts a on a.id = v.driver_id
     where position(v_q in lower(core.vehicle_label(v.plate, v.name, a.full_name))) > 0
        or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
     order by v.retired_at nulls first, 2, v.id limit 10;
  elsif p_kind = 'expense_receipt' then
    return query select e.id, core.expense_label(e.spent_on, v.plate, e.supplier)
      from gestion.fleet_expenses e left join core.vehicles v on v.id = e.vehicle_id
     where e.removed_at is null
       and (position(v_q in lower(coalesce(e.supplier, ''))) > 0
            or position(v_q in lower(coalesce(v.plate, ''))) > 0
            or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
            or position(v_q in lower(coalesce(v.name, ''))) > 0
            or to_char(e.spent_on, 'YYYY-MM-DD') = v_q)
     order by e.spent_on desc, e.id desc limit 10;
  elsif p_kind = 'purchase_document' then
    return query select p.id, core.expense_label(p.bought_on, p.supplier, p.reference) from gestion.supplier_purchases p
     where p.removed_at is null
       and (position(v_q in lower(p.supplier)) > 0 or position(v_q in lower(coalesce(p.reference, ''))) > 0
            or to_char(p.bought_on, 'YYYY-MM-DD') = v_q)
     order by p.bought_on desc, p.id desc limit 10;
  elsif p_kind = 'staff_document' then
    -- people with or without an account, those who left too
    return query select h.id, h.full_name from gestion.staff_files h
      where position(v_q in lower(h.full_name)) > 0 order by h.full_name, h.id limit 10;
  else
    return query select a.id, a.full_name from core.accounts a
      where a.role = 'driver' and a.status = 'active' and position(v_q in lower(a.full_name)) > 0
      order by a.full_name, a.id limit 10;
  end if;
end $$;

-- The body of 0149, with the purchase files.
create or replace function core.remove_document(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_kind text;
  v_owner uuid;
  v_removed timestamptz;
  v_expense uuid;
  v_purchase uuid;
  v_spent date;
  v_gone timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  select d.kind, d.created_by, d.expense_id, d.purchase_id into v_kind, v_owner, v_expense, v_purchase from core.documents d where d.id = p_id;
  if v_kind is null or v_role is null or not v_role = any (core.document_readers(v_kind)) then
    raise exception 'document not found' using errcode = 'no_data_found';
  end if;
  if v_expense is not null then
    -- locked: its day cannot move, nor the expense be removed, until this ends
    select e.spent_on, e.removed_at into v_spent, v_gone from gestion.fleet_expenses e where e.id = v_expense for share;
    if v_gone is not null then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  end if;
  if v_purchase is not null then
    select p.bought_on, p.removed_at into v_spent, v_gone from gestion.supplier_purchases p where p.id = v_purchase for share;
    if v_gone is not null then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  end if;
  if not (v_role = any (core.document_managers(v_kind)) or (v_owner = v_actor and v_role = any (core.document_adders(v_kind)))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- XA10: a receipt or a purchase file of a closed month stays. One already removed is answered as before.
  if v_spent is not null and exists (select 1 from core.documents d where d.id = p_id and d.removed_at is null)
     and gestion.fleet_books_closed(v_spent) then
    raise exception 'the accounting month is closed' using errcode = '55000', hint = 'monthClosed';
  end if;
  -- The policy lets this update see only a row not removed yet: of two calls at once, one finds it.
  update core.documents set removed_at = p_at, removed_by = v_actor where id = p_id and removed_at is null returning removed_at into v_removed;
  if v_removed is null then return; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'document.removed', 'document', p_id::text, jsonb_build_object('kind', v_kind));
end $$;

-- The body of 0133, with the three new sources.
create or replace function core.document_opened(p_source text, p_id uuid) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_kind text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if p_source in ('invoice', 'credit_note', 'payment_proof', 'cod_statement') then
    if v_role = any (core.document_readers(p_source)) then v_kind := p_source; end if;
  elsif p_source = 'claim_file' then
    select d.kind into v_kind from core.document_claim_files(null, null, null, null, null, null, null, 1, p_id) d;
  elsif p_source = 'proof' then
    select d.kind into v_kind from core.document_proofs(null, null, null, null, null, null, null, 1, p_id) d;
  elsif p_source = 'upload' then
    select d.kind into v_kind from core.document_uploads(null, null, null, null, null, null, null, 1, p_id) d;
  end if;
  if v_kind is null or p_id is null then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'document.read', 'document', p_id::text, jsonb_build_object('source', p_source, 'kind', v_kind));
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the purchase as the contract gives it (0180), with its files --------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

create or replace function core.supplier_purchase_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', p.id, 'supplier', p.supplier, 'reference', p.reference, 'bought_on', to_char(p.bought_on, 'YYYY-MM-DD'),
    'amount_millimes', p.amount_millimes, 'note', p.note, 'expenses', x.items, 'expenses_total_millimes', x.total,
    'editable', not coalesce(p.bought_on <= gestion.fleet_books_through(), false),
    'documents', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'name', f.file_name, 'content_type', f.mime_type)
                                            order by d.created_at, d.id)
                             from core.documents d join core.files f on f.id = d.file_id
                            where d.purchase_id = p.id and d.removed_at is null), '[]'::jsonb),
    'entered_by', jsonb_build_object('id', a.id, 'name', a.full_name),
    'entered_at', to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    from gestion.supplier_purchases p
    join core.accounts a on a.id = p.created_by
   cross join lateral (
     select coalesce(jsonb_agg(jsonb_build_object(
              'id', e.id, 'category', e.category, 'amount_millimes', e.amount_millimes, 'spent_on', to_char(e.spent_on, 'YYYY-MM-DD'),
              'vehicle', case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
              'supplier', e.supplier) order by e.spent_on, e.id), '[]'::jsonb) as items,
            coalesce(sum(e.amount_millimes), 0) as total
       from gestion.supplier_purchase_expenses l
       join gestion.fleet_expenses e on e.id = l.expense_id and e.removed_at is null
       left join core.vehicles v on v.id = e.vehicle_id
      where l.purchase_id = p.id) x
   where p.id = p_id and p.removed_at is null
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
