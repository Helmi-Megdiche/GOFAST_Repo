-- MER5 (PRO-02, T08, EX08; numbered 0073: main's highest is 0072, MER2's monthly invoices): the reports of the order imports of a merchant.
--
-- One row per import and one per data line of the file: what `POST /v1/order-imports` answered, read again by `GET /v1/order-imports/{id}`.
-- The file itself is never stored. PROVISIONAL (MER5): the report keeps the recipient name and the city as written (to tell the lines apart on
-- screen, the refused ones included), for as long as the company's orders.
--
-- RV-21: the app reads under RLS (the members of the company only, EX08) and writes nothing. The writer is one definer owned by the NOLOGIN role
-- fastgo_order_writer: no new role, so nothing to run by hand on the servers.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.order_imports (
  id uuid primary key,
  company_id uuid not null references core.companies (id),
  account_id uuid not null references core.accounts (id),
  file_name text not null,
  dry_run boolean not null,
  created_at timestamptz not null,
  line_count integer not null,
  valid_count integer not null,
  refused_count integer not null,
  total_millimes bigint not null,
  constraint order_imports_name check (char_length(file_name) <= 255),
  constraint order_imports_counts check (line_count between 1 and 1000 and valid_count >= 0 and refused_count >= 0
    and valid_count + refused_count = line_count),
  constraint order_imports_total check (total_millimes >= 0)
);
create index order_imports_company on core.order_imports (company_id, created_at desc);

create table core.order_import_lines (
  import_id uuid not null references core.order_imports (id),
  line integer not null,
  status text not null,
  recipient_name text,
  city text,
  price_millimes bigint,
  order_id uuid references core.orders (id),
  tracking_number text,
  errors jsonb not null,
  primary key (import_id, line),
  constraint order_import_lines_line check (line >= 2),
  constraint order_import_lines_status check (status in ('valid', 'created', 'refused')),
  -- NULL passes a CHECK, so the optional columns are tested with IS NULL on purpose (RV-23).
  constraint order_import_lines_price check ((price_millimes is null) = (status = 'refused') and coalesce(price_millimes >= 0, true)),
  constraint order_import_lines_order check ((order_id is not null) = (status = 'created') and (tracking_number is null) = (order_id is null)),
  constraint order_import_lines_errors check (jsonb_typeof(errors) = 'array' and (errors <> '[]'::jsonb) = (status = 'refused'))
);

select core.protect('core.order_imports', 'select', false);
select core.protect('core.order_import_lines', 'select', false);
-- EX08: the company's own merchant session only (every other session has no company).
create policy order_imports_select on core.order_imports for select to fastgo_app
  using (company_id = (select core.app_company_id()));
-- The import of a line is itself read under the policy above.
create policy order_import_lines_select on core.order_import_lines for select to fastgo_app
  using (exists (select 1 from core.order_imports i where i.id = import_id));

grant select (id), insert on core.order_imports to fastgo_order_writer;
grant insert on core.order_import_lines to fastgo_order_writer;
create policy order_writer_all on core.order_imports for all to fastgo_order_writer using (true) with check (true);
create policy order_writer_all on core.order_import_lines for all to fastgo_order_writer using (true) with check (true);

-- The write of a report, whole, once. The caller is checked on the STORED account (RV-19): an active merchant who is a member of the company of
-- the session; a `created` line names an order of that company. The counts and the total come from the lines. A report that already exists is
-- left as it is (the retry of a call whose answer was lost).
create function core.record_order_import(p_id uuid, p_file_name text, p_dry_run boolean, p_at timestamptz, p_lines jsonb) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_company uuid := core.app_company_id();
begin
  if v_actor is null or v_company is null
     or not exists (select 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'merchant')
     or not exists (select 1 from core.company_members m where m.account_id = v_actor and m.company_id = v_company) then
    raise exception 'forbidden: not a merchant of this company' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as l(order_id uuid)
              where l.order_id is not null
                and not exists (select 1 from core.orders o where o.id = l.order_id and o.owner_company_id = v_company)) then
    raise exception 'forbidden: an order of another company' using errcode = 'insufficient_privilege';
  end if;
  insert into core.order_imports (id, company_id, account_id, file_name, dry_run, created_at, line_count, valid_count, refused_count, total_millimes)
  select p_id, v_company, v_actor, p_file_name, p_dry_run, p_at, count(*), count(*) filter (where l.status <> 'refused'),
         count(*) filter (where l.status = 'refused'), coalesce(sum(l.price_millimes), 0)
    from jsonb_to_recordset(p_lines) as l(status text, price_millimes bigint)
  on conflict (id) do nothing;
  if not found then return; end if;
  insert into core.order_import_lines (import_id, line, status, recipient_name, city, price_millimes, order_id, tracking_number, errors)
  select p_id, l.line, l.status, l.recipient_name, l.city, l.price_millimes, l.order_id, l.tracking_number, l.errors
    from jsonb_to_recordset(p_lines) as l(line integer, status text, recipient_name text, city text, price_millimes bigint, order_id uuid,
                                          tracking_number text, errors jsonb);
end $$;

revoke execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb) from public;
grant execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb) to fastgo_app;

grant create on schema core to fastgo_order_writer;
alter function core.record_order_import(uuid, text, boolean, timestamptz, jsonb) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
