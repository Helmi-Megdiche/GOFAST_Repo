-- GH-23 (R105): closing an account. One SECURITY DEFINER function, core.close_account(), erases the identity of the signed-in person
-- and closes the account, in one transaction. Decisions (PLAN-PR-23-close.md, review 7259305442, Helmi 29 Nov):
--   Q1  only active orders block; nothing is erased from a delivered order, except its delivery instructions (Q3).
--   Q2  a merchant member closes only themself: the company and its rows stay; only the active orders THAT MEMBER created block.
--   B1  the account row is always locked first: close_account takes it FOR UPDATE, every writer of the account reads the status FOR SHARE
--       in its own write transaction (the writers are changed in the API; the two definers below here).
--   B2  close_account takes NO parameter: it reads core.app_user_id() and the stored role and status. The eraser's policies (SELECT, UPDATE,
--       DELETE alike) are limited to rows of core.app_user_id(), so a wrong WHERE cannot reach another person.
--   RV-23  a column that becomes nullable gets a CHECK that says what NULL means (erased_at).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- RV-23: what an erased row looks like ---------------------------------------------------------------------------------

-- No application grant on erased_at: only core.close_account() writes it.
alter table core.addresses add column erased_at timestamptz;
alter table core.addresses alter column line drop not null;
alter table core.addresses
  add constraint addresses_erased_line check ((erased_at is null) = (line is not null)),
  add constraint addresses_erased_archived check (erased_at is null or archived_at is not null);

alter table core.recipients add column erased_at timestamptz;
alter table core.recipients alter column name drop not null, alter column phone_e164 drop not null;
alter table core.recipients
  add constraint recipients_erased_name check ((erased_at is null) = (name is not null)),
  add constraint recipients_erased_phone check ((erased_at is null) = (phone_e164 is not null)),
  add constraint recipients_erased_archived check (erased_at is null or archived_at is not null);

-- The app may INSERT only the columns it sets today; the table-level INSERT of 0001 would let it write erased_at (a row that looks erased).
revoke insert on core.addresses, core.recipients from fastgo_app;
grant insert (owner_account_id, owner_company_id, label, line, landmark, location, zone_id, is_pickup_point, archived_at, created_at)
  on core.addresses to fastgo_app;
grant insert (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at, created_at)
  on core.recipients to fastgo_app;
grant select (erased_at) on core.addresses, core.recipients to fastgo_readonly;

-- A closed account holds no identity. (The phone regex of 0001 passes NULL on purpose.)
-- "closed" always means identity erased. Staff and driver offboarding will get their own status, never this one.
alter table core.accounts
  add constraint accounts_closed_erased check (status <> 'closed' or (
    full_name is null and phone_e164 is null and email is null and google_sub is null
    and password_hash is null and phone_verified_at is null));

-- ---- idempotency_keys: tied to the caller for the eraser (B2) ---------------------------------------------------------------
-- PROVISIONAL (ruled by the supervisor): a merchant's keys are scoped by the company id (idempotency.ts), so a member's keys cannot be found
-- alone and are not deleted here; the worker purges every key within 24 h (R202).
-- The table had no row-level security (0002: the rows belong to no person). Now that the eraser deletes from it, the delete must be tied
-- to its caller. RLS is enabled but NOT forced: the owner (migrator) is unaffected; the app and the worker keep the access of 0002 through
-- a policy that says so.
alter table core.idempotency_keys enable row level security;
create policy keys_app on core.idempotency_keys for all to fastgo_app using (true) with check (true);
create policy keys_worker on core.idempotency_keys for all to fastgo_worker using (true) with check (true);

-- ---- B1: the two definers that read the status of the account FOR SHARE -----------------------------------------------------
-- A row lock needs the UPDATE privilege on one column of the table, and the UPDATE policy for the row. fastgo_order_writer gets neither
-- a real column nor a real policy: `updated_at` only, and a policy whose WITH CHECK is false, so it can lock the account but never change it.
grant update (updated_at) on core.accounts to fastgo_order_writer;
create policy order_writer_lock on core.accounts for update to fastgo_order_writer using (true) with check (false);

-- The functions are owned by fastgo_order_writer, which the migrator may only SET to: CREATE OR REPLACE is refused, so drop and create
-- (the owner of the schema may drop) and give the rights back as 0011 and 0012 did.
drop function core.assert_order_actor(uuid, text);
create function core.assert_order_actor(p_order uuid, p_mode text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- FOR SHARE (B1): a close that commits first is seen as closed; a close that comes later waits for this transaction.
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  perform 1 from core.orders o
   where o.id = p_order
     and case p_mode
           when 'cancel' then o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
                              or v_role in ('agent', 'operations', 'logistics', 'admin')
           when 'confirm' then v_role in ('agent', 'operations', 'admin')
           when 'creator' then o.created_by = v_actor and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id())
           else false end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;

drop function core.record_order_created(uuid);
create function core.record_order_created(p_order uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_at timestamptz;
  v_actor uuid := core.app_user_id();
begin
  -- B1: the account is read FOR SHARE before the order, as everywhere (the account row is always locked first).
  perform 1 from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  select o.status, o.created_at into v_status, v_at from core.orders o
   where o.id = p_order and o.created_by = v_actor and v_actor is not null
     and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id());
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

-- ---- fastgo_account_eraser: owner of close_account --------------------------------------------------------------------------
-- Rights on the columns it changes, and policies that read only core.app_user_id() (B2). Nothing here is reachable from the app: the app
-- may only EXECUTE the function.

grant usage on schema core to fastgo_account_eraser;

grant select (id, role, status, phone_e164) on core.accounts to fastgo_account_eraser;
grant update (full_name, phone_e164, email, google_sub, password_hash, phone_verified_at, status, closed_at, sessions_valid_from, updated_at)
  on core.accounts to fastgo_account_eraser;
create policy eraser_select on core.accounts for select to fastgo_account_eraser using (id = core.app_user_id());
create policy eraser_update on core.accounts for update to fastgo_account_eraser
  using (id = core.app_user_id()) with check (id = core.app_user_id());

-- Orders: read to find the active ones and the rows an order uses; the delivery instructions of the person's own orders are blanked (Q3).
grant select (id, status, created_by, owner_account_id, pickup_address_id, recipient_id, delivery_instructions) on core.orders to fastgo_account_eraser;
grant update (delivery_instructions) on core.orders to fastgo_account_eraser;
create policy eraser_select on core.orders for select to fastgo_account_eraser
  using (owner_account_id = core.app_user_id() or created_by = core.app_user_id());
create policy eraser_update on core.orders for update to fastgo_account_eraser
  using (owner_account_id = core.app_user_id()) with check (owner_account_id = core.app_user_id());

grant select (id, owner_account_id, archived_at, erased_at) on core.addresses to fastgo_account_eraser;
grant update (label, line, landmark, location, archived_at, erased_at) on core.addresses to fastgo_account_eraser;
create policy eraser_select on core.addresses for select to fastgo_account_eraser using (owner_account_id = core.app_user_id());
create policy eraser_update on core.addresses for update to fastgo_account_eraser
  using (owner_account_id = core.app_user_id()) with check (owner_account_id = core.app_user_id());

grant select (id, owner_account_id, address_id, archived_at, erased_at) on core.recipients to fastgo_account_eraser;
grant update (name, phone_e164, archived_at, erased_at) on core.recipients to fastgo_account_eraser;
create policy eraser_select on core.recipients for select to fastgo_account_eraser using (owner_account_id = core.app_user_id());
create policy eraser_update on core.recipients for update to fastgo_account_eraser
  using (owner_account_id = core.app_user_id()) with check (owner_account_id = core.app_user_id());

-- S3 outbox: only the pending SMS codes sent to the account's own phone. The delete runs before the phone is nulled, in the same function.
-- UPDATE (attempts) is only there so that the delete can say FOR UPDATE SKIP LOCKED: a row the worker is sending is left alone (one SMS in
-- flight is accepted; waiting would hold the account lock during a call to the SMS provider).
grant select (id, topic, payload, processed_at) on core.outbox to fastgo_account_eraser;
grant update (attempts) on core.outbox to fastgo_account_eraser;
grant delete on core.outbox to fastgo_account_eraser;
create policy eraser_select on core.outbox for select to fastgo_account_eraser
  using (topic = 'sms.code' and processed_at is null and payload ->> 'phone' = (select a.phone_e164 from core.accounts a where a.id = core.app_user_id()));
create policy eraser_update on core.outbox for update to fastgo_account_eraser
  using (topic = 'sms.code' and processed_at is null and payload ->> 'phone' = (select a.phone_e164 from core.accounts a where a.id = core.app_user_id()))
  with check (false);
create policy eraser_delete on core.outbox for delete to fastgo_account_eraser
  using (topic = 'sms.code' and processed_at is null and payload ->> 'phone' = (select a.phone_e164 from core.accounts a where a.id = core.app_user_id()));

-- R202: the stored answers of the person's own idempotent calls (the scope is "<account>|..."; account_id is text, 0002).
grant select (scope, account_id) on core.idempotency_keys to fastgo_account_eraser;
grant delete on core.idempotency_keys to fastgo_account_eraser;
create policy eraser_select on core.idempotency_keys for select to fastgo_account_eraser using (account_id = core.app_user_id()::text);
create policy eraser_delete on core.idempotency_keys for delete to fastgo_account_eraser using (account_id = core.app_user_id()::text);

-- ---- close_account ----------------------------------------------------------------------------------------------------------
-- Returns the outcome; a refusal of the state never raises (M2: it is not a 500). A caller who is not a customer account raises 42501.
-- The sessions are destroyed by the API after the commit; sessions_valid_from and the status already refuse them (sessions.ts).
create function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- B1: the account row first, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor)
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- AMOUNT-DUE CHECK (finance PR): the amount-due refusal goes here, after the active orders and before the first write.

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;

  -- Q3: the person's own orders keep everything except the delivery instructions.
  update core.orders set delivery_instructions = '' where owner_account_id = v_actor and delivery_instructions <> '';

  -- S1: the saved rows that no order uses (also the ones "deleted" from the book, which only carry archived_at). A recipient used by an
  -- order, and an address used by an order (as its pickup address or as the address of its recipient), stay (Q1).
  update core.recipients r
     set name = null, phone_e164 = null, archived_at = coalesce(r.archived_at, v_at), erased_at = v_at
   where r.owner_account_id = v_actor and r.erased_at is null
     and not exists (select 1 from core.orders o where o.recipient_id = r.id);
  update core.addresses a
     set label = null, line = null, landmark = '', location = null, archived_at = coalesce(a.archived_at, v_at), erased_at = v_at
   where a.owner_account_id = v_actor and a.erased_at is null
     and not exists (select 1 from core.orders o where o.pickup_address_id = a.id)
     and not exists (select 1 from core.recipients r join core.orders o on o.recipient_id = r.id where r.address_id = a.id);

  update core.accounts
     set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
         status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
   where id = v_actor;
  return 'closed';
end $$;

-- Execute rights first, while the migrator still owns the functions; then the ownership (as in 0005, 0011 and 0012).
revoke execute on function core.assert_order_actor(uuid, text) from public;
revoke execute on function core.record_order_created(uuid) from public;
revoke execute on function core.close_account() from public;
grant execute on function core.record_order_created(uuid) to fastgo_app;
grant execute on function core.close_account() to fastgo_app;
grant create on schema core to fastgo_order_writer, fastgo_account_eraser;
alter function core.assert_order_actor(uuid, text) owner to fastgo_order_writer;
alter function core.record_order_created(uuid) owner to fastgo_order_writer;
alter function core.close_account() owner to fastgo_account_eraser;
revoke create on schema core from fastgo_order_writer, fastgo_account_eraser;
