-- MER6 (PRO-01, PRO-03, EX12; numbered 0076: main's highest is 0075): the team of a merchant company. Pickup points need no schema change (they are
-- core.addresses rows with is_pickup_point, 0001).
--
-- * A team role is `admin` or `user` (PROVISIONAL, team choice). The sign-up of 0005 wrote 'owner': those rows become 'admin'.
-- * A membership is ENDED (removed_at), never deleted (regles.md:219). Every definer role that resolves a merchant's company reads only current
--   memberships: that is the SELECT policy of each role below, so no function has to remember it.
-- * A company with members always keeps one admin: the writers below AND close_account take one lock per company, so two admins cannot remove
--   each other into none, and the last admin cannot close their account while other members remain. ONE LOCK ORDER everywhere: the company's
--   team lock first, then the account row.
-- * Removing an invited person who never used the account erases their identity as R105 does, so their phone and e-mail are free again.
-- * The writers are definers owned by the existing NOLOGIN role fastgo_account_writer (it already creates accounts, 0034): no new role to create by
--   hand on the servers. close_account stays owned by fastgo_account_eraser.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.company_members add column removed_at timestamptz;
grant select (removed_at) on core.company_members to fastgo_readonly;

-- The table forces RLS and the migrator has no policy on it: lifted for the one statement, in the same transaction.
alter table core.company_members no force row level security;
update core.company_members set "role" = 'admin' where role = 'owner';
alter table core.company_members force row level security;
alter table core.company_members add constraint company_members_role check (role in ('admin', 'user'));

-- ---- a removed membership is invisible to the definers that resolve a company ----------------------------------------------------------
drop policy definer_select on core.company_members;
create policy definer_select on core.company_members for select to fastgo_public_reader using (removed_at is null);
drop policy order_writer_select on core.company_members;
create policy order_writer_select on core.company_members for select to fastgo_order_writer using (removed_at is null);
drop policy invoice_writer_select on core.company_members;
create policy invoice_writer_select on core.company_members for select to fastgo_invoice_writer using (removed_at is null);
drop policy claim_writer_select on core.company_members;
create policy claim_writer_select on core.company_members for select to fastgo_claim_writer
  using (account_id = core.app_user_id() and removed_at is null);

-- ---- sign-up writes 'admin' ------------------------------------------------------------------------------------------------------------
-- core.create_account of 0005, line for line, but the role. It belongs to fastgo_public_reader, so the schema owner drops it and makes it again.
drop function core.create_account(text, text, text, text, text, text, text);
create function core.create_account(p_role text, p_full_name text, p_phone text, p_email text,
                                    p_password_hash text, p_locale text default 'fr',
                                    p_company_name text default null)
  returns table (new_account_id uuid, new_company_id uuid)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_account uuid := gen_random_uuid();
  v_company uuid;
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
  insert into core.accounts (id, kind, role, full_name, phone_e164, email, password_hash, locale)
    values (v_account, case when p_role = 'merchant' then 'merchant' else 'customer' end, p_role,
            p_full_name, p_phone, p_email, p_password_hash, p_locale);
  if p_company_name is not null then
    v_company := gen_random_uuid();
    insert into core.companies (id, legal_name) values (v_company, p_company_name);
    insert into core.company_members (company_id, account_id, role) values (v_company, v_account, 'admin');
  end if;
  return query select v_account, v_company;
end $$;
revoke all on function core.create_account(text, text, text, text, text, text, text) from public;
grant execute on function core.create_account(text, text, text, text, text, text, text) to fastgo_app;
grant create on schema core to fastgo_public_reader;
alter function core.create_account(text, text, text, text, text, text, text) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;

-- ---- what the team writers may touch ----------------------------------------------------------------------------------------------------
grant select (company_id, account_id, role, created_at, removed_at) on core.company_members to fastgo_account_writer;
grant insert (company_id, account_id, role, created_at) on core.company_members to fastgo_account_writer;
grant update (role, removed_at) on core.company_members to fastgo_account_writer;
create policy account_writer_members on core.company_members for all to fastgo_account_writer using (true) with check (true);
grant select (full_name) on core.accounts to fastgo_account_writer;
grant insert (email) on core.accounts to fastgo_account_writer;
-- An invited person: a merchant account that cannot sign in until they choose a password (no password, phone not verified).
create policy team_writer_insert on core.accounts for insert to fastgo_account_writer
  with check (kind = 'merchant' and role = 'merchant' and status = 'active' and password_hash is null and google_sub is null
              and phone_verified_at is null);

-- What erasing a never-used invite needs (remove_member below): the identity columns of 0016. This policy is ORed with the wider
-- account_writer_update of 0034, so it does not by itself hold this role to the caller's company: remove_member checks the company, and
-- only the definers use the role (#387).
grant select (phone_verified_at), update (phone_e164, phone_verified_at, status, closed_at) on core.accounts to fastgo_account_writer;
create policy team_writer_erase on core.accounts for update to fastgo_account_writer
  using (kind = 'merchant' and role = 'merchant'
         and exists (select 1 from core.company_members m where m.account_id = accounts.id and m.company_id = core.app_company_id()))
  with check (status = 'closed' and full_name is null and phone_e164 is null and email is null and google_sub is null
              and password_hash is null and phone_verified_at is null);
-- The pending SMS codes to that person's phone (as 0016 S3), and the stored answers of this company's invites that hold them (RV-18).
grant select (id, topic, payload, processed_at), update (attempts), delete on core.outbox to fastgo_account_writer;
create policy team_writer_select on core.outbox for select to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null and exists (
    select 1 from core.accounts a join core.company_members m on m.account_id = a.id
     where m.company_id = core.app_company_id() and a.password_hash is null and a.phone_e164 = payload ->> 'phone'));
create policy team_writer_update on core.outbox for update to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null) with check (false);
create policy team_writer_delete on core.outbox for delete to fastgo_account_writer
  using (topic = 'sms.code' and processed_at is null and exists (
    select 1 from core.accounts a join core.company_members m on m.account_id = a.id
     where m.company_id = core.app_company_id() and a.password_hash is null and a.phone_e164 = payload ->> 'phone'));
grant select (account_id, body), delete on core.idempotency_keys to fastgo_account_writer;
create policy team_writer_select on core.idempotency_keys for select to fastgo_account_writer
  using (account_id = core.app_company_id()::text);
create policy team_writer_delete on core.idempotency_keys for delete to fastgo_account_writer
  using (account_id = core.app_company_id()::text);

-- ---- the steps ---------------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/merchants/team.repo.ts): P0002 no such member, 42501 not allowed, 55000 + hint lastAdmin.

-- The caller's company, checked on the STORED account and membership (RV-19, EX12). With p_write the caller must be an admin of the company and
-- the company's team lock is held until the transaction ends: the role read after the lock is the current one.
create function core.team_actor(p_write boolean) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_user uuid := core.app_user_id();
  v_company uuid := core.app_company_id();
  v_role text;
begin
  if v_user is null or v_company is null or p_write is null then
    raise exception 'forbidden: not a merchant' using errcode = 'insufficient_privilege';
  end if;
  if p_write then
    perform pg_advisory_xact_lock(hashtextextended('team:' || v_company::text, 0));
  end if;
  select m.role into v_role from core.company_members m join core.accounts a on a.id = m.account_id
   where m.company_id = v_company and m.account_id = v_user and m.removed_at is null and a.status = 'active' and a.role = 'merchant';
  if not found or (p_write and v_role <> 'admin') then
    raise exception 'forbidden: not allowed in this company' using errcode = 'insufficient_privilege';
  end if;
  return v_company;
end $$;

-- The current members of the caller's company (one of them when p_account is given). A removed member or a closed account is not listed.
create function core.team_members(p_account uuid)
  returns table (account_id uuid, name text, phone text, email text, role text, password_set boolean, joined_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(false);
begin
  return query
    select a.id, a.full_name, a.phone_e164, a.email, m.role, a.password_hash is not null, m.created_at
      from core.company_members m join core.accounts a on a.id = m.account_id
     where m.company_id = v_company and m.removed_at is null and a.status = 'active'
       and (p_account is null or m.account_id = p_account)
     order by m.created_at, m.account_id;
end $$;

-- A taken phone or e-mail raises unique_violation (R101), and nothing is written. The exception: a person removed from THIS company comes back
-- with the role given, and their account is left as it is (name, e-mail and password; p_name and p_email are ignored).
create function core.invite_member(p_name text, p_phone text, p_email text, p_role text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_id uuid;
begin
  if p_phone is null or p_name is null or p_at is null then
    raise exception 'name, phone and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select a.id into v_id from core.accounts a join core.company_members m on m.account_id = a.id
   where a.phone_e164 = p_phone and a.status = 'active' and a.role = 'merchant'
     and m.company_id = v_company and m.removed_at is not null;
  if found then
    update core.company_members set removed_at = null, "role" = p_role where company_id = v_company and account_id = v_id;
    return v_id;
  end if;
  insert into core.accounts (kind, role, full_name, phone_e164, email)
    values ('merchant', 'merchant', p_name, p_phone, p_email) returning id into v_id;
  insert into core.company_members (company_id, account_id, role, created_at) values (v_company, v_id, p_role, p_at);
  return v_id;
end $$;

create function core.set_member_role(p_account uuid, p_role text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_role text;
begin
  select m.role into v_role from core.company_members m join core.accounts a on a.id = m.account_id
   where m.company_id = v_company and m.account_id = p_account and m.removed_at is null and a.status = 'active';
  if not found then raise exception 'member not found' using errcode = 'no_data_found'; end if;
  if v_role = p_role then return; end if;
  if v_role = 'admin' and not exists (
       select 1 from core.company_members m join core.accounts a on a.id = m.account_id
        where m.company_id = v_company and m.account_id <> p_account and m.role = 'admin' and m.removed_at is null and a.status = 'active') then
    raise exception 'the company keeps one admin' using errcode = '55000', hint = 'lastAdmin';
  end if;
  update core.company_members set "role" = p_role where company_id = v_company and account_id = p_account;
end $$;

-- True when this call removed the member, false when they were already removed (a replay, 204).
-- A person who never used the account (no password, no Google identity, phone not verified) is erased as close_account erases (R105). The
-- account row is locked first (after the company lock), so a password reset that activates it at the same moment either commits before (the
-- account is kept) or finds it closed.
create function core.remove_member(p_account uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_role text;
  v_removed timestamptz;
  v_status text;
  v_phone text;
  v_unused boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select m.role, m.removed_at into v_role, v_removed
    from core.company_members m where m.company_id = v_company and m.account_id = p_account;
  if not found then raise exception 'member not found' using errcode = 'no_data_found'; end if;
  if v_removed is not null then return false; end if;
  select a.status, a.phone_e164, a.password_hash is null and a.google_sub is null and a.phone_verified_at is null
    into v_status, v_phone, v_unused
    from core.accounts a where a.id = p_account for update;
  if not found or v_status <> 'active' then raise exception 'member not found' using errcode = 'no_data_found'; end if;
  if v_role = 'admin' and not exists (
       select 1 from core.company_members m join core.accounts a on a.id = m.account_id
        where m.company_id = v_company and m.account_id <> p_account and m.role = 'admin' and m.removed_at is null and a.status = 'active') then
    raise exception 'the company keeps one admin' using errcode = '55000', hint = 'lastAdmin';
  end if;
  update core.company_members set removed_at = p_at where company_id = v_company and account_id = p_account;
  if v_unused then
    -- before the phone is nulled; a row the worker holds is skipped
    if v_phone is not null then
      delete from core.outbox where id in (
        select ob.id from core.outbox ob
         where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
           for update skip locked);
    end if;
    delete from core.idempotency_keys where account_id = v_company::text and body ->> 'account_id' = p_account::text;
    update core.accounts
       set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
           status = 'closed', closed_at = p_at, sessions_valid_from = p_at, updated_at = p_at
     where id = p_account;
  end if;
  return true;
end $$;

-- For close_account: takes the team lock of every company the signed-in person has (or had) a membership in, in id order, and says whether
-- they are the last admin of a company that still has other members. It reads only core.app_user_id(). A person cannot join another company
-- later (their phone is taken, R101), so the set of locks is complete.
create function core.team_close_lock() returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_user uuid := core.app_user_id();
  v_company uuid;
  v_last boolean := false;
begin
  if v_user is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  for v_company in select m.company_id from core.company_members m where m.account_id = v_user order by m.company_id loop
    perform pg_advisory_xact_lock(hashtextextended('team:' || v_company::text, 0));
    v_last := v_last or (
      exists (select 1 from core.company_members m
               where m.company_id = v_company and m.account_id = v_user and m.role = 'admin' and m.removed_at is null)
      and exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                   where m.company_id = v_company and m.account_id <> v_user and m.removed_at is null and a.status = 'active')
      and not exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                       where m.company_id = v_company and m.account_id <> v_user and m.role = 'admin' and m.removed_at is null
                         and a.status = 'active'));
  end loop;
  return v_last;
end $$;
revoke execute on function core.team_close_lock() from public;
grant execute on function core.team_close_lock() to fastgo_account_eraser;

revoke execute on function core.team_actor(boolean) from public;
revoke execute on function core.team_members(uuid) from public;
revoke execute on function core.invite_member(text, text, text, text, timestamptz) from public;
revoke execute on function core.set_member_role(uuid, text) from public;
revoke execute on function core.remove_member(uuid, timestamptz) from public;
grant execute on function core.team_actor(boolean) to fastgo_app;
grant execute on function core.team_members(uuid) to fastgo_app;
grant execute on function core.invite_member(text, text, text, text, timestamptz) to fastgo_app;
grant execute on function core.set_member_role(uuid, text) to fastgo_app;
grant execute on function core.remove_member(uuid, timestamptz) to fastgo_app;

grant create on schema core to fastgo_account_writer;
alter function core.team_actor(boolean) owner to fastgo_account_writer;
alter function core.team_members(uuid) owner to fastgo_account_writer;
alter function core.invite_member(text, text, text, text, timestamptz) owner to fastgo_account_writer;
alter function core.set_member_role(uuid, text) owner to fastgo_account_writer;
alter function core.remove_member(uuid, timestamptz) owner to fastgo_account_writer;
alter function core.team_close_lock() owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;

-- ---- close_account: the last admin ------------------------------------------------------------------------------------------------------
-- 0031, line for line, with the team lock before the account row and the lastAdmin outcome after the open claims. Owned by
-- fastgo_account_eraser: drop and create, rights given back.
drop function core.close_account();
create function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
  v_last_admin boolean;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- MER6: the company's team lock BEFORE the account row (the one lock order of the team writers above).
  v_last_admin := core.team_close_lock();
  -- B1: the account row first of the person's rows, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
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
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  if core.amount_due(v_actor) > 0 then return 'amountDue'; end if;
  -- GH-24 B3 (lead's ruling, PROVISIONAL until G-26): a claim this person opened that is not resolved blocks the close, like an active order.
  -- A resolved one does not. The messages are kept after the close (business data, G-26 "le reste gardé").
  if exists (select 1 from core.tickets t where t.opened_by = v_actor and t.status in ('open', 'to_complete')) then
    return 'openClaim';
  end if;
  -- MER6 (PRO-01, EX12): the last admin of a company that still has other members names another one or removes them first.
  if v_last_admin then return 'lastAdmin'; end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;
  -- MER6: the answer of the invite that created this person belongs to the company's admin and leaves with its 24 h expiry (RV-18, #387).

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


revoke execute on function core.close_account() from public;
grant execute on function core.close_account() to fastgo_app;
grant create on schema core to fastgo_account_eraser;
alter function core.close_account() owner to fastgo_account_eraser;
revoke create on schema core from fastgo_account_eraser;
