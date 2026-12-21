-- MER1 (PRO-01, CMD-05, R104, T36; numbered 0068: main's highest is 0067, INV3's payments): the contracts of the merchants.
--
-- * R104: a merchant pays on account once a contract of its company is approved by operations. A contract is born `draft` (prepared by operations
--   or admin), moves to `approved` (operations only) and ends (`ended`) when a newer one of the same company is approved. A company holds at most
--   one `approved` contract (partial unique index) and any number of drafts.
-- * The terms (limit, payment terms, COD cycle) and the company never change after the insert: a change is a new contract. A contract is never
--   deleted (guard trigger, the owner included). The price grid of a contract (R206) is GES-01, not this table. The stop above the limit is MER3.
--
-- RV-21: the app reads under RLS and writes nothing. The writers are the definers below, owned by the existing NOLOGIN role fastgo_invoice_writer
-- (same pattern as 0063 and 0065): no new role, so no new statement to run by hand on the servers. PROVISIONAL (MER1): the role stays the writer of
-- the money documents; a role of its own is a one-line move later. Choices marked `PROVISIONAL (MER1)` are the team's, not the cahier's.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.contracts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.companies (id),
  status text not null default 'draft',
  -- Millimes, tax included (PRO-05, R211). 0 is allowed.
  credit_limit_millimes bigint not null,
  payment_terms_days integer not null,
  cod_cycle text not null,
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  ended_at timestamptz,
  constraint contracts_status check (status in ('draft', 'approved', 'ended')),
  constraint contracts_limit check (credit_limit_millimes >= 0),
  constraint contracts_terms check (payment_terms_days between 0 and 365),
  constraint contracts_cod_cycle check (cod_cycle in ('weekly')),
  -- NULL passes a CHECK, so the optional columns are tested with IS NULL on purpose (RV-23).
  constraint contracts_approval check ((approved_by is not null and approved_at is not null) = (status in ('approved', 'ended'))
    and (approved_by is null) = (approved_at is null)),
  constraint contracts_end check ((ended_at is not null) = (status = 'ended'))
);
-- R104: one approved contract per company.
create unique index contracts_one_approved on core.contracts (company_id) where status = 'approved';
create index contracts_company on core.contracts (company_id, created_at desc, id desc);
create index contracts_created on core.contracts (created_at desc, id desc);

-- The guard. A row is born draft; only draft -> approved (sets approved_*) and approved -> ended (sets ended_at) may happen; the company and the terms
-- never change; an ended contract never changes; DELETE and TRUNCATE never.
create function core.contracts_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R104: a contract is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.approved_by is not null or new.approved_at is not null or new.ended_at is not null then
      raise exception 'R104: a contract is born draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.company_id, new.credit_limit_millimes, new.payment_terms_days, new.cod_cycle, new.created_by, new.created_at)
     is distinct from
     (old.id, old.company_id, old.credit_limit_millimes, old.payment_terms_days, old.cod_cycle, old.created_by, old.created_at) then
    raise exception 'R104: the terms of a contract never change' using errcode = 'restrict_violation';
  end if;
  if old.status = 'draft' and new.status = 'approved' then
    if new.ended_at is distinct from old.ended_at then
      raise exception 'R104: an approval sets the approval only' using errcode = 'restrict_violation';
    end if;
  elsif old.status = 'approved' and new.status = 'ended' then
    if (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at) then
      raise exception 'R104: an end sets the end only' using errcode = 'restrict_violation';
    end if;
  else
    raise exception 'R104: this change of state is not allowed' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger contracts_guard before insert or update or delete on core.contracts
  for each row execute function core.contracts_guard();
create function core.contracts_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R104: a contract is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger contracts_no_truncate before truncate on core.contracts
  for each statement execute function core.contracts_no_truncate();

-- ---- the steps ---------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/merchants/contracts.repo.ts): P0002 unknown (company or contract), 42501 wrong role, 22023 + hint invalid,
-- 55000 + hint notDraft / companyClosed.

-- The caller, checked on the STORED account (RV-19): active and of one of these roles. PROVISIONAL (MER1): no row lock on the account (the writer
-- has no UPDATE right on it, which a FOR SHARE needs).
create function core.contract_actor(variadic p_roles text[]) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
begin
  if v_actor is null or not exists (select 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = any (p_roles)) then
    raise exception 'forbidden: not %', p_roles using errcode = 'insufficient_privilege';
  end if;
  return v_actor;
end $$;

-- Prepare (R104). Operations or admin. An unknown or closed company is "not found". Several drafts per company are allowed.
create function core.create_contract(p_company uuid, p_limit bigint, p_terms integer, p_cycle text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  v_id uuid;
begin
  if p_at is null or p_limit is null or p_limit < 0 or p_terms is null or p_terms not between 0 and 365
     or p_cycle is null or p_cycle not in ('weekly') then
    raise exception 'invalid contract' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  v_actor := core.contract_actor('operations', 'admin');
  if not exists (select 1 from core.companies c where c.id = p_company and c.status = 'active') then
    raise exception 'company not found' using errcode = 'no_data_found';
  end if;
  insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by, created_at)
    values (p_company, p_limit, p_terms, p_cycle, v_actor, p_at) returning id into v_id;
  return v_id;
end $$;

-- Approve (R104, CMD-05). Operations only (admin cannot). PROVISIONAL (MER1): the one who prepared it may approve it (the cahier asks no second
-- person). The company's previous approved contract ends in the same transaction. Two approvals for one company queue on the advisory lock, so the
-- second sees the first one's result.
create function core.approve_contract(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  c record;
  v_company_status text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations');
  select k.id, k.company_id, k.status into c from core.contracts k where k.id = p_id;
  if not found then raise exception 'contract not found' using errcode = 'no_data_found'; end if;
  perform pg_advisory_xact_lock(hashtextextended('contract:' || c.company_id::text, 0));
  -- Read again under the lock: a call that came first may have approved it.
  select k.status into c.status from core.contracts k where k.id = p_id for update;
  if c.status <> 'draft' then
    raise exception 'the contract is not a draft' using errcode = '55000', hint = 'notDraft';
  end if;
  select co.status into v_company_status from core.companies co where co.id = c.company_id;
  if v_company_status is distinct from 'active' then
    raise exception 'the company is closed' using errcode = '55000', hint = 'companyClosed';
  end if;
  update core.contracts set status = 'ended', ended_at = p_at where company_id = c.company_id and status = 'approved';
  update core.contracts set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  return p_id;
end $$;

-- The question the order path asks (R104): does this company hold an approved contract? Answered to the company's own merchant session and to the
-- staff who place a phone order for it (agent, operations, admin: BO-04); false for anyone else, so the table is not probed through it.
create function core.company_has_approved_contract(p_company uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  -- coalesce: a NULL (no company in the session) answers false, never NULL (RV-23).
  select coalesce(p_company is not null
     and (core.app_role() in ('agent', 'operations', 'admin') or (core.app_role() = 'merchant' and core.app_company_id() = p_company))
     and exists (select 1 from core.contracts k join core.companies co on co.id = k.company_id
                  where k.company_id = p_company and k.status = 'approved' and co.status = 'active'), false)
$$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('core.contracts', 'select', false);
-- A merchant reads its own company's contracts (drafts included); the staff who see the commercial side read all.
create policy contracts_select on core.contracts for select to fastgo_app
  using (company_id = (select core.app_company_id()) or core.actor_has('management', 'operations', 'accountant', 'admin'));

grant select, insert on core.contracts to fastgo_invoice_writer;
grant update (status, approved_by, approved_at, ended_at) on core.contracts to fastgo_invoice_writer;
create policy contract_writer_all on core.contracts for all to fastgo_invoice_writer using (true) with check (true);
-- 0063 gave the writer the identity columns of the companies; the steps read whether one is closed.
grant select (status) on core.companies to fastgo_invoice_writer;

revoke execute on function core.contract_actor(text[]) from public;
revoke execute on function core.create_contract(uuid, bigint, integer, text, timestamptz) from public;
revoke execute on function core.approve_contract(uuid, timestamptz) from public;
revoke execute on function core.company_has_approved_contract(uuid) from public;
grant execute on function core.create_contract(uuid, bigint, integer, text, timestamptz) to fastgo_app;
grant execute on function core.approve_contract(uuid, timestamptz) to fastgo_app;
grant execute on function core.company_has_approved_contract(uuid) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer;
alter function core.contract_actor(text[]) owner to fastgo_invoice_writer;
alter function core.create_contract(uuid, bigint, integer, text, timestamptz) owner to fastgo_invoice_writer;
alter function core.approve_contract(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.company_has_approved_contract(uuid) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;
