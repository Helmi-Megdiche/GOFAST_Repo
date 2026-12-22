-- BOR7 (BO-10, DR12, DR13, PRO-01; numbered 0095: 0094 is the failed pickups (BOR5)): the customers as the back-office reads and writes them.
--
-- * A record is a merchant company, or the account of a private customer. A closed private customer is read by id only (its identity is erased).
-- * The reads are definers owned by fastgo_invoice_writer: management and accountant read no order by RLS, and the figures come from the orders, the
--   contracts and the balances. The money is NULLED HERE for agent and customer_service (DR02, DR14), not only by the API.
-- * The writes, and the read of the one person behind a record (it needs to know whether a password is set), are definers owned by
--   fastgo_account_writer. A writer reads the actor's STORED role (RV-19).
-- * R102, EX12: staff correct a person's contact only until the person uses the account. R805: a person's name, phone and e-mail never enter the
--   audit log, which cannot be erased (R105).
-- * A light account that its person takes over (sign-up, Google sign-up or join, a guest order) has its phone proved at that moment: a staff-made
--   one never had it, so the four definers now record it. R209: the guest order also answers whether it was proved BEFORE.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what the readers may read (only the missing columns: the policies of 0063 already give every row) ------------------------------------
grant select (kind, created_at, phone_e164) on core.accounts to fastgo_invoice_writer;
grant select (created_at) on core.companies to fastgo_invoice_writer;
grant select (removed_at) on core.company_members to fastgo_invoice_writer;
grant select (account_id, settled_at) on core.return_charges to fastgo_invoice_writer;
grant execute on function core.return_balance(uuid) to fastgo_invoice_writer;

-- ---- the reads -------------------------------------------------------------------------------------------------------------------------
-- "Avec impayé", the ONE definition (the filter, the count and the credit state): a monthly invoice of an active company unpaid after its due_on
-- (R211), or an unpaid return fee of a private customer (R605). Called by the two definers below only.
create function core.customer_overdue(p_kind text, p_id uuid, p_at timestamptz) returns boolean
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select case when p_kind = 'merchant' then
           exists (select 1 from core.companies c where c.id = p_id and c.status = 'active')
           and exists (select 1 from gestion.invoices v where v.company_id = p_id and v.period is not null and v.due_millimes > 0
                        and v.due_on < (p_at at time zone 'Africa/Tunis')::date)
         -- the open charge is the cheap test; the balance decides (a fee whose invoice a credit note cleared is not owed)
         else exists (select 1 from core.return_charges r where r.account_id = p_id and r.settled_at is null) and core.return_balance(p_id) > 0
         end
$$;

-- The candidates of customer_overdue, from the open debts (few rows, both indexed) and not from every customer. Never an answer by itself.
create function core.customer_owing() returns table (kind text, id uuid)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select distinct 'merchant'::text, v.company_id from gestion.invoices v where v.company_id is not null and v.period is not null and v.due_millimes > 0
  union all
  select distinct 'individual'::text, r.account_id from core.return_charges r where r.account_id is not null and r.settled_at is null
$$;

-- p_id: that one record, a closed private customer included. Otherwise a page by (name, id) of the records that match; p_name and p_tax are LIKE
-- patterns the API has escaped, p_phone an exact number. The figures are computed for the rows of the page only. p_near_percent: the share of the
-- limit from which a company is "near" it. No row for a role outside DR12.
create function core.customer_records(p_id uuid, p_view text, p_name text, p_tax text, p_phone text, p_after_name text, p_after_id uuid,
                                      p_limit integer, p_at timestamptz, p_near_percent integer)
  returns table (id uuid, kind text, name text, status text, tax_number text, created_at timestamptz, orders_30d integer, returned_30d integer,
                 revenue_30d_millimes bigint, has_contract boolean, contract_to_approve boolean, outstanding_millimes bigint,
                 credit_limit_millimes bigint, credit_state text)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
#variable_conflict use_column
declare
  v_finance boolean;
begin
  if p_at is null or p_limit is null or p_near_percent is null then
    raise exception 'p_at, p_limit and p_near_percent are required' using errcode = 'null_value_not_allowed';
  end if;
  if not core.actor_has('management', 'operations', 'agent', 'customer_service', 'accountant', 'admin') then return; end if;
  v_finance := core.actor_has('management', 'operations', 'accountant', 'admin');
  if p_view in ('overdue', 'to_approve') and not v_finance then
    raise exception 'forbidden: a finance view' using errcode = 'insufficient_privilege';
  end if;
  return query
    with page as (
      select r.id, r.kind, r.name, r.status, r.tax_number, r.created_at
        from (select c.id, 'merchant'::text as kind, c.legal_name as name, c.status, c.tax_number, c.created_at, null::text as phone
                from core.companies c
              union all
              select a.id, 'individual'::text, a.full_name, a.status, null::text, a.created_at, a.phone_e164
                from core.accounts a
               where a.kind = 'customer' and a.role = 'individual' and (a.status = 'active' or p_id is not null)) r
       where (p_id is null or r.id = p_id)
         and (p_view is null
              or (p_view in ('merchant', 'individual') and r.kind = p_view)
              -- CASE: the definition is asked for the few candidates only, never for every account
              or (p_view = 'overdue' and case when r.id in (select o.id from core.customer_owing() o)
                                              then core.customer_overdue(r.kind, r.id, p_at) else false end)
              or (p_view = 'to_approve' and r.kind = 'merchant' and r.status = 'active'
                  and exists (select 1 from core.contracts k where k.company_id = r.id and k.status = 'draft')))
         and ((p_name is null and p_tax is null and p_phone is null)
              or r.name ilike p_name
              or r.tax_number ilike p_tax
              or r.phone = p_phone
              or (r.kind = 'merchant' and exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                                                   where m.company_id = r.id and m.removed_at is null and a.phone_e164 = p_phone)))
         and (p_after_id is null or (coalesce(r.name, ''), r.id) > (p_after_name, p_after_id))
       order by coalesce(r.name, ''), r.id
       limit p_limit)
    select p.id, p.kind, p.name, p.status, p.tax_number, p.created_at, o.orders, o.returned,
           case when v_finance then o.revenue end,
           case when v_finance then f.approved end,
           case when v_finance then f.draft end,
           case when v_finance then f.outstanding end,
           case when v_finance then f.credit_limit end,
           case when v_finance then
             case when core.customer_overdue(p.kind, p.id, p_at) then 'overdue'
                  when f.outstanding >= f.credit_limit then 'limit_reached'
                  -- numeric: a very large ceiling times 100 must not overflow
                  when f.outstanding::numeric * 100 >= f.credit_limit::numeric * p_near_percent then 'near_limit'
                  else 'ok' end
           end
      from page p
     cross join lateral (
       select count(*)::integer as orders, (count(*) filter (where x.status = 'returned'))::integer as returned,
              coalesce(sum(x.total_millimes) filter (where x.status <> 'canceled'), 0)::bigint as revenue
         from core.orders x
        where (case when p.kind = 'merchant' then x.owner_company_id = p.id else x.owner_account_id = p.id end)
          and x.created_at > p_at - interval '30 days') o
     cross join lateral (
       select p.kind = 'merchant' and exists (select 1 from core.contracts k where k.company_id = p.id and k.status = 'approved') as approved,
              p.kind = 'merchant' and p.status = 'active'
                and exists (select 1 from core.contracts k where k.company_id = p.id and k.status = 'draft') as draft,
              -- core.credit_balance has no row for a closed company: both NULL, and the state is 'ok'.
              case when p.kind = 'merchant'
                   then (select b.open_orders_millimes + b.unbilled_millimes + b.invoiced_due_millimes from core.credit_balance(p.id, p_at) b)
                   else core.return_balance(p.id) end as outstanding,
              case when p.kind = 'merchant' then (select b.credit_limit_millimes from core.credit_balance(p.id, p_at) b) end as credit_limit) f
     order by coalesce(p.name, ''), p.id;
end $$;

-- The numbers on the chips of A10, over every record. No row for a role outside DR02 and DR14.
create function core.customer_record_counts(p_at timestamptz) returns table (overdue integer, to_approve integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if not core.actor_has('management', 'operations', 'accountant', 'admin') then return; end if;
  return query select
    (select count(*) from core.customer_owing() o
      where core.customer_overdue(o.kind, o.id, p_at)
        and (o.kind = 'merchant' or exists (select 1 from core.accounts a where a.id = o.id and a.role = 'individual' and a.status = 'active')))::integer,
    (select count(*) from core.companies c
      where c.status = 'active' and exists (select 1 from core.contracts k where k.company_id = c.id and k.status = 'draft'))::integer;
end $$;

-- ---- the person of a record --------------------------------------------------------------------------------------------------------------
-- The private customer, or the first admin of the company. Whether a password or a Google identity is set is answered, never the values.
create function core.customer_person(p_id uuid)
  returns table (account_id uuid, phone text, phone_verified boolean, email text, contact_locked boolean, email_locked boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if not core.actor_has('management', 'operations', 'agent', 'customer_service', 'accountant', 'admin') then return; end if;
  return query
    select a.id, a.phone_e164, a.phone_verified_at is not null, a.email,
           a.phone_verified_at is not null or a.password_hash is not null or a.google_sub is not null,
           a.password_hash is not null or a.google_sub is not null
      from core.accounts a
     where a.id = coalesce(
             (select m.account_id from core.company_members m join core.accounts k on k.id = m.account_id
               where m.company_id = p_id and m.role = 'admin' and m.removed_at is null and k.status = 'active'
               order by m.created_at, m.account_id limit 1),
             (select k.id from core.accounts k where k.id = p_id and k.role = 'individual'));
end $$;

-- ---- what the writers may touch ----------------------------------------------------------------------------------------------------------
grant select (id, legal_name, tax_number, status) on core.companies to fastgo_account_writer;
grant insert (id, legal_name, tax_number) on core.companies to fastgo_account_writer;
grant update (legal_name, tax_number, updated_at) on core.companies to fastgo_account_writer;
create policy account_writer_select on core.companies for select to fastgo_account_writer using (true);
create policy account_writer_insert on core.companies for insert to fastgo_account_writer
  with check (status = 'active' and core.actor_has('agent', 'operations', 'admin'));
create policy account_writer_update on core.companies for update to fastgo_account_writer
  using (core.actor_has('agent', 'operations', 'admin')) with check (status = 'active');

-- ORed with account_writer_update of 0034 (individuals only): a merchant's person who has never set a password or a Google identity.
create policy staff_customer_update on core.accounts for update to fastgo_account_writer
  using (kind = 'merchant' and role = 'merchant' and core.actor_has('agent', 'operations', 'admin'))
  with check (kind = 'merchant' and role = 'merchant' and status = 'active' and password_hash is null and google_sub is null
              and core.actor_has('agent', 'operations', 'admin'));

-- The unsent SMS codes of a phone that is being corrected, while the account still holds it and nobody has proved it (as 0076 for an invite).
create policy staff_customer_outbox_select on core.outbox for select to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null and core.actor_has('agent', 'operations', 'admin') and exists (
    select 1 from core.accounts a where a.phone_e164 = payload ->> 'phone' and a.password_hash is null and a.phone_verified_at is null));
create policy staff_customer_outbox_lock on core.outbox for update to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null and core.actor_has('agent', 'operations', 'admin')) with check (false);
create policy staff_customer_outbox_delete on core.outbox for delete to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null and core.actor_has('agent', 'operations', 'admin') and exists (
    select 1 from core.accounts a where a.phone_e164 = payload ->> 'phone' and a.password_hash is null and a.phone_verified_at is null));

grant insert (actor_id, actor_role, action, entity, entity_id, details) on gestion.audit_events to fastgo_account_writer;
create policy audit_insert_account_writer on gestion.audit_events for insert to fastgo_account_writer with check (true);

-- ---- the writes --------------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/customers/records.repo.ts): 42501 not allowed, P0002 no such record, 22023 + detail = a field the record does
-- not take, 55000 + hint closed / noContact / accountActive + detail = the field, 23505 the phone or the e-mail is taken (R101).

create function core.create_customer(p_kind text, p_name text, p_contact_name text, p_phone text, p_email text, p_tax_number text,
                                     p_locale text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_account uuid;
  v_company uuid;
begin
  select a.role into v_role from core.accounts a
   where a.id = v_actor and a.status = 'active' and a.role in ('agent', 'operations', 'admin') for share;
  if not found then raise exception 'forbidden: not allowed to create a customer' using errcode = 'insufficient_privilege'; end if;
  if p_kind is null or p_kind not in ('individual', 'merchant') or p_name is null or p_phone is null or p_locale is null or p_at is null
     or (p_kind = 'merchant') <> (p_contact_name is not null) or (p_kind = 'individual' and p_tax_number is not null) then
    raise exception 'kind, name, phone, locale and time are required, and a contact name for a merchant only'
      using errcode = 'invalid_parameter_value';
  end if;
  if p_kind = 'individual' then
    insert into core.accounts (kind, role, full_name, phone_e164, email, locale)
      values ('customer', 'individual', p_name, p_phone, p_email, p_locale) returning id into v_account;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'customer.created', 'account', v_account::text,
              jsonb_build_object('fields', to_jsonb(array_remove(array['name', 'phone', case when p_email is not null then 'email' end], null))));
    return v_account;
  end if;
  v_company := gen_random_uuid();
  insert into core.companies (id, legal_name, tax_number) values (v_company, p_name, p_tax_number);
  insert into core.accounts (kind, role, full_name, phone_e164, email, locale)
    values ('merchant', 'merchant', p_contact_name, p_phone, p_email, p_locale) returning id into v_account;
  insert into core.company_members (company_id, account_id, role, created_at) values (v_company, v_account, 'admin', p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'customer.created', 'company', v_company::text,
            jsonb_build_object('after', jsonb_build_object('name', p_name, 'tax_number', p_tax_number),
              'fields', to_jsonb(array_remove(array['contact_name', 'phone', case when p_email is not null then 'email' end], null))));
  return v_company;
end $$;

-- The p_set_* flags say which fields were sent: NULL is a value for the tax number and the e-mail.
create function core.update_customer(p_id uuid, p_set_name boolean, p_name text, p_set_contact_name boolean, p_contact_name text,
                                     p_set_tax_number boolean, p_tax_number text, p_set_phone boolean, p_phone text,
                                     p_set_email boolean, p_email text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_company boolean;
  c record;
  a record;
  v_person uuid;
  v_name boolean := false;       -- the company's name
  v_tax boolean := false;
  v_full_name text;              -- the person's new name, when it changes
  v_rename boolean := false;
  v_phone boolean := false;
  v_email boolean := false;
  v_details jsonb := '{}'::jsonb;
  v_fields text[];
begin
  select k.role into v_role from core.accounts k
   where k.id = v_actor and k.status = 'active' and k.role in ('agent', 'operations', 'admin') for share;
  if not found then raise exception 'forbidden: not allowed to change a customer' using errcode = 'insufficient_privilege'; end if;
  if p_at is null or p_set_name is null or p_set_contact_name is null or p_set_tax_number is null or p_set_phone is null
     or p_set_email is null or (p_set_name and p_name is null) or (p_set_contact_name and p_contact_name is null)
     or (p_set_phone and p_phone is null) then
    raise exception 'the flags, the time and the value of a name or phone sent are required' using errcode = 'null_value_not_allowed';
  end if;

  v_company := exists (select 1 from core.companies k where k.id = p_id);
  if v_company then
    -- the one lock order of the team (0076): the company's team lock first, then the account row
    perform pg_advisory_xact_lock(hashtextextended('team:' || p_id::text, 0));
    select k.legal_name, k.tax_number, k.status into c from core.companies k where k.id = p_id for update;
    if c.status <> 'active' then raise exception 'closed' using errcode = '55000', hint = 'closed', detail = 'id'; end if;
    if p_set_contact_name or p_set_phone or p_set_email then
      select m.account_id into v_person from core.company_members m join core.accounts k on k.id = m.account_id
       where m.company_id = p_id and m.role = 'admin' and m.removed_at is null and k.status = 'active'
       order by m.created_at, m.account_id limit 1;
      if not found then
        raise exception 'no admin' using errcode = '55000', hint = 'noContact',
          detail = case when p_set_phone then 'phone' when p_set_email then 'email' else 'contact_name' end;
      end if;
    end if;
  else
    v_person := p_id;
  end if;

  -- locked before judging whether it is closed or used (a sign-up or a password reset at the same moment)
  if v_person is not null then
    select k.status, k.full_name, k.phone_e164, k.email, k.phone_verified_at is not null as verified,
           k.password_hash is not null or k.google_sub is not null as signs_in into a
      from core.accounts k where k.id = v_person and (v_company or k.role = 'individual') for update;
    if not found then raise exception 'customer not found' using errcode = 'no_data_found'; end if;
    if not v_company and (p_set_contact_name or p_set_tax_number) then
      raise exception 'a field of a company' using errcode = 'invalid_parameter_value',
        detail = case when p_set_contact_name then 'contact_name' else 'tax_number' end;
    end if;
    if a.status <> 'active' then
      raise exception 'closed' using errcode = '55000', hint = 'closed', detail = 'id';
    end if;
    if v_company then
      v_rename := p_set_contact_name and p_contact_name is distinct from a.full_name;
      v_full_name := p_contact_name;
    else
      v_rename := p_set_name and p_name is distinct from a.full_name;
      v_full_name := p_name;
    end if;
    v_phone := p_set_phone and p_phone is distinct from a.phone_e164;
    v_email := p_set_email and p_email is distinct from a.email;
    -- R102, EX12: the contact is the person's once the account is used
    if (a.verified or a.signs_in) and (v_phone or (v_company and v_rename)) then
      raise exception 'in use' using errcode = '55000', hint = 'accountActive',
        detail = case when v_phone then 'phone' else 'contact_name' end;
    end if;
    if a.signs_in and v_email then raise exception 'in use' using errcode = '55000', hint = 'accountActive', detail = 'email'; end if;
  end if;

  if v_company then
    v_name := p_set_name and p_name is distinct from c.legal_name;
    v_tax := p_set_tax_number and p_tax_number is distinct from c.tax_number;
    if v_name or v_tax then
      update core.companies
         set legal_name = case when v_name then p_name else legal_name end,
             tax_number = case when v_tax then p_tax_number else tax_number end,
             updated_at = p_at
       where id = p_id;
      v_details := jsonb_build_object(
        'before', case when v_name then jsonb_build_object('name', c.legal_name) else '{}'::jsonb end
                  || case when v_tax then jsonb_build_object('tax_number', c.tax_number) else '{}'::jsonb end,
        'after', case when v_name then jsonb_build_object('name', p_name) else '{}'::jsonb end
                 || case when v_tax then jsonb_build_object('tax_number', p_tax_number) else '{}'::jsonb end);
    end if;
  end if;

  v_fields := array_remove(array[case when v_rename then case when v_company then 'contact_name' else 'name' end end,
                                 case when v_phone then 'phone' end, case when v_email then 'email' end], null);
  if v_rename or v_phone or v_email then
    if v_phone then
      -- before the phone changes (the policy reads the account that holds it); a row the worker holds is skipped
      delete from core.outbox where id in (
        select ob.id from core.outbox ob
         where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = a.phone_e164
           for update skip locked);
    end if;
    update core.accounts
       set full_name = case when v_rename then v_full_name else full_name end,
           phone_e164 = case when v_phone then p_phone else phone_e164 end,
           email = case when v_email then p_email else email end,
           updated_at = p_at
     where id = v_person;
    v_details := v_details || jsonb_build_object('fields', to_jsonb(v_fields));
  end if;

  if v_details <> '{}'::jsonb then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'customer.updated', case when v_company then 'company' else 'account' end, p_id::text, v_details);
  end if;
end $$;

-- ---- a light account that its person takes over has its phone proved ----------------------------------------------------------------------
-- 0034 and 0042, line for line, but phone_verified_at (and `verified_before` of the guest order). They belong to fastgo_account_writer, so it replaces them as itself.
grant create on schema core to fastgo_account_writer;
set local role fastgo_account_writer;

create or replace function core.claim_light_account(p_phone text, p_name text, p_email text, p_hash text, p_locale text, p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_id uuid;
begin
  if p_hash is null then
    raise exception 'a password hash is required' using errcode = 'not_null_violation';
  end if;
  update core.accounts
     set password_hash = p_hash, full_name = p_name, email = coalesce(p_email, email), locale = coalesce(p_locale, locale), updated_at = p_at,
         phone_verified_at = coalesce(phone_verified_at, p_at),
         sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
   where phone_e164 = p_phone and role = 'individual' and status = 'active' and password_hash is null and google_sub is null
  returning id into v_id;
  return v_id;
end $$;

create or replace function core.claim_light_account_google(p_phone text, p_name text, p_email text, p_sub text, p_locale text,
                                                           p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_id uuid;
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, e-mail, identity and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts
     set full_name = nullif(btrim(p_name), ''), email = p_email, google_sub = p_sub, locale = coalesce(p_locale, locale),
         terms_accepted_at = p_at, updated_at = p_at, phone_verified_at = coalesce(phone_verified_at, p_at),
         sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
   where phone_e164 = p_phone and role = 'individual' and status = 'active' and password_hash is null and google_sub is null
  returning id into v_id;
  return v_id;
end $$;

-- verified_before (R209): the phone was proved before THIS order, read under the row lock. An order never confirms itself with its own proof, and
-- an account that staff made was never proved.
drop function core.light_account_for_order(text, text, text, timestamptz);
create function core.light_account_for_order(p_phone text, p_name text, p_locale text, p_at timestamptz)
  returns table (id uuid, created boolean, verified_before boolean)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_light boolean;
  v_before boolean;
begin
  if p_phone is null or p_at is null then
    raise exception 'a phone and a time are required' using errcode = 'not_null_violation';
  end if;
  for i in 1..2 loop
    select a.id as aid, (a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null),
           a.phone_verified_at is not null
      into v_id, v_light, v_before from core.accounts a where a.phone_e164 = p_phone for update;
    if found then
      if not v_light then
        raise exception 'accountExists' using errcode = 'unique_violation', constraint = 'accounts_phone_full';
      end if;
      -- the code of this order proved the phone (an account staff made never had)
      update core.accounts a set phone_verified_at = p_at, updated_at = p_at where a.id = v_id and a.phone_verified_at is null;
      return query select v_id, false, v_before;
      return;
    end if;
    begin
      insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, locale)
        values ('customer', 'individual', p_name, p_phone, p_at, coalesce(p_locale, 'fr'))
        returning core.accounts.id into v_id;
      return query select v_id, true, false;
      return;
    exception when unique_violation then
      -- another call created it between the read and the insert: read it again (once)
      null;
    end;
  end loop;
  raise exception 'light account race not settled' using errcode = 'serialization_failure';
end $$;

revoke all on function core.light_account_for_order(text, text, text, timestamptz) from public;
grant execute on function core.light_account_for_order(text, text, text, timestamptz) to fastgo_app;

reset role;
revoke create on schema core from fastgo_account_writer;

-- 0042 (owner fastgo_public_reader), line for line, but the phone: the join is made after the SMS code of `googleLink`, which proves p_phone. Staff
-- may correct the phone of an unproved account in between: the join is then refused, never made with a number nobody proved (R102).
grant create on schema core to fastgo_public_reader;
set local role fastgo_public_reader;
drop function core.link_google(uuid, text, text, timestamptz);
create function core.link_google(p_account uuid, p_phone text, p_sub text, p_email text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, sub, e-mail and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts set google_sub = p_sub, updated_at = p_at, phone_verified_at = coalesce(phone_verified_at, p_at)
   where id = p_account and phone_e164 = p_phone and google_sub is null and status = 'active' and role in ('individual', 'merchant')
     and email is not null and lower(email) = lower(p_email);
  if not found then
    raise exception 'this account cannot be joined to a Google identity' using errcode = 'check_violation';
  end if;
end $$;
revoke all on function core.link_google(uuid, text, text, text, timestamptz) from public;
grant execute on function core.link_google(uuid, text, text, text, timestamptz) to fastgo_app;
reset role;
revoke create on schema core from fastgo_public_reader;

-- ---- rights and ownership (at the end of the file) ---------------------------------------------------------------------------------------
revoke execute on function core.customer_overdue(text, uuid, timestamptz) from public;
grant execute on function core.customer_overdue(text, uuid, timestamptz) to fastgo_invoice_writer;
revoke execute on function core.customer_owing() from public;
grant execute on function core.customer_owing() to fastgo_invoice_writer;
revoke execute on function core.customer_records(uuid, text, text, text, text, text, uuid, integer, timestamptz, integer) from public;
revoke execute on function core.customer_record_counts(timestamptz) from public;
revoke execute on function core.customer_person(uuid) from public;
revoke execute on function core.create_customer(text, text, text, text, text, text, text, timestamptz) from public;
revoke execute on function core.update_customer(uuid, boolean, text, boolean, text, boolean, text, boolean, text, boolean, text, timestamptz)
  from public;
grant execute on function core.customer_records(uuid, text, text, text, text, text, uuid, integer, timestamptz, integer) to fastgo_app;
grant execute on function core.customer_record_counts(timestamptz) to fastgo_app;
grant execute on function core.customer_person(uuid) to fastgo_app;
grant execute on function core.create_customer(text, text, text, text, text, text, text, timestamptz) to fastgo_app;
grant execute on function core.update_customer(uuid, boolean, text, boolean, text, boolean, text, boolean, text, boolean, text, timestamptz)
  to fastgo_app;

grant create on schema core to fastgo_invoice_writer, fastgo_account_writer;
alter function core.customer_records(uuid, text, text, text, text, text, uuid, integer, timestamptz, integer) owner to fastgo_invoice_writer;
alter function core.customer_record_counts(timestamptz) owner to fastgo_invoice_writer;
alter function core.customer_person(uuid) owner to fastgo_account_writer;
alter function core.create_customer(text, text, text, text, text, text, text, timestamptz) owner to fastgo_account_writer;
alter function core.update_customer(uuid, boolean, text, boolean, text, boolean, text, boolean, text, boolean, text, timestamptz)
  owner to fastgo_account_writer;
revoke create on schema core from fastgo_invoice_writer, fastgo_account_writer;
