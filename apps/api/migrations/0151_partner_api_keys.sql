-- XA3 (PRO-07, EX13; number provisional): the API keys of a merchant company and the test environment of /v1/partner/orders.
--
-- * `core.api_keys`: only the SHA-256 of a key and its last 4 characters are stored. The app login has no right on the table at all: it goes through
--   the definers below, owned by fastgo_account_writer (it already writes the team, 0076). No new role to create on the servers.
-- * `core.partner_test_orders`: what a test key makes. It is no order: no parcel, no SMS, no invoice, nothing of money reads it.
-- * A removed member's keys are revoked by a trigger, so a re-invite does not bring them back. A closed creator's keys count as revoked.
-- * Time is `p_at` (RV-08); the limits (keys per company, test orders kept) are the API's provisional values, passed in.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.api_keys (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.companies (id),
  created_by uuid not null references core.accounts (id),
  name text not null,
  mode text not null,
  key_hash text not null constraint api_keys_key_hash unique,
  last4 text not null,
  created_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint api_keys_name check (char_length(name) between 1 and 60 and name = btrim(name)),
  constraint api_keys_mode check (mode in ('live', 'test')),
  constraint api_keys_hash_shape check (key_hash ~ '^[0-9a-f]{64}$'),
  constraint api_keys_last4 check (last4 ~ '^[0-9a-f]{4}$')
);
create index api_keys_company on core.api_keys (company_id);

create table core.partner_test_orders (
  id uuid primary key,
  company_id uuid not null references core.companies (id),
  scope text not null constraint partner_test_orders_scope unique,
  answer jsonb not null,
  created_at timestamptz not null
);
create index partner_test_orders_company on core.partner_test_orders (company_id, created_at desc, id desc);

alter table core.api_keys enable row level security;
alter table core.api_keys force row level security;
revoke all on core.api_keys from public;
grant select, insert, update (last_used_at, revoked_at) on core.api_keys to fastgo_account_writer;
create policy account_writer_keys on core.api_keys for all to fastgo_account_writer using (true) with check (true);

alter table core.partner_test_orders enable row level security;
alter table core.partner_test_orders force row level security;
revoke all on core.partner_test_orders from public;
grant select, insert, delete on core.partner_test_orders to fastgo_account_writer;
create policy account_writer_test_orders on core.partner_test_orders for all to fastgo_account_writer using (true) with check (true);
grant select on core.partner_test_orders to fastgo_app;
create policy app_own_company on core.partner_test_orders for select to fastgo_app using (company_id = core.app_company_id());
-- The purge of the worker: it needs the two columns it filters and returns.
grant select (id, created_at), delete on core.partner_test_orders to fastgo_worker;
create policy worker_purge_select on core.partner_test_orders for select to fastgo_worker using (true);
create policy worker_purge_delete on core.partner_test_orders for delete to fastgo_worker using (true);

grant select (closed_at) on core.accounts to fastgo_account_writer;

grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- ---- the merchant space -------------------------------------------------------------------------------------------------------------------
-- The keys of the caller's company, the working ones first, then newest first. A key of a closed account is revoked since the closing.
create function core.api_keys_of()
  returns table (id uuid, name text, mode text, last4 text, created_at timestamptz, last_used_at timestamptz, revoked_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(false);
begin
  return query
    select k.id, k.name, k.mode, k.last4, k.created_at, k.last_used_at,
           coalesce(k.revoked_at, case when a.status = 'closed' then a.closed_at end) as gone_at
      from core.api_keys k join core.accounts a on a.id = k.created_by
     where k.company_id = v_company
     order by (k.revoked_at is null and a.status <> 'closed') desc, k.created_at desc, k.id desc
     limit 50;
end $$;

-- An admin of the company only; the team lock it takes makes the count of working keys exact.
create function core.create_api_key(p_name text, p_mode text, p_hash text, p_last4 text, p_at timestamptz, p_max integer) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_id uuid;
begin
  if p_name is null or p_mode is null or p_hash is null or p_last4 is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  if (select count(*) from core.api_keys k join core.accounts a on a.id = k.created_by
       where k.company_id = v_company and k.revoked_at is null and a.status <> 'closed') >= p_max then
    raise exception 'the company has its maximum of working keys' using errcode = '55000', hint = 'tooManyKeys';
  end if;
  insert into core.api_keys (company_id, created_by, name, mode, key_hash, last4, created_at)
    values (v_company, core.app_user_id(), p_name, p_mode, p_hash, p_last4, p_at) returning id into v_id;
  return v_id;
end $$;

-- True: revoked now. False: it was already revoked. Another company's key is "not found", like an unknown one.
create function core.revoke_api_key(p_id uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_gone boolean;
begin
  if p_id is null or p_at is null then raise exception 'p_id and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  select k.revoked_at is not null or a.status = 'closed' into v_gone
    from core.api_keys k join core.accounts a on a.id = k.created_by
   where k.id = p_id and k.company_id = v_company;
  if not found then raise exception 'key not found' using errcode = 'no_data_found'; end if;
  if v_gone then return false; end if;
  update core.api_keys set revoked_at = p_at where id = p_id and revoked_at is null;
  return found;
end $$;

-- ---- the partner routes -------------------------------------------------------------------------------------------------------------------
-- Called with nobody signed in: the hash of the key is the proof. No row unless the key is not revoked and the person who made it is still an
-- active merchant and a current member of that company.
create function core.partner_key_actor(p_hash text, p_at timestamptz)
  returns table (key_id uuid, company_id uuid, account_id uuid, mode text)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_key record;
begin
  if p_hash is null or p_at is null then raise exception 'p_hash and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  select k.id, k.company_id, k.created_by, k.mode, k.last_used_at into v_key
    from core.api_keys k
    join core.accounts a on a.id = k.created_by
    join core.company_members m on m.company_id = k.company_id and m.account_id = k.created_by
   where k.key_hash = p_hash and k.revoked_at is null and a.status = 'active' and a.role = 'merchant' and m.removed_at is null;
  if not found then return; end if;
  if v_key.last_used_at is null or v_key.last_used_at <= p_at - interval '1 minute' then
    update core.api_keys k set last_used_at = p_at where k.id = v_key.id;
  end if;
  return query select v_key.id, v_key.company_id, v_key.created_by, v_key.mode;
end $$;

-- Keeps the first answer of a scope, then the newest `p_keep` test orders of the company.
create function core.record_test_order(p_scope text, p_id uuid, p_answer jsonb, p_at timestamptz, p_keep integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(false);
  v_answer jsonb;
begin
  if p_scope is null or p_id is null or p_answer is null or p_at is null or p_keep is null or p_keep < 1 then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  insert into core.partner_test_orders (id, company_id, scope, answer, created_at)
    values (p_id, v_company, p_scope, p_answer, p_at) on conflict (scope) do nothing;
  select t.answer into v_answer from core.partner_test_orders t where t.scope = p_scope and t.company_id = v_company;
  delete from core.partner_test_orders where id in (
    select t.id from core.partner_test_orders t where t.company_id = v_company
     order by t.created_at desc, t.id desc offset p_keep);
  return v_answer;
end $$;

-- ---- a removed member -----------------------------------------------------------------------------------------------------------------------
create function core.revoke_member_api_keys() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  update core.api_keys set revoked_at = new.removed_at
   where company_id = new.company_id and created_by = new.account_id and revoked_at is null;
  return null;
end $$;

revoke execute on function core.api_keys_of() from public;
revoke execute on function core.create_api_key(text, text, text, text, timestamptz, integer) from public;
revoke execute on function core.revoke_api_key(uuid, timestamptz) from public;
revoke execute on function core.partner_key_actor(text, timestamptz) from public;
revoke execute on function core.record_test_order(text, uuid, jsonb, timestamptz, integer) from public;
revoke execute on function core.revoke_member_api_keys() from public;
grant execute on function core.api_keys_of() to fastgo_app;
grant execute on function core.create_api_key(text, text, text, text, timestamptz, integer) to fastgo_app;
grant execute on function core.revoke_api_key(uuid, timestamptz) to fastgo_app;
grant execute on function core.partner_key_actor(text, timestamptz) to fastgo_app;
grant execute on function core.record_test_order(text, uuid, jsonb, timestamptz, integer) to fastgo_app;
-- The migrator creates the trigger; a trigger function needs no right of the login that removes the member.
grant execute on function core.revoke_member_api_keys() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;

create trigger company_members_revoke_api_keys after update of removed_at on core.company_members
  for each row when (old.removed_at is null and new.removed_at is not null) execute function core.revoke_member_api_keys();
