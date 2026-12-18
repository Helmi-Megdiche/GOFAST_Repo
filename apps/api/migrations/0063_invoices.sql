-- INV1 (FIN-01, R601 R602 R603, ESP-05; numbered 0063: main's highest is 0061, another open PR takes 0062): the invoice of an order.
--
-- * R601: the invoice is created by the database, in the transaction that ends the order (delivered, partially delivered, returned, canceled with a
--   fee). A DEFERRABLE INITIALLY DEFERRED constraint trigger on core.orders fires at COMMIT, so it sees the return charges (R605) and the cancel fee
--   written later in the same transaction.
-- * R603: numbers FAC-AAAA-NNNNNNN, continuous per year with no gap. One counter row per (kind, year), incremented in the transaction of the invoice
--   (never a sequence: a sequence skips on rollback). The year is the year of `issued_at` in Africa/Tunis.
-- * R602: an issued invoice never changes. No app role has UPDATE or DELETE, and a guard trigger refuses both for everyone (the owner included);
--   only `status` and `due_millimes` may change later (INV3, by a definer).
-- * VAT and stamp are NULL until the accountant answers (reponses-gofast.md:30): copied from the order's lines, never computed here.
--
-- RV-21: the app reads under RLS and writes nothing. The one writer is `gestion.issue_invoice`, owned by the NOLOGIN role fastgo_invoice_writer
-- (same pattern as 0035). PROVISIONAL choices are marked `PROVISIONAL (INV1)`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.invoices (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  customer_id uuid not null references core.accounts (id),
  company_id uuid references core.companies (id),
  -- A per-order invoice (R601) names its order; the monthly invoice of FIN-02 will have none. One invoice per order.
  source_order_id uuid unique references core.orders (id),
  issued_at timestamptz not null,
  net_millimes bigint not null,
  vat_millimes bigint,
  stamp_millimes bigint,
  total_millimes bigint not null,
  due_millimes bigint not null,
  status text not null default 'unpaid',
  -- The buyer as written when the invoice is issued (R602, T37): never read again from the account.
  buyer_name text not null,
  buyer_address text,
  buyer_tax_number text,
  created_at timestamptz not null default now(),
  constraint invoices_number_format check (number ~ '^FAC-[0-9]{4}-[0-9]{7}$'),
  constraint invoices_status check (status in ('unpaid', 'partial', 'paid')),
  -- NULL passes a CHECK, so the nullable amounts are tested with IS NULL on purpose (RV-23).
  constraint invoices_amounts check (net_millimes >= 0 and (vat_millimes is null or vat_millimes >= 0)
    and (stamp_millimes is null or stamp_millimes >= 0) and total_millimes >= 0 and due_millimes >= 0),
  constraint invoices_total check (total_millimes = net_millimes + coalesce(vat_millimes, 0) + coalesce(stamp_millimes, 0)),
  constraint invoices_due check (due_millimes <= total_millimes),
  constraint invoices_buyer_name check (btrim(buyer_name) <> '')
);
create index invoices_issued on gestion.invoices (issued_at desc, id desc);
create index invoices_customer on gestion.invoices (customer_id, issued_at desc);
create index invoices_company on gestion.invoices (company_id, issued_at desc) where company_id is not null;

create table gestion.invoice_lines (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references gestion.invoices (id),
  order_id uuid not null references core.orders (id),
  -- Written at issue: a back-office role that does not read orders (accountant, management) still shows the code (R602).
  tracking_number text not null,
  kind text not null,
  parcel_id uuid references core.parcels (id),
  parcel_index integer,
  service text not null,
  net_millimes bigint not null,
  vat_rate integer,
  constraint invoice_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee')),
  constraint invoice_lines_net check (net_millimes >= 0),
  constraint invoice_lines_vat_rate check (vat_rate is null or vat_rate between 0 and 10000),
  constraint invoice_lines_parcel_index check (parcel_index is null or parcel_index >= 1),
  -- A returnFee names its parcel; the other kinds are about the whole order.
  constraint invoice_lines_parcel check ((kind = 'returnFee') = (parcel_index is not null))
);
create index invoice_lines_invoice on gestion.invoice_lines (invoice_id);

-- R603: one row per (kind, year). `last_number` is the last number given.
create table gestion.invoice_counters (
  kind text not null,
  year integer not null,
  last_number integer not null,
  primary key (kind, year),
  constraint invoice_counters_kind check (kind = 'invoice'),
  constraint invoice_counters_last check (last_number >= 1)
);

-- R602: the guard. UPDATE may change `status` and `due_millimes` only; DELETE is never allowed.
create function gestion.invoices_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: an issued invoice is never deleted' using errcode = 'restrict_violation';
  end if;
  if (new.id, new.number, new.customer_id, new.company_id, new.source_order_id, new.issued_at, new.net_millimes, new.vat_millimes,
      new.stamp_millimes, new.total_millimes, new.buyer_name, new.buyer_address, new.buyer_tax_number, new.created_at)
     is distinct from
     (old.id, old.number, old.customer_id, old.company_id, old.source_order_id, old.issued_at, old.net_millimes, old.vat_millimes,
      old.stamp_millimes, old.total_millimes, old.buyer_name, old.buyer_address, old.buyer_tax_number, old.created_at) then
    raise exception 'R602: an issued invoice never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger invoices_guard before update or delete on gestion.invoices
  for each row execute function gestion.invoices_guard();

create function gestion.invoice_lines_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: the lines of an issued invoice never change' using errcode = 'restrict_violation';
end $$;
create trigger invoice_lines_guard before update or delete on gestion.invoice_lines
  for each row execute function gestion.invoice_lines_guard();
-- TRUNCATE is not a row event: a statement trigger closes it too.
create function gestion.invoices_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: an issued invoice is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger invoices_no_truncate before truncate on gestion.invoices
  for each statement execute function gestion.invoices_no_truncate();
create trigger invoice_lines_no_truncate before truncate on gestion.invoice_lines
  for each statement execute function gestion.invoice_lines_guard();

-- ---- the issue ---------------------------------------------------------------------------------------------------------------------
-- Builds the invoice of one ended order, at `p_at`. Returns its id, or NULL when the order has none (see the skips). Idempotent: an order that
-- has its invoice is left alone (no number is taken). The caller holds the order's row lock (it updated the row), so two calls for one order
-- cannot overlap.
create function gestion.issue_invoice(p_order uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  o record;
  v_existing uuid;
  v_year integer;
  v_n integer;
  v_id uuid;
  v_net bigint;
  v_vat bigint;
  v_stamp bigint;
  v_name text;
  v_address text;
  v_tax text;
  v_customer uuid;
  v_fee bigint;
  r record;
begin
  select id, tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, status, lines, total_millimes,
         cancel_fee, cancel_fee_millimes
    into o from core.orders where id = p_order;
  if not found then return null; end if;
  select id into v_existing from gestion.invoices where source_order_id = p_order;
  if found then return v_existing; end if;
  -- Orders paid on account are billed by the monthly invoice (FIN-02, not built): no per-order invoice.
  if o.payment_mode = 'account' then return null; end if;
  -- PROVISIONAL (INV1): `lost` has no invoice (nothing was delivered, no fee in the cahier).
  if o.status not in ('delivered', 'partially_delivered', 'returned', 'canceled') then return null; end if;
  -- R601 "canceled with a fee": only `applies`. PROVISIONAL (INV1): a fee of 0 gives no invoice; `backOfficeDecides` waits for the decision.
  if o.status = 'canceled' and (o.cancel_fee is distinct from 'applies' or coalesce(o.cancel_fee_millimes, 0) = 0) then return null; end if;

  -- PROVISIONAL (INV1): the customer is the account that owns the order. A company order has no owner account: its customer is the account
  -- that created it ONLY when that account is a current member of the company (a phone order, BO-04, is created by staff: review of #348),
  -- else the company's oldest member (`created_by` is also emptied when its account is erased). With none of them the order has NO invoice:
  -- ending an order must never fail on billing (the case is reported in the open questions of INV1).
  if o.owner_company_id is null then
    v_customer := o.owner_account_id;
  else
    select m.account_id into v_customer from core.company_members m
      where m.company_id = o.owner_company_id and m.account_id = o.created_by;
    if v_customer is null then
      select m.account_id into v_customer from core.company_members m
        where m.company_id = o.owner_company_id order by m.created_at, m.account_id limit 1;
    end if;
  end if;
  if v_customer is null then return null; end if;

  if o.owner_company_id is not null then
    select c.legal_name, c.tax_number, a.line into v_name, v_tax, v_address
      from core.companies c left join core.addresses a on a.id = c.billing_address_id where c.id = o.owner_company_id;
  else
    -- PROVISIONAL (INV1): an account with no name is billed as '-' (never its phone: the snapshot outlives a closed account, R105).
    select nullif(btrim(full_name), '') into v_name from core.accounts where id = v_customer;
    v_address := null;
    v_tax := null;
  end if;
  if v_name is null or btrim(v_name) = '' then v_name := '-'; end if;

  v_year := extract(year from p_at at time zone 'Africa/Tunis')::integer;
  -- R603: the counter row is locked by this statement until the transaction ends; a rollback gives the number back.
  insert into gestion.invoice_counters (kind, year, last_number) values ('invoice', v_year, 1)
    on conflict (kind, year) do update set last_number = gestion.invoice_counters.last_number + 1
    returning last_number into v_n;

  if o.status = 'canceled' then
    v_net := o.cancel_fee_millimes;
  elsif o.lines is null then
    v_net := o.total_millimes;
  else
    -- PROVISIONAL (INV1): the freight is every line but VAT and stamp (a discount line included); a line with no amount counts 0.
    select greatest(coalesce(sum((l ->> 'millimes')::bigint) filter (where l ->> 'kind' not in ('vat', 'stamp')), 0), 0),
           max((l ->> 'millimes')::bigint) filter (where l ->> 'kind' = 'vat'),
           max((l ->> 'millimes')::bigint) filter (where l ->> 'kind' = 'stamp')
      into v_net, v_vat, v_stamp from jsonb_array_elements(o.lines) as l;
  end if;
  v_fee := 0;
  if o.status <> 'canceled' then
    select coalesce(sum(rc.amount_millimes), 0) into v_fee from core.return_charges rc where rc.order_id = p_order;
  end if;

  insert into gestion.invoices (number, customer_id, company_id, source_order_id, issued_at, net_millimes, vat_millimes, stamp_millimes,
                                total_millimes, due_millimes, buyer_name, buyer_address, buyer_tax_number)
    values ('FAC-' || v_year::text || '-' || lpad(v_n::text, 7, '0'), v_customer, o.owner_company_id, p_order, p_at,
            v_net + v_fee, v_vat, v_stamp, v_net + v_fee + coalesce(v_vat, 0) + coalesce(v_stamp, 0),
            v_net + v_fee + coalesce(v_vat, 0) + coalesce(v_stamp, 0), v_name, v_address, v_tax)
    returning id into v_id;

  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
    values (v_id, p_order, o.tracking_number, case when o.status = 'canceled' then 'cancelFee' else 'freight' end, o.service, v_net);
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes)
    select v_id, p_order, o.tracking_number, 'returnFee', rc.parcel_id, pp.idx, o.service, rc.amount_millimes
      from core.return_charges rc
      join (select id, (row_number() over (order by position nulls last, id))::integer as idx from core.parcels where order_id = p_order) pp
        on pp.id = rc.parcel_id
     where rc.order_id = p_order and o.status <> 'canceled'
     order by pp.idx;
  return v_id;
end $$;

-- The trigger. The WHEN clause is the cheap test; the function reads the order again at COMMIT (its state may have moved on).
create function gestion.orders_invoice() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if old.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    -- The time of the invoice is `ended_at`: set by core.orders_touch to the API clock when an order definer ended the order (RV-08), else now().
    perform gestion.issue_invoice(new.id, (select ended_at from core.orders where id = new.id));
  end if;
  return null;
end $$;
create constraint trigger orders_invoice after update of status on core.orders
  deferrable initially deferred for each row
  when (old.status is distinct from new.status and new.status in ('delivered', 'partially_delivered', 'returned', 'canceled'))
  execute function gestion.orders_invoice();

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('gestion.invoices', 'select', false);
select core.protect('gestion.invoice_lines', 'select', false);
-- The counter is the writer's alone: the app has no right on it.
alter table gestion.invoice_counters enable row level security;
alter table gestion.invoice_counters force row level security;
revoke all on gestion.invoice_counters from public;

-- DR25, EX09: staff with a right on finance read all; a merchant reads the company's invoices; an individual reads their own (a company's
-- invoice carries the buyer's account too, but a merchant account is never an individual). Another's invoice is simply not there (404).
create policy invoices_select on gestion.invoices for select to fastgo_app
  using (core.staff_reads_finance()
         or (company_id is not null and company_id = (select core.app_company_id()))
         or (company_id is null and customer_id = (select core.app_user_id())));
create policy invoice_lines_select on gestion.invoice_lines for select to fastgo_app
  using (exists (select 1 from gestion.invoices i where i.id = invoice_id));

-- ---- fastgo_invoice_writer: what the definers need ---------------------------------------------------------------------------------
grant usage on schema core, gestion to fastgo_invoice_writer;
grant select, insert on gestion.invoices, gestion.invoice_lines to fastgo_invoice_writer;
grant select, insert, update on gestion.invoice_counters to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.invoices for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.invoice_lines for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.invoice_counters for all to fastgo_invoice_writer using (true) with check (true);

grant select (id, tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, status, lines, total_millimes,
              cancel_fee, cancel_fee_millimes, ended_at) on core.orders to fastgo_invoice_writer;
create policy invoice_writer_select on core.orders for select to fastgo_invoice_writer using (true);
grant select (id, order_id, position) on core.parcels to fastgo_invoice_writer;
create policy invoice_writer_select on core.parcels for select to fastgo_invoice_writer using (true);
grant select (parcel_id, order_id, amount_millimes) on core.return_charges to fastgo_invoice_writer;
create policy invoice_writer_select on core.return_charges for select to fastgo_invoice_writer using (true);
grant select (id, full_name) on core.accounts to fastgo_invoice_writer;
create policy invoice_writer_select on core.accounts for select to fastgo_invoice_writer using (true);
grant select (id, legal_name, tax_number, billing_address_id) on core.companies to fastgo_invoice_writer;
create policy invoice_writer_select on core.companies for select to fastgo_invoice_writer using (true);
grant select (company_id, account_id, created_at) on core.company_members to fastgo_invoice_writer;
create policy invoice_writer_select on core.company_members for select to fastgo_invoice_writer using (true);
grant select (id, line) on core.addresses to fastgo_invoice_writer;
create policy invoice_writer_select on core.addresses for select to fastgo_invoice_writer using (true);

revoke execute on function gestion.issue_invoice(uuid, timestamptz) from public;
revoke execute on function gestion.orders_invoice() from public;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_invoice_writer;
alter function gestion.issue_invoice(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.orders_invoice() owner to fastgo_invoice_writer;
revoke create on schema core, gestion from fastgo_invoice_writer;
