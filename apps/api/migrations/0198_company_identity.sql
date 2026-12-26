-- WA2 (PRO-01, FIN-01, R602): the tax number and the billing address of a merchant company, written at the sign-up, by the company's admin
-- and by staff (DR13). The invoice copies them at issue (gestion.issue_invoice, gestion.issue_invoice_draft: not changed here), so an invoice
-- already issued keeps the identity it was issued with. The billing address is a row of core.addresses that only companies.billing_address_id
-- points at: the address book, the pickup points and A11 already leave it out.

-- ---- one writer for the company's admin and for staff ------------------------------------------------------------------------------------
grant select (billing_address_id), update (billing_address_id) on core.companies to fastgo_account_writer;
grant select (id, owner_company_id, line, is_pickup_point), insert (id, owner_company_id, line, created_at), delete
  on core.addresses to fastgo_account_writer;
-- ORed with account_writer_update of 0095 (staff): the caller's own company.
create policy account_writer_own_update on core.companies for update to fastgo_account_writer
  using (id = core.app_company_id()) with check (id = core.app_company_id() and status = 'active');
create policy account_writer_select on core.addresses for select to fastgo_account_writer using (owner_company_id is not null);
create policy account_writer_insert on core.addresses for insert to fastgo_account_writer
  with check (owner_company_id = core.app_company_id()
              or (owner_company_id is not null and core.actor_has('agent', 'operations', 'admin')));
create policy account_writer_delete on core.addresses for delete to fastgo_account_writer
  using (not is_pickup_point and (owner_company_id = core.app_company_id()
         or (owner_company_id is not null and core.actor_has('agent', 'operations', 'admin'))));

-- The p_set_* flags say which fields were sent: NULL is a value. Errors as core.update_customer (0095): 42501 not allowed, P0002 no such
-- company, 22023 + detail = a field a private customer does not take, 55000 + hint closed.
-- The audit log cannot be erased and the address may be a person's home: it is named there, never written.
create function core.set_company_identity(p_id uuid, p_set_tax_number boolean, p_tax_number text, p_set_billing_address boolean,
                                          p_billing_address text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  c record;
  v_tax boolean;
  v_address boolean;
  v_new uuid;
begin
  if p_id is null or p_set_tax_number is null or p_set_billing_address is null or p_at is null then
    raise exception 'the company, the flags and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if core.app_company_id() is not null then
    -- a merchant: an admin of this very company, read after the team lock (0076)
    if core.team_actor(true) <> p_id then
      raise exception 'forbidden: not this company' using errcode = 'insufficient_privilege';
    end if;
    v_role := 'merchant';
  else
    select a.role into v_role from core.accounts a
     where a.id = v_actor and a.status = 'active' and a.role in ('agent', 'operations', 'admin') for share;
    if not found then raise exception 'forbidden: not allowed to change a customer' using errcode = 'insufficient_privilege'; end if;
    -- the lock order of core.update_customer: the team lock, then the company
    perform pg_advisory_xact_lock(hashtextextended('team:' || p_id::text, 0));
  end if;

  select k.tax_number, k.status, k.billing_address_id into c from core.companies k where k.id = p_id for update;
  if not found then
    if exists (select 1 from core.accounts a where a.id = p_id and a.role = 'individual') then
      raise exception 'a field of a company' using errcode = 'invalid_parameter_value',
        detail = case when p_set_billing_address then 'billing_address' else 'tax_number' end;
    end if;
    raise exception 'customer not found' using errcode = 'no_data_found';
  end if;
  if c.status <> 'active' then raise exception 'closed' using errcode = '55000', hint = 'closed', detail = 'id'; end if;

  v_tax := p_set_tax_number and p_tax_number is distinct from c.tax_number;
  v_address := p_set_billing_address
    and p_billing_address is distinct from (select a.line from core.addresses a where a.id = c.billing_address_id);
  if not v_tax and not v_address then return; end if;

  if v_address and p_billing_address is not null then
    insert into core.addresses (id, owner_company_id, line, created_at) values (gen_random_uuid(), p_id, p_billing_address, p_at)
      returning id into v_new;
  end if;
  update core.companies
     set tax_number = case when v_tax then p_tax_number else tax_number end,
         billing_address_id = case when v_address then v_new else billing_address_id end,
         updated_at = p_at
   where id = p_id;
  if v_address then
    -- R105: the replaced text is not kept (the invoices have their own copy). A pickup point, or a row that an order or a recipient points at, stays.
    begin
      delete from core.addresses where id = c.billing_address_id and not is_pickup_point;
    exception when foreign_key_violation then null;
    end;
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'customer.updated', 'company', p_id::text,
            case when v_tax then jsonb_build_object('before', jsonb_build_object('tax_number', c.tax_number),
                                                    'after', jsonb_build_object('tax_number', p_tax_number)) else '{}'::jsonb end
            || case when v_address then jsonb_build_object('fields', jsonb_build_array('billing_address')) else '{}'::jsonb end);
end $$;
revoke all on function core.set_company_identity(uuid, boolean, text, boolean, text, timestamptz) from public;
grant execute on function core.set_company_identity(uuid, boolean, text, boolean, text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_account_writer;
alter function core.set_company_identity(uuid, boolean, text, boolean, text, timestamptz) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;

-- ---- the sign-up -------------------------------------------------------------------------------------------------------------------------
-- 0076, line for line, with the two optional values of a merchant.
grant insert (id, owner_company_id, line) on core.addresses to fastgo_public_reader;
create policy definer_insert on core.addresses for insert to fastgo_public_reader with check (owner_company_id is not null);

drop function core.create_account(text, text, text, text, text, text, text);
create function core.create_account(p_role text, p_full_name text, p_phone text, p_email text,
                                    p_password_hash text, p_locale text default 'fr',
                                    p_company_name text default null, p_tax_number text default null,
                                    p_billing_address text default null)
  returns table (new_account_id uuid, new_company_id uuid)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_account uuid := gen_random_uuid();
  v_company uuid;
  v_address uuid;
begin
  if p_role is null or p_role not in ('individual', 'merchant') then
    raise exception 'role % cannot sign up', p_role using errcode = 'insufficient_privilege';
  end if;
  if p_phone is null then
    raise exception 'a phone number is required to sign up' using errcode = 'not_null_violation';
  end if;
  if (p_role = 'merchant') <> (p_company_name is not null) then
    raise exception 'a merchant needs a company name and an individual has none' using errcode = 'check_violation';
  end if;
  if p_role <> 'merchant' and num_nonnulls(p_tax_number, p_billing_address) > 0 then
    raise exception 'an individual has no tax number and no billing address' using errcode = 'check_violation';
  end if;
  insert into core.accounts (id, kind, role, full_name, phone_e164, email, password_hash, locale)
    values (v_account, case when p_role = 'merchant' then 'merchant' else 'customer' end, p_role,
            p_full_name, p_phone, p_email, p_password_hash, p_locale);
  if p_company_name is not null then
    v_company := gen_random_uuid();
    if p_billing_address is not null then v_address := gen_random_uuid(); end if;
    -- one statement: the company and its address point at each other, and the keys are checked at its end
    with company as (
      insert into core.companies (id, legal_name, tax_number, billing_address_id)
        values (v_company, p_company_name, p_tax_number, v_address))
    insert into core.addresses (id, owner_company_id, line)
      select v_address, v_company, p_billing_address where v_address is not null;
    insert into core.company_members (company_id, account_id, role) values (v_company, v_account, 'admin');
  end if;
  return query select v_account, v_company;
end $$;
revoke all on function core.create_account(text, text, text, text, text, text, text, text, text) from public;
grant execute on function core.create_account(text, text, text, text, text, text, text, text, text) to fastgo_app;
grant create on schema core to fastgo_public_reader;
alter function core.create_account(text, text, text, text, text, text, text, text, text) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
