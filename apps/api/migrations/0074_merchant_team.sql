-- MER6 (PRO-01, PRO-03, EX12; numbered 0074: main's highest is 0073): the team of a merchant company. Pickup points need no schema change (they are
-- core.addresses rows with is_pickup_point, 0001).
--
-- * A team role is `admin` or `user` (PROVISIONAL, team choice). The sign-up of 0005 wrote 'owner': those rows become 'admin'.
-- * A membership is ENDED (removed_at), never deleted (regles.md:219). Every definer role that resolves a merchant's company reads only current
--   memberships: that is the SELECT policy of each role below, so no function has to remember it.
-- * A company always keeps one admin: the writers below take one lock per company, so two admins cannot remove each other into none.
-- * The writers are definers owned by the existing NOLOGIN role fastgo_account_writer (it already creates accounts, 0034): no new role to create by
--   hand on the servers.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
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
create function core.remove_member(p_account uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_role text;
  v_removed timestamptz;
  v_status text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select m.role, m.removed_at, a.status into v_role, v_removed, v_status
    from core.company_members m join core.accounts a on a.id = m.account_id
   where m.company_id = v_company and m.account_id = p_account;
  if not found then raise exception 'member not found' using errcode = 'no_data_found'; end if;
  if v_removed is not null then return false; end if;
  if v_status <> 'active' then raise exception 'member not found' using errcode = 'no_data_found'; end if;
  if v_role = 'admin' and not exists (
       select 1 from core.company_members m join core.accounts a on a.id = m.account_id
        where m.company_id = v_company and m.account_id <> p_account and m.role = 'admin' and m.removed_at is null and a.status = 'active') then
    raise exception 'the company keeps one admin' using errcode = '55000', hint = 'lastAdmin';
  end if;
  update core.company_members set removed_at = p_at where company_id = v_company and account_id = p_account;
  return true;
end $$;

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
revoke create on schema core from fastgo_account_writer;
