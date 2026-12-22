-- ADM2 (GES-01, BO-13, R206, DR14, DR15, DR17, CC4; numbered 0083: 0081 and 0082 belong to other lanes): the price grids, with approval.
--
-- * A grid (`core.price_lists`) is general (no contract) or for one merchant contract. It is born `draft`, prices nothing, and management
--   approves it, never the person who prepared it (CC4). It then prices the orders created from `valid_from`. Content never changes: a correction
--   is a new grid. Nothing is deleted.
-- * `core.prices` becomes the rows of a grid. The rows that exist are converted: one approved general grid per distinct `valid_from`, holding the
--   snapshot at that date, so every past date is priced as before.
-- * `core.price_grid_at` is the one place that picks the grid. A contract grid is a commercial secret: RLS on both tables, and pricing reads them
--   through that definer only.
-- * An order remembers the grid it was priced on (`orders.price_list_id`, written at its creation, never changed): an edit re-prices on that one,
--   by `core.price_grid_of_order` (R206). Picking the grid again from `created_at` could give another one (an approval between the price and the insert).
-- * The previous API version cannot run on this schema (it reads `core.prices.valid_from`): this breaks the rollback rule of
--   infra/servers/README.md. Accepted because no server runs main yet (docs/status.md: staging waits for its host).
-- RV-21: the app reads under RLS and writes nothing; the writers are definers owned by fastgo_invoice_writer (as 0068).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.price_lists (
  id uuid primary key default gen_random_uuid(),
  contract_id uuid references core.contracts (id),
  version integer not null,
  status text not null default 'draft',
  effective_on date not null,
  valid_from timestamptz,
  -- The fees of the grid (R204). A null keeps the setting of core.pricing_settings.
  distance_millimes bigint,
  weight_included_g integer,
  weight_per_kg_millimes bigint,
  fragile_millimes bigint,
  -- Null only for the first grids, made by this migration (the guard below refuses a later insert without it).
  created_by uuid references core.accounts (id),
  created_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  constraint price_lists_version_key unique nulls not distinct (contract_id, version),
  constraint price_lists_version check (version >= 1),
  constraint price_lists_status check (status in ('draft', 'approved')),
  constraint price_lists_fees check (distance_millimes >= 0 and weight_per_kg_millimes >= 0 and fragile_millimes >= 0
    and weight_included_g between 1000 and 999000 and weight_included_g % 1000 = 0),
  -- NULL passes a CHECK: every optional column is tested with IS NULL on purpose (RV-23).
  constraint price_lists_valid_from check ((valid_from is not null) = (status = 'approved')),
  constraint price_lists_approval check ((approved_at is not null) = (status = 'approved')
    and (status = 'approved' or approved_by is null)),
  -- CC4 in the table itself: an approved grid was approved by someone else than its author (the first grids have neither).
  constraint price_lists_other_approver check (status <> 'approved'
    or (created_by is null and approved_by is null)
    or (created_by is not null and approved_by is not null and approved_by <> created_by))
);
create index price_lists_created on core.price_lists (created_at desc, id desc);
create index price_lists_scope on core.price_lists (contract_id, valid_from desc) where status = 'approved';

-- ---- the rows of core.prices become the rows of a grid ------------------------------------------------------------------------------
alter table core.prices drop constraint prices_version_key;
alter table core.prices add column price_list_id uuid references core.price_lists (id);

insert into core.price_lists (version, status, effective_on, valid_from, created_at, approved_at)
  select (row_number() over (order by d.at))::integer, 'approved', (d.at at time zone 'Africa/Tunis')::date, d.at, d.at, d.at
    from (select distinct p.valid_from as at from core.prices p) d;
insert into core.prices (price_list_id, service_code, with_packaging, millimes, zone_id, valid_from, updated_at)
  select l.id, s.service_code, s.with_packaging, s.millimes, s.zone_id, l.valid_from, s.updated_at
    from core.price_lists l
   cross join lateral (
     select distinct on (p.service_code, p.with_packaging, p.zone_id) p.service_code, p.with_packaging, p.millimes, p.zone_id, p.updated_at
       from core.prices p where p.price_list_id is null and p.valid_from <= l.valid_from
      order by p.service_code, p.with_packaging, p.zone_id, p.valid_from desc) s;
delete from core.prices where price_list_id is null;

alter table core.prices drop column valid_from;
alter table core.prices alter column price_list_id set not null;
alter table core.prices add constraint prices_list_key unique nulls not distinct (price_list_id, service_code, with_packaging, zone_id);

-- ---- the guards (after the conversion) -----------------------------------------------------------------------------------------------
create function core.price_lists_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'R206: a price grid is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.created_by is null or new.approved_by is not null or new.approved_at is not null or new.valid_from is not null then
      raise exception 'R206: a price grid is born draft, with its author' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.contract_id, new.version, new.effective_on, new.distance_millimes, new.weight_included_g, new.weight_per_kg_millimes,
      new.fragile_millimes, new.created_by, new.created_at)
     is distinct from
     (old.id, old.contract_id, old.version, old.effective_on, old.distance_millimes, old.weight_included_g, old.weight_per_kg_millimes,
      old.fragile_millimes, old.created_by, old.created_at)
     or old.status <> 'draft' or new.status <> 'approved' then
    raise exception 'R206: a price grid only goes from draft to approved' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger price_lists_guard before insert or update or delete on core.price_lists
  for each row execute function core.price_lists_guard();
create trigger price_lists_no_truncate before truncate on core.price_lists
  for each statement execute function core.price_lists_guard();

create function core.prices_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'INSERT' and exists (select 1 from core.price_lists l where l.id = new.price_list_id and l.status = 'draft') then
    return new;
  end if;
  raise exception 'R206: the rows of a price grid never change' using errcode = 'restrict_violation';
end $$;
create trigger prices_guard before insert or update or delete on core.prices
  for each row execute function core.prices_guard();
create trigger prices_no_truncate before truncate on core.prices
  for each statement execute function core.prices_guard();

-- ---- reads shared by the API and the definers (not definers: RLS applies to the app) --------------------------------------------------

-- The grid of one scope that prices at `p_at`: approved, started, the latest start, then the last approved. A contract's grid counts only while
-- the contract is approved at `p_at`. This is the ONE rule of `price_grid_at` and of `in_force`.
create function core.price_scope_current(p_contract uuid, p_at timestamptz) returns uuid
  language sql stable set search_path = pg_catalog, core as $$
  select l.id from core.price_lists l
   where l.contract_id is not distinct from p_contract and l.status = 'approved' and l.valid_from <= p_at
     and (p_contract is null or exists (select 1 from core.contracts k
           where k.id = p_contract and k.approved_at <= p_at and (k.ended_at is null or k.ended_at > p_at)))
   order by l.valid_from desc, l.approved_at desc, l.version desc
   limit 1
$$;

-- What a grid holds, in the shape of the contract: the API's read and the audit log (R805). A null base price is no line.
create function core.price_list_content(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core as $$
  select jsonb_build_object(
    'version', l.version,
    'prices', coalesce((select jsonb_agg(jsonb_build_object('service', b.service_code, 'zone_id', b.zone_id, 'base_millimes', b.millimes,
                                                            'packaging_millimes', k.millimes)
                                         order by b.service_code, b.zone_id nulls first)
                          from core.prices b
                          left join core.prices k on k.price_list_id = b.price_list_id and k.service_code = b.service_code
                               and k.with_packaging and k.zone_id is not distinct from b.zone_id
                         where b.price_list_id = l.id and not b.with_packaging and b.millimes is not null), '[]'::jsonb),
    'fees', jsonb_build_object('distance_millimes', l.distance_millimes, 'weight_included_g', l.weight_included_g,
                               'weight_per_kg_millimes', l.weight_per_kg_millimes, 'fragile_millimes', l.fragile_millimes))
    from core.price_lists l where l.id = p_id
$$;

-- The rows of ONE grid for an arrival zone, whatever picked the grid: one row per active service and packaging option, the zone's row first;
-- one row with a null service when the grid offers nothing, so its fees are not lost.
create function core.price_list_rows(p_list uuid, p_zone uuid)
  returns table (list_id uuid, list_valid_from timestamptz, fee_distance bigint, fee_weight_g integer, fee_per_kg bigint, fee_fragile bigint,
                 service text, packaging boolean, amount bigint, zone uuid)
  language sql stable set search_path = pg_catalog, core as $$
  select l.id, l.valid_from, l.distance_millimes, l.weight_included_g, l.weight_per_kg_millimes, l.fragile_millimes,
         r.service_code, r.with_packaging, r.millimes, r.zone_id
    from core.price_lists l
    left join lateral (
      select distinct on (p.service_code, p.with_packaging) p.service_code, p.with_packaging, p.millimes, p.zone_id
        from core.prices p join core.services s on s.code = p.service_code and s.active
       where p.price_list_id = l.id and (p.zone_id is null or p.zone_id = p_zone)
       order by p.service_code, p.with_packaging, (p.zone_id is null)) r on true
   where l.id = p_list
$$;

-- ---- the grid of an order (before the RLS of price_lists; `orders` forces RLS on its owner too, as 0014 does) ---------------------
alter table core.orders add column price_list_id uuid references core.price_lists (id);
alter table core.orders no force row level security;
alter table core.orders disable trigger orders_touch;
-- Every order made before this migration is priced on a general grid: the one of its creation instant.
update core.orders set price_list_id = core.price_scope_current(null, created_at);
alter table core.orders enable trigger orders_touch;
alter table core.orders force row level security;

-- As 0004, plus the grid: it is written at the creation and never changes.
create or replace function core.orders_freeze() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.tracking_number is distinct from old.tracking_number
     or new.owner_account_id is distinct from old.owner_account_id
     or new.owner_company_id is distinct from old.owner_company_id
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
     or new.price_list_id is distinct from old.price_list_id
     or (new.idempotency_scope is distinct from old.idempotency_scope
         and not (new.idempotency_scope is null and current_user = 'fastgo_worker')) then
    raise exception 'tracking_number, owner, created_by, price_list_id and idempotency_scope of an order never change'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ---- the steps ---------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/price-lists/price-lists.repo.ts): P0002 unknown (contract or grid), 42501 wrong role, CN001 + hint
-- preparedBySelf (SAME_ACTOR), 55000 + hint contractEnded / notDraft, 22023 + hint pastDate / unknownZone (detail: the line) / duplicate / invalid.

create function core.create_price_list(p_contract uuid, p_effective_on date, p_prices jsonb, p_fees jsonb, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_status text;
  v_id uuid;
  v_version integer;
  v_line integer;
begin
  if p_at is null or p_effective_on is null then raise exception 'p_at and p_effective_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin');
  if p_prices is null or jsonb_typeof(p_prices) <> 'array' or jsonb_array_length(p_prices) not between 1 and 500
     or exists (select 1 from jsonb_array_elements(p_prices) e where e ->> 'service' is null or e ->> 'base_millimes' is null) then
    raise exception 'invalid price grid' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if p_contract is not null then
    select k.status into v_status from core.contracts k where k.id = p_contract;
    if not found then raise exception 'contract not found' using errcode = 'no_data_found'; end if;
    if v_status = 'ended' then raise exception 'the contract has ended' using errcode = '55000', hint = 'contractEnded'; end if;
  end if;
  if p_effective_on < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the start day is in the past' using errcode = 'invalid_parameter_value', hint = 'pastDate';
  end if;
  select (e.n - 1)::integer into v_line from jsonb_array_elements(p_prices) with ordinality e(v, n)
   where e.v ->> 'zone_id' is not null and not exists (select 1 from core.zones z where z.id = (e.v ->> 'zone_id')::uuid)
   order by e.n limit 1;
  if found then
    raise exception 'unknown zone' using errcode = 'invalid_parameter_value', hint = 'unknownZone', detail = v_line::text;
  end if;
  if exists (select 1 from jsonb_array_elements(p_prices) e
              group by e ->> 'service', (e ->> 'zone_id')::uuid having count(*) > 1) then
    raise exception 'two lines for one service and zone' using errcode = 'invalid_parameter_value', hint = 'duplicate';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('priceList:' || coalesce(p_contract::text, 'general'), 0));
  select coalesce(max(l.version), 0) + 1 into v_version from core.price_lists l where l.contract_id is not distinct from p_contract;
  insert into core.price_lists (contract_id, version, effective_on, distance_millimes, weight_included_g, weight_per_kg_millimes,
                                fragile_millimes, created_by, created_at)
    values (p_contract, v_version, p_effective_on, (p_fees ->> 'distance_millimes')::bigint, (p_fees ->> 'weight_included_g')::integer,
            (p_fees ->> 'weight_per_kg_millimes')::bigint, (p_fees ->> 'fragile_millimes')::bigint, v_actor, p_at)
    returning id into v_id;
  insert into core.prices (price_list_id, service_code, with_packaging, zone_id, millimes, updated_at)
    select v_id, e ->> 'service', false, (e ->> 'zone_id')::uuid, (e ->> 'base_millimes')::bigint, p_at from jsonb_array_elements(p_prices) e;
  -- A packaging row when the line offers it. A line of a zone always has one (null = not offered), so the line of the zone beats the line for
  -- every zone as a whole.
  insert into core.prices (price_list_id, service_code, with_packaging, zone_id, millimes, updated_at)
    select v_id, e ->> 'service', true, (e ->> 'zone_id')::uuid, (e ->> 'packaging_millimes')::bigint, p_at from jsonb_array_elements(p_prices) e
     where e ->> 'packaging_millimes' is not null or e ->> 'zone_id' is not null;

  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'priceListPrepared', 'priceList', v_id::text,
            jsonb_build_object('scope', case when p_contract is null then 'general' else 'contract' end, 'contract_id', p_contract,
                               'version', v_version, 'effective_on', p_effective_on, 'valid_from', null, 'before', null,
                               'after', core.price_list_content(v_id)));
  return v_id;
end $$;

create function core.approve_price_list(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  l record;
  v_status text;
  v_from timestamptz;
  v_before uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select k.id, k.contract_id, k.version, k.effective_on, k.created_by into l from core.price_lists k where k.id = p_id;
  if not found then raise exception 'price grid not found' using errcode = 'no_data_found'; end if;
  -- CC4: before the state and before anything is written. A NULL author (the first grids) never matches (RV-23).
  if l.created_by = v_actor then
    raise exception 'the person who prepared it cannot approve' using errcode = 'CN001', hint = 'preparedBySelf';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('priceList:' || coalesce(l.contract_id::text, 'general'), 0));
  select k.status into v_status from core.price_lists k where k.id = p_id for update;
  if v_status <> 'draft' then raise exception 'the price grid is not a draft' using errcode = '55000', hint = 'notDraft'; end if;
  if l.contract_id is not null and exists (select 1 from core.contracts c where c.id = l.contract_id and c.status = 'ended') then
    raise exception 'the contract has ended' using errcode = '55000', hint = 'contractEnded';
  end if;
  v_from := greatest(l.effective_on::timestamp at time zone 'Africa/Tunis', p_at);
  -- The grid of the same scope this one replaces at its start (whatever the state of the contract).
  select k.id into v_before from core.price_lists k
   where k.contract_id is not distinct from l.contract_id and k.status = 'approved' and k.valid_from <= v_from
   order by k.valid_from desc, k.approved_at desc, k.version desc limit 1;
  update core.price_lists set status = 'approved', valid_from = v_from, approved_by = v_actor, approved_at = p_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'priceListApproved', 'priceList', p_id::text,
            jsonb_build_object('scope', case when l.contract_id is null then 'general' else 'contract' end, 'contract_id', l.contract_id,
                               'version', l.version, 'effective_on', l.effective_on, 'valid_from', v_from,
                               'before', core.price_list_content(v_before), 'after', core.price_list_content(p_id)));
  return p_id;
end $$;

-- R206: the grid that prices for this company (null: a guest or an individual) and this arrival zone at `p_at`. The contract's grid, else the
-- general one; ONE grid, whole (core.price_list_rows).
create function core.price_grid_at(p_company uuid, p_zone uuid, p_at timestamptz)
  returns table (list_id uuid, list_valid_from timestamptz, fee_distance bigint, fee_weight_g integer, fee_per_kg bigint, fee_fragile bigint,
                 service text, packaging boolean, amount bigint, zone uuid)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_contract uuid;
  v_list uuid;
begin
  if p_company is not null and not coalesce(core.app_role() in ('agent', 'operations', 'admin')
       or (core.app_role() = 'merchant' and core.app_company_id() = p_company), false) then
    raise exception 'forbidden: not the prices of this company' using errcode = 'insufficient_privilege';
  end if;
  if p_company is not null then
    select k.id into v_contract from core.contracts k
     where k.company_id = p_company and k.approved_at <= p_at and (k.ended_at is null or k.ended_at > p_at)
     order by k.approved_at desc limit 1;
    if v_contract is not null then v_list := core.price_scope_current(v_contract, p_at); end if;
  end if;
  if v_list is null then v_list := core.price_scope_current(null, p_at); end if;
  return query select * from core.price_list_rows(v_list, p_zone);
end $$;

-- R206, DR06: the grid an order was priced on, for the staff who edit it (logistics among them). The order says which one; an order without
-- one is priced on the general grid of its creation instant.
create function core.price_grid_of_order(p_order uuid, p_zone uuid)
  returns table (list_id uuid, list_valid_from timestamptz, fee_distance bigint, fee_weight_g integer, fee_per_kg bigint, fee_fragile bigint,
                 service text, packaging boolean, amount bigint, zone uuid)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_list uuid;
begin
  if not coalesce(core.app_role() in ('agent', 'operations', 'logistics', 'admin'), false) then
    raise exception 'forbidden: not the grid of this order' using errcode = 'insufficient_privilege';
  end if;
  select coalesce(o.price_list_id, core.price_scope_current(null, o.created_at)) into v_list from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return query select * from core.price_list_rows(v_list, p_zone);
end $$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('core.price_lists', 'select', false);
select core.protect('core.prices', 'select', false);
-- core.prices was a reference table: the worker and the read-only login read no grid (a contract grid is a commercial secret).
revoke select on core.prices from fastgo_readonly, fastgo_worker;
create policy price_lists_select on core.price_lists for select to fastgo_app
  using ((select core.actor_has('management', 'operations', 'accountant', 'admin')));
create policy prices_select on core.prices for select to fastgo_app
  using ((select core.actor_has('management', 'operations', 'accountant', 'admin')));

grant select, insert on core.price_lists, core.prices to fastgo_invoice_writer;
grant update (status, valid_from, approved_by, approved_at) on core.price_lists to fastgo_invoice_writer;
create policy price_writer_all on core.price_lists for all to fastgo_invoice_writer using (true) with check (true);
create policy price_writer_all on core.prices for all to fastgo_invoice_writer using (true) with check (true);
grant select (id) on core.zones to fastgo_invoice_writer;
grant select (code, active) on core.services to fastgo_invoice_writer;
-- core.orders: the app writes the grid with the order and the API never returns it; `price_grid_of_order` reads it (the id is the writer's since 0063).
grant insert (price_list_id) on core.orders to fastgo_app;
grant select (price_list_id) on core.orders to fastgo_readonly;
grant select (price_list_id, created_at) on core.orders to fastgo_invoice_writer;

revoke execute on function core.price_scope_current(uuid, timestamptz) from public;
revoke execute on function core.price_list_content(uuid) from public;
revoke execute on function core.price_list_rows(uuid, uuid) from public;
revoke execute on function core.price_grid_of_order(uuid, uuid) from public;
revoke execute on function core.create_price_list(uuid, date, jsonb, jsonb, timestamptz) from public;
revoke execute on function core.approve_price_list(uuid, timestamptz) from public;
revoke execute on function core.price_grid_at(uuid, uuid, timestamptz) from public;
grant execute on function core.price_scope_current(uuid, timestamptz) to fastgo_app, fastgo_invoice_writer;
grant execute on function core.price_list_content(uuid) to fastgo_app, fastgo_invoice_writer;
grant execute on function core.create_price_list(uuid, date, jsonb, jsonb, timestamptz) to fastgo_app;
grant execute on function core.approve_price_list(uuid, timestamptz) to fastgo_app;
grant execute on function core.price_grid_at(uuid, uuid, timestamptz) to fastgo_app;
grant execute on function core.price_list_rows(uuid, uuid) to fastgo_invoice_writer;
grant execute on function core.price_grid_of_order(uuid, uuid) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer;
alter function core.create_price_list(uuid, date, jsonb, jsonb, timestamptz) owner to fastgo_invoice_writer;
alter function core.approve_price_list(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.price_grid_at(uuid, uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.price_grid_of_order(uuid, uuid) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;
