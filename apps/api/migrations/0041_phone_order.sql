-- GH-221 (P2c): the phone order (BO-04): Agent, Operations or Admin places an order for an existing customer account. DR04, R102, R105, R605.
-- Decisions: the plan of P2 on #221 (lead, 15 Dec 2026), paths/orders.yaml (createOrder) and schemas/order.yaml (OrderCreate.customer_id) of the contract.
--
-- The rows of the order are written the way a customer's own order is written (the RLS already lets the staff roles of core.staff_writes_customers
-- insert an order, its addresses and its recipient for another owner: 0001, 0004). What the app login cannot do, and what this file adds:
-- (1) READ the customer it orders for: the stored role of the caller, the stored account of the customer, its company, its return balance;
-- (2) WRITE the history with the staff member as the actor of the events (record_order_created), and let the same staff member lock the order
--     for the automatic confirmation (assert_order_actor, mode `creator`).
-- Every check reads the STORED role (RV-19), the account row FOR SHARE and first (B1 of #23).

-- ---- (1) phone_order_customer ---------------------------------------------------------------------------------------------------------------
-- The owner reads the memberships of a company (a merchant's orders belong to its company) and the unpaid return fees of one account (R605: the
-- staff member's own rows are not the customer's, and return_balance reads with the caller's rights).
grant select (account_id, company_id) on core.company_members to fastgo_order_writer;
create policy order_writer_select on core.company_members for select to fastgo_order_writer using (true);
grant select (account_id, amount_millimes, settled_at) on core.return_charges to fastgo_order_writer;
create policy order_writer_select on core.return_charges for select to fastgo_order_writer using (true);

-- One answer for an id that is not a customer to order for: unknown, closed (R105), a staff or a driver account, a merchant without company or in more than one
-- (it has nowhere to put the order): null, the API says 404. A caller who is not Agent, Operations or Admin by the STORED role raises 42501 (403).
-- It writes nothing (the order is journaled by journal_phone_order below, R805).
create function core.phone_order_customer(p_customer uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_found record;
  v_company uuid;
  v_balance bigint := 0;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found or v_role not in ('agent', 'operations', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- The customer's row is locked FOR SHARE too: a close (R105) that commits first is seen as closed, one that comes later waits for the order.
  select a.id, a.role, a.phone_e164, a.phone_verified_at into v_found
    from core.accounts a
   where a.id = p_customer and a.status = 'active' and a.kind in ('customer', 'merchant') and a.role in ('individual', 'merchant')
     for share;
  if not found then return null; end if;
  if v_found.role = 'merchant' then
    -- One company only: with two, which one owns the order is not for the function to guess (the answer is the same as for an unknown id).
    if (select count(distinct m.company_id) from core.company_members m where m.account_id = p_customer) <> 1 then return null; end if;
    select m.company_id into v_company from core.company_members m where m.account_id = p_customer limit 1;
  else
    select coalesce(sum(c.amount_millimes), 0)::bigint into v_balance from core.return_charges c where c.account_id = p_customer and c.settled_at is null;
  end if;
  return jsonb_build_object('id', v_found.id, 'role', v_found.role, 'phone', v_found.phone_e164,
                            'phone_verified', v_found.phone_verified_at is not null, 'company_id', v_company,
                            'return_balance_millimes', v_balance);
end $$;

-- ---- (2) the history and the lock of the order that staff created ---------------------------------------------------------------------
-- assert_order_actor of 0028, line for line, except mode `creator`: the creator is still the account that wrote the order, and an Agent, an
-- Operations or an Admin (stored role) may be the creator of an order that is owned by the customer. A customer is the creator of his own order only.
drop function core.assert_order_actor(uuid, text);
create function core.assert_order_actor(p_order uuid, p_mode text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- FOR SHARE (B1 of #23): a close that commits first is seen as closed; a close that comes later waits for this transaction.
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  perform 1 from core.orders o
   where o.id = p_order
     and case p_mode
           when 'cancel' then o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
                              or core.order_mode_allows('cancel', v_role)
           when 'creator' then o.created_by = v_actor and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
                                                          or v_role in ('agent', 'operations', 'admin'))
           when 'confirm' then core.order_mode_allows('confirm', v_role)
           when 'assign' then core.order_mode_allows('assign', v_role)
           when 'incident' then core.order_mode_allows('incident', v_role)
           when 'lost' then core.order_mode_allows('lost', v_role)
           when 'lostValidate' then core.order_mode_allows('lostValidate', v_role)
           else false end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;

-- record_order_created of 0016, line for line, with the same staff roles for the creator of an order of another owner.
drop function core.record_order_created(uuid);
create function core.record_order_created(p_order uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_at timestamptz;
  v_role text;
  v_actor uuid := core.app_user_id();
begin
  -- B1: the account is read FOR SHARE before the order, as everywhere (the account row is always locked first).
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  select o.status, o.created_at into v_status, v_at from core.orders o
   where o.id = p_order and o.created_by = v_actor and v_actor is not null
     and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id() or v_role in ('agent', 'operations', 'admin'));
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  if exists (select 1 from core.status_events e where e.order_id = p_order) then
    raise exception 'order already has a history' using errcode = 'unique_violation';
  end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    values (p_order, 'order', p_order, null, v_status, v_actor, v_at);
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    select p_order, 'parcel', p.id, null, p.status, v_actor, v_at
      from core.parcels p where p.order_id = p_order order by p.id;
end $$;

-- R805: a phone order is journaled: the staff member (stored role), the order, the customer. No phone, no name (RV-18). Same transaction as the order.
create function core.journal_phone_order(p_order uuid, p_customer uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_owner_account uuid;
  v_owner_company uuid;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found or v_role not in ('agent', 'operations', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  select o.owner_account_id, o.owner_company_id into v_owner_account, v_owner_company
    from core.orders o where o.id = p_order and o.created_by = v_actor;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  -- The customer of the journal row is read from the order, not trusted: it is the owning account, or a member of the owning company.
  if not (coalesce(v_owner_account = p_customer, false)
          or (v_owner_company is not null
              and exists (select 1 from core.company_members m where m.company_id = v_owner_company and m.account_id = p_customer))) then
    raise exception 'customer is not the owner of the order' using errcode = 'insufficient_privilege';
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'order.phone_created', 'order', p_order::text, jsonb_build_object('customer_id', p_customer));
end $$;

-- ---- (3) rights and ownership (kept at the end of the file) -----------------------------------------------------------------------------
revoke execute on function core.phone_order_customer(uuid) from public;
revoke execute on function core.assert_order_actor(uuid, text) from public;
revoke execute on function core.record_order_created(uuid) from public;
revoke execute on function core.journal_phone_order(uuid, uuid) from public;
grant execute on function core.phone_order_customer(uuid) to fastgo_app;
grant execute on function core.record_order_created(uuid) to fastgo_app;
grant execute on function core.journal_phone_order(uuid, uuid) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.phone_order_customer(uuid) owner to fastgo_order_writer;
alter function core.assert_order_actor(uuid, text) owner to fastgo_order_writer;
alter function core.record_order_created(uuid) owner to fastgo_order_writer;
alter function core.journal_phone_order(uuid, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
