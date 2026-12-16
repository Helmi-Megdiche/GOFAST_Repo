-- GH-221 (P2a): what staff read of the orders and of the customers. BO-03 (search by name in the list), BO-04 and DR12 (the lookup of a customer
-- by phone for the phone order). Decisions: the plan of P2 on #221 (lead, 15 Dec 2026), paths/orders.yaml and paths/customers.yaml of the contract.
--
-- Parts: (1) trigram indexes for the names, (2) the actor of each event of an order (staff), (3) the customer lookup definer, (4) ownership.
-- The extension pg_trgm is created by the server setup, as superuser, next to postgis (infra/servers/db-setup.sql, the test harness): the
-- migrator does not create extensions. The order, recipient and account reads of the staff screens need no new policy: the policies of
-- 0001 and 0004 already let the staff roles read them (staff_reads_orders, staff_reads_customers), and a customer's policies are unchanged.

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_trgm') then
    raise exception 'the extension pg_trgm is missing: run the server setup (infra/servers/db-setup.sql) first';
  end if;
end $$;

-- ---- (1) names: ILIKE '%text%' with 3 characters or more, answered by the index (the API sends no shorter text to the database) --------------
create index orders_sender_name_trgm on core.orders using gin (sender_name public.gin_trgm_ops);
create index recipients_name_trgm on core.recipients using gin (name public.gin_trgm_ops);

-- ---- (2) who made each change of an order (A03 history, BO-03) ----------------------------------------------------------------------------
-- 0007 took `actor_id` away from the app login on purpose: the history of an order is readable for its status and its time only, and the
-- back-office history would come "through a definer". This is that definer. One row per event of the order (system events too: `has_actor`
-- false), with the role, the name and the status of the account that made it. Who may ask (RV-19): the STORED role of the caller, one of the
-- roles of core.staff_reads_orders; anyone else, and an order that does not exist, get no row and no error. A closed account (R105) has no
-- name in the table already (accounts_closed_erased); the status is returned so the API says "closed" too.
grant select (seq, actor_id) on core.status_events to fastgo_order_writer;

create function core.order_event_actors(p_order uuid) returns table (seq bigint, has_actor boolean, actor_role text, actor_name text, actor_status text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = core.app_user_id() and a.status = 'active';
  if not found or v_role not in ('agent', 'operations', 'logistics', 'customer_service', 'admin') then return; end if;
  return query
    select e.seq, e.actor_id is not null, a.role, a.full_name, a.status
      from core.status_events e left join core.accounts a on a.id = e.actor_id
     where e.order_id = p_order and e.subject_type = 'order'
     order by e.occurred_at, e.seq;
end $$;

-- ---- (3) findCustomer ---------------------------------------------------------------------------------------------------------------------
-- The phone order (BO-04): an agent gives the customer's E.164 phone and gets the account to order for. DR04 (Agent, Operations, Admin: the
-- STORED role, RV-19, read FOR SHARE and first, as everywhere); closed accounts (R105), staff and drivers are not customers: they and an unknown
-- phone give the same answer (null, the API says 404). Every call is written to gestion.audit_events in the same transaction, found or not.
-- The audit never holds the phone, only its last four digits (RV-18): the account id is the entity when there is one.
grant select (kind, role, full_name, phone_e164, phone_verified_at) on core.accounts to fastgo_order_writer;

create function core.find_customer(p_phone text) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_found record;
  v_result jsonb;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found or v_role not in ('agent', 'operations', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  select a.id, a.kind, a.full_name, a.phone_verified_at into v_found
    from core.accounts a
   where a.phone_e164 = p_phone and a.status = 'active' and a.kind in ('customer', 'merchant') and a.role in ('individual', 'merchant');
  if found then
    v_result := jsonb_build_object('id', v_found.id, 'kind', v_found.kind, 'name', coalesce(v_found.full_name, ''),
                                   'phone_verified', v_found.phone_verified_at is not null);
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'customerLookup', 'customer', v_found.id::text,
            jsonb_build_object('found', v_found.id is not null, 'phone_tail', right(coalesce(p_phone, ''), 4)));
  return v_result;
end $$;

-- ---- (4) rights and ownership (kept at the end of the file) ------------------------------------------------------------------------------
revoke execute on function core.find_customer(text) from public;
revoke execute on function core.order_event_actors(uuid) from public;
grant execute on function core.find_customer(text) to fastgo_app;
grant execute on function core.order_event_actors(uuid) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.find_customer(text) owner to fastgo_order_writer;
alter function core.order_event_actors(uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
