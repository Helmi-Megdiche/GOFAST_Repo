-- BOR8 (BO-10 "suspension motivée", DR13): staff suspend and reopen a customer, a merchant company or the account of a private customer. A
-- suspended customer cannot order (the service and the insert refuse it); `status` stays 'active', so the customer still signs in.
-- * The reason is for staff: the app role reads `suspended_at` only, the reason comes from core.customer_suspension. It is written in the
--   audit log with the change (R805), and cleared from the account when the account is closed (R105).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.companies
  add column suspended_at timestamptz,
  add column suspension_reason text,
  add constraint companies_suspension check ((suspended_at is null) = (suspension_reason is null));
alter table core.accounts
  add column suspended_at timestamptz,
  add column suspension_reason text,
  add constraint accounts_suspension check ((suspended_at is null) = (suspension_reason is null));

-- ---- the app: reads `suspended_at`, updates neither column ------------------------------------------------------------------------------
-- The readonly login reads every column but the hashes (core.protect).
grant select (suspended_at, suspension_reason) on core.accounts to fastgo_readonly;
grant select (suspended_at, suspension_reason) on core.companies to fastgo_readonly;
grant select (suspended_at) on core.accounts to fastgo_app;
-- core.companies had SELECT and UPDATE on the whole table (core.protect): now column by column, without the two new ones but `suspended_at`.
revoke select, update on core.companies from fastgo_app;
grant select (id, legal_name, tax_number, billing_address_id, status, created_at, updated_at, suspended_at),
      update (id, legal_name, tax_number, billing_address_id, status, created_at, updated_at)
  on core.companies to fastgo_app;

-- ---- the owner of the two definers below: the policies of 0034 (individuals) and 0095 (companies) already cover the rows ------------------
grant select (kind, suspended_at, suspension_reason), update (suspended_at, suspension_reason) on core.accounts to fastgo_account_writer;
grant select (suspended_at, suspension_reason), update (suspended_at, suspension_reason) on core.companies to fastgo_account_writer;

-- Errors the API maps (customers/records.repo.ts): 42501 not allowed, P0002 no such record, 55000 + hint closed / alreadySuspended /
-- notSuspended + detail 'id'.
create function core.set_customer_suspension(p_id uuid, p_suspended boolean, p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_company boolean;
  c record;
begin
  select k.role into v_role from core.accounts k
   where k.id = v_actor and k.status = 'active' and k.role in ('agent', 'operations', 'admin') for share;
  if not found then raise exception 'forbidden: not allowed to suspend a customer' using errcode = 'insufficient_privilege'; end if;
  if p_id is null or p_suspended is null or p_reason is null or p_at is null then
    raise exception 'the customer, the change, its reason and the time are required' using errcode = 'null_value_not_allowed';
  end if;

  v_company := exists (select 1 from core.companies k where k.id = p_id);
  if v_company then
    -- the one lock order of the team (0076): the company's team lock first, then the row
    perform pg_advisory_xact_lock(hashtextextended('team:' || p_id::text, 0));
    select k.status, k.suspended_at into c from core.companies k where k.id = p_id for update;
  else
    select k.status, k.suspended_at into c from core.accounts k
     where k.id = p_id and k.role = 'individual' and k.kind = 'customer' for update;
    if not found then raise exception 'customer not found' using errcode = 'no_data_found'; end if;
  end if;
  if c.status <> 'active' then raise exception 'closed' using errcode = '55000', hint = 'closed', detail = 'id'; end if;
  if (c.suspended_at is not null) = p_suspended then
    raise exception 'nothing to change' using errcode = '55000', detail = 'id',
      hint = case when p_suspended then 'alreadySuspended' else 'notSuspended' end;
  end if;

  if v_company then
    update core.companies
       set suspended_at = case when p_suspended then p_at end, suspension_reason = case when p_suspended then p_reason end, updated_at = p_at
     where id = p_id;
  else
    update core.accounts
       set suspended_at = case when p_suspended then p_at end, suspension_reason = case when p_suspended then p_reason end, updated_at = p_at
     where id = p_id;
  end if;

  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, case when p_suspended then 'customer.suspended' else 'customer.reopened' end,
            case when v_company then 'company' else 'account' end, p_id::text,
            jsonb_build_object('before', jsonb_build_object('suspended', not p_suspended),
                               'after', jsonb_build_object('suspended', p_suspended), 'reason', p_reason));
end $$;

-- The suspension of one record, for the roles that read core.customer_records; no row for anyone else.
create function core.customer_suspension(p_id uuid) returns table (suspended_at timestamptz, reason text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if not core.actor_has('management', 'operations', 'agent', 'customer_service', 'accountant', 'admin') then return; end if;
  return query
    select k.suspended_at, k.suspension_reason from core.companies k where k.id = p_id
    union all
    select a.suspended_at, a.suspension_reason from core.accounts a where a.id = p_id and a.role = 'individual' and a.kind = 'customer';
end $$;

revoke all on function core.set_customer_suspension(uuid, boolean, text, timestamptz) from public;
revoke all on function core.customer_suspension(uuid) from public;
grant execute on function core.set_customer_suspension(uuid, boolean, text, timestamptz) to fastgo_app;
grant execute on function core.customer_suspension(uuid) to fastgo_app;
grant create on schema core to fastgo_account_writer;
alter function core.set_customer_suspension(uuid, boolean, text, timestamptz) owner to fastgo_account_writer;
alter function core.customer_suspension(uuid) owner to fastgo_account_writer;

-- ---- the guest order: what a phone has (0034), and whether its light account is suspended -----------------------------------------------
set local role fastgo_account_writer;
drop function core.order_phone_account(text);
create function core.order_phone_account(p_phone text) returns table (state text, return_balance bigint, suspended boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_light boolean;
  v_suspended boolean;
begin
  if p_phone is null then
    raise exception 'a phone is required' using errcode = 'not_null_violation';
  end if;
  select a.id, (a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null),
         a.suspended_at is not null
    into v_id, v_light, v_suspended from core.accounts a where a.phone_e164 = p_phone;
  if not found then
    return query select 'none'::text, 0::bigint, false;
  elsif v_light then
    return query select 'light'::text, core.return_balance(v_id), v_suspended;
  else
    -- nothing is said about a full account
    return query select 'full'::text, 0::bigint, false;
  end if;
end $$;
revoke all on function core.order_phone_account(text) from public;
grant execute on function core.order_phone_account(text) to fastgo_app;
reset role;
revoke create on schema core from fastgo_account_writer;

-- A suspended person may still close the account (R105 erases the identity, the cahier sets no condition): with nothing left to recognize them by,
-- a later order with the same phone is a new customer's (PROVISIONAL, written in the contract).
-- ---- R105: the reason does not outlive the erasure of an account ------------------------------------------------------------------------
create function core.clear_suspension_on_close() returns trigger
  language plpgsql set search_path = pg_catalog, core as $$
begin
  new.suspended_at := null;
  new.suspension_reason := null;
  return new;
end $$;
create trigger accounts_clear_suspension before update on core.accounts
  for each row when (new.status = 'closed') execute function core.clear_suspension_on_close();
