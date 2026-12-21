-- MER2 (FIN-02, R601 R602 R603, D10; numbered 0072: main's highest is 0070, another open PR takes 0071): the monthly grouped invoice of a merchant.
--
-- * R601 ("la facture ou la ligne mensuelle se crée seule à la fin du service, y compris retour ou annulation avec frais"): an order paid on account
--   that ends adds its lines to its company's DRAFT of the Africa/Tunis month of `ended_at`, in the same commit (the deferred trigger of 0063).
-- * FIN-02 ("avec contrôle du comptable"): the accountant issues a draft once its month is over; it becomes an invoice.
-- * R602: an issued draft and its invoice never change. R603: the number comes from the SAME counter as the per-order invoices, with no gap.
-- * VAT and stamp: copied, never computed (reponses-gofast.md:30).
--
-- RV-21: the app reads under RLS and writes nothing. The writers are definers owned by the NOLOGIN role fastgo_invoice_writer (0063).
-- Choices marked `PROVISIONAL (MER2)` are the team's, not the cahier's.
-- PROVISIONAL (MER2): orders on account that ended BEFORE this migration are not gathered (nothing is in production).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.invoice_drafts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.companies (id),
  -- The month in Africa/Tunis (D10: monthly).
  period text not null,
  status text not null default 'open',
  invoice_id uuid unique references gestion.invoices (id),
  issued_by uuid references core.accounts (id),
  issued_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint invoice_drafts_one_per_month unique (company_id, period),
  constraint invoice_drafts_period check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  constraint invoice_drafts_status check (status in ('open', 'issued')),
  -- NULL passes a CHECK, so the optional columns are tested with IS NULL on purpose (RV-23).
  constraint invoice_drafts_issue check ((invoice_id is not null and issued_by is not null and issued_at is not null) = (status = 'issued')
    and (invoice_id is null) = (issued_by is null) and (invoice_id is null) = (issued_at is null))
);
create index invoice_drafts_period_order on gestion.invoice_drafts (period, company_id);

-- The same shape as invoice_lines, plus the order's copied VAT on its freight line. `position` is the order of insertion.
create table gestion.invoice_draft_lines (
  id uuid primary key default gen_random_uuid(),
  position bigint generated always as identity,
  draft_id uuid not null references gestion.invoice_drafts (id),
  order_id uuid not null references core.orders (id),
  tracking_number text not null,
  kind text not null,
  parcel_id uuid references core.parcels (id),
  parcel_index integer,
  service text not null,
  net_millimes bigint not null,
  vat_rate integer,
  vat_millimes bigint,
  constraint invoice_draft_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee')),
  constraint invoice_draft_lines_net check (net_millimes >= 0 and (vat_millimes is null or vat_millimes >= 0)),
  constraint invoice_draft_lines_vat_rate check (vat_rate is null or vat_rate between 0 and 10000),
  constraint invoice_draft_lines_parcel_index check (parcel_index is null or parcel_index >= 1),
  constraint invoice_draft_lines_parcel check ((kind = 'returnFee') = (parcel_index is not null))
);
create index invoice_draft_lines_draft on gestion.invoice_draft_lines (draft_id, position);
-- An order is in ONE draft only: it has one freight or cancel line, anywhere.
create unique index invoice_draft_lines_order on gestion.invoice_draft_lines (order_id) where kind in ('freight', 'cancelFee');

-- R602: an open draft gathers lines and is issued once; an issued one is frozen. Never deleted.
create function gestion.invoice_drafts_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: an invoice draft is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'open' then
      raise exception 'R602: an invoice draft is born open' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if old.status = 'issued' then
    raise exception 'R602: an issued draft never changes' using errcode = 'restrict_violation';
  end if;
  if (new.id, new.company_id, new.period, new.created_at) is distinct from (old.id, old.company_id, old.period, old.created_at) then
    raise exception 'R602: the company and the month of a draft never change' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger invoice_drafts_guard before insert or update or delete on gestion.invoice_drafts
  for each row execute function gestion.invoice_drafts_guard();
create function gestion.invoice_drafts_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: an invoice draft is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger invoice_drafts_no_truncate before truncate on gestion.invoice_drafts
  for each statement execute function gestion.invoice_drafts_no_truncate();
create function gestion.invoice_draft_lines_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'INSERT' then
    -- The draft is open and stays so until the commit: an issue of it waits for this line.
    perform 1 from gestion.invoice_drafts k where k.id = new.draft_id and k.status = 'open' for share;
    if not found then
      raise exception 'R602: a line is only added to an open draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  raise exception 'R602: the lines of an invoice draft never change' using errcode = 'restrict_violation';
end $$;
create trigger invoice_draft_lines_guard before insert or update or delete on gestion.invoice_draft_lines
  for each row execute function gestion.invoice_draft_lines_guard();
create trigger invoice_draft_lines_no_truncate before truncate on gestion.invoice_draft_lines
  for each statement execute function gestion.invoice_draft_lines_guard();

-- The totals of a draft, for the reads of the API and for its issue: ONE source. The VAT is the sum of the freight lines' copied VAT, kept only when
-- every freight line has one (null with no freight line or one without): a return or cancel fee never carries VAT (0063). Never computed.
-- Invoker's rights: the caller's RLS applies.
create function gestion.invoice_draft_totals(p_draft uuid, out order_count bigint, out net bigint, out vat bigint)
  language sql stable set search_path = pg_catalog as $$
  select count(distinct l.order_id), sum(l.net_millimes)::bigint,
         case when count(l.vat_millimes) filter (where l.kind = 'freight') = count(*) filter (where l.kind = 'freight')
              then (sum(l.vat_millimes) filter (where l.kind = 'freight'))::bigint end
    from gestion.invoice_draft_lines l where l.draft_id = p_draft
$$;

-- ---- the invoice of a month -----------------------------------------------------------------------------------------------------------
-- A monthly invoice has no order: it names its month and its due date. A per-order invoice has neither.
alter table gestion.invoices add column period text, add column due_on date;
alter table gestion.invoices add constraint invoices_period_format check (period is null or period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
alter table gestion.invoices add constraint invoices_monthly check ((period is null) = (source_order_id is not null)
  and (period is null) = (due_on is null));
-- The order of the lines of a monthly invoice (the draft's). NULL on a per-order invoice, which is sorted by kind and parcel.
alter table gestion.invoice_lines add column position integer;

-- 0063's guard, plus the two new columns.
create or replace function gestion.invoices_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: an issued invoice is never deleted' using errcode = 'restrict_violation';
  end if;
  if (new.id, new.number, new.customer_id, new.company_id, new.source_order_id, new.issued_at, new.net_millimes, new.vat_millimes,
      new.stamp_millimes, new.total_millimes, new.buyer_name, new.buyer_address, new.buyer_tax_number, new.created_at, new.period, new.due_on)
     is distinct from
     (old.id, old.number, old.customer_id, old.company_id, old.source_order_id, old.issued_at, old.net_millimes, old.vat_millimes,
      old.stamp_millimes, old.total_millimes, old.buyer_name, old.buyer_address, old.buyer_tax_number, old.created_at, old.period, old.due_on) then
    raise exception 'R602: an issued invoice never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

-- ---- R601: the lines of an ended order on account ----------------------------------------------------------------------------------------
-- Same states, skips and arithmetic as gestion.issue_invoice (0063). Idempotent per order. It never fails for a business reason: ending an order must
-- never fail on billing. The caller holds the order's row lock. Returns the draft, or NULL when the order bills nothing here.
create function gestion.add_to_invoice_draft(p_order uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  o record;
  v_at timestamptz := coalesce(p_at, now());
  v_period text;
  v_draft uuid;
  v_net bigint;
  v_vat bigint;
begin
  select id, tracking_number, owner_company_id, service, payment_mode, status, lines, total_millimes, cancel_fee, cancel_fee_millimes
    into o from core.orders where id = p_order;
  if not found or o.payment_mode <> 'account' or o.owner_company_id is null then return null; end if;
  select l.draft_id into v_draft from gestion.invoice_draft_lines l where l.order_id = p_order limit 1;
  if found then return v_draft; end if;
  if o.status not in ('delivered', 'partially_delivered', 'returned', 'canceled') then return null; end if;
  if o.status = 'canceled' and (o.cancel_fee is distinct from 'applies' or coalesce(o.cancel_fee_millimes, 0) = 0) then return null; end if;

  -- The month's draft, its row locked until the commit: an issue of the same draft waits, or has won and is seen here as `issued`.
  -- PROVISIONAL (MER2): when that month is already issued, the lines go to the next open month.
  v_period := to_char(v_at at time zone 'Africa/Tunis', 'YYYY-MM');
  loop
    insert into gestion.invoice_drafts (company_id, period, created_at, updated_at) values (o.owner_company_id, v_period, v_at, v_at)
      on conflict (company_id, period) do update set updated_at = greatest(gestion.invoice_drafts.updated_at, excluded.updated_at)
        where gestion.invoice_drafts.status = 'open'
      returning id into v_draft;
    exit when v_draft is not null;
    v_period := to_char((v_period || '-01')::date + interval '1 month', 'YYYY-MM');
  end loop;

  if o.status = 'canceled' then
    v_net := o.cancel_fee_millimes;
  elsif o.lines is null then
    v_net := o.total_millimes;
  else
    -- PROVISIONAL (MER2): the order's stamp is not carried over (a stamp is due per invoice); its VAT is copied.
    select greatest(coalesce(sum((l ->> 'millimes')::bigint) filter (where l ->> 'kind' not in ('vat', 'stamp')), 0), 0),
           max((l ->> 'millimes')::bigint) filter (where l ->> 'kind' = 'vat')
      into v_net, v_vat from jsonb_array_elements(o.lines) as l;
  end if;

  insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes, vat_millimes)
    values (v_draft, p_order, o.tracking_number, case when o.status = 'canceled' then 'cancelFee' else 'freight' end, o.service, v_net, v_vat);
  insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes)
    select v_draft, p_order, o.tracking_number, 'returnFee', rc.parcel_id, pp.idx, o.service, rc.amount_millimes
      from core.return_charges rc
      join (select id, (row_number() over (order by position nulls last, id))::integer as idx from core.parcels where order_id = p_order) pp
        on pp.id = rc.parcel_id
     where rc.order_id = p_order and o.status <> 'canceled'
     order by pp.idx;
  return v_draft;
end $$;

-- 0063's trigger, now sending an order on account to the draft. Dropped and created: the function is fastgo_invoice_writer's.
drop trigger orders_invoice on core.orders;
drop function gestion.orders_invoice();
create function gestion.orders_invoice() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_at timestamptz;
  v_mode text;
begin
  if old.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    -- The time of the invoice is `ended_at`: set by core.orders_touch to the API clock when an order definer ended the order (RV-08), else now().
    select ended_at, payment_mode into v_at, v_mode from core.orders where id = new.id;
    if v_mode = 'account' then
      perform gestion.add_to_invoice_draft(new.id, v_at);
    else
      perform gestion.issue_invoice(new.id, v_at);
    end if;
  end if;
  return null;
end $$;
create constraint trigger orders_invoice after update of status on core.orders
  deferrable initially deferred for each row
  when (old.status is distinct from new.status and new.status in ('delivered', 'partially_delivered', 'returned', 'canceled'))
  execute function gestion.orders_invoice();

-- ---- FIN-02: the accountant issues a month -----------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/invoices/invoice-drafts.repo.ts): 42501 wrong role, P0002 unknown, 55000 + hint alreadyIssued / periodOpen /
-- noContract / noBuyer. Lock order: the draft row first, then the counter. An ending account order takes only its draft, a cash order only the counter.
-- One transaction ending both kinds could take them in the other order and deadlock with an issue: the API ends one order per call.
create function gestion.issue_invoice_draft(p_draft uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  d record;
  v_terms integer;
  v_customer uuid;
  v_name text;
  v_address text;
  v_tax text;
  v_net bigint;
  v_vat bigint;
  v_year integer;
  v_n integer;
  v_id uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  -- The one actor check of the finance definers (0065): the STORED account, active and of this role (RV-19).
  v_actor := gestion.credit_note_actor('accountant');
  select k.id, k.company_id, k.period, k.status into d from gestion.invoice_drafts k where k.id = p_draft for update;
  if not found then raise exception 'draft not found' using errcode = 'no_data_found'; end if;
  if d.status = 'issued' then raise exception 'already issued' using errcode = '55000', hint = 'alreadyIssued'; end if;
  if p_at < (((d.period || '-01')::date + interval '1 month') at time zone 'Africa/Tunis') then
    raise exception 'the month is not over' using errcode = '55000', hint = 'periodOpen';
  end if;
  -- PROVISIONAL (MER2): the terms of the approved contract, else of the last one that was approved (a month billed after the contract ended).
  select k.payment_terms_days into v_terms from core.contracts k
    where k.company_id = d.company_id and k.approved_at is not null
    order by (k.status = 'approved') desc, k.approved_at desc, k.id desc limit 1;
  if not found then raise exception 'no contract' using errcode = '55000', hint = 'noContract'; end if;
  -- PROVISIONAL (MER2): the customer is the company's oldest member (the fallback of INV1).
  select m.account_id into v_customer from core.company_members m
    where m.company_id = d.company_id order by m.created_at, m.account_id limit 1;
  if v_customer is null then raise exception 'no member to bill' using errcode = '55000', hint = 'noBuyer'; end if;
  select c.legal_name, c.tax_number, a.line into v_name, v_tax, v_address
    from core.companies c left join core.addresses a on a.id = c.billing_address_id where c.id = d.company_id;
  if v_name is null or btrim(v_name) = '' then v_name := '-'; end if;

  -- The stamp is not given (reponses-gofast.md:30): PROVISIONAL (MER2): null.
  select t.net, t.vat into v_net, v_vat from gestion.invoice_draft_totals(p_draft) t;

  v_year := extract(year from p_at at time zone 'Africa/Tunis')::integer;
  insert into gestion.invoice_counters (kind, year, last_number) values ('invoice', v_year, 1)
    on conflict (kind, year) do update set last_number = gestion.invoice_counters.last_number + 1
    returning last_number into v_n;

  insert into gestion.invoices (number, customer_id, company_id, source_order_id, issued_at, net_millimes, vat_millimes, stamp_millimes,
                                total_millimes, due_millimes, buyer_name, buyer_address, buyer_tax_number, period, due_on)
    values ('FAC-' || v_year::text || '-' || lpad(v_n::text, 7, '0'), v_customer, d.company_id, null, p_at, v_net, v_vat, null,
            v_net + coalesce(v_vat, 0), v_net + coalesce(v_vat, 0), v_name, v_address, v_tax, d.period,
            (p_at at time zone 'Africa/Tunis')::date + v_terms)
    returning id into v_id;
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes, vat_rate, position)
    select v_id, l.order_id, l.tracking_number, l.kind, l.parcel_id, l.parcel_index, l.service, l.net_millimes, l.vat_rate,
           (row_number() over (order by l.position))::integer
      from gestion.invoice_draft_lines l where l.draft_id = p_draft;
  update gestion.invoice_drafts set status = 'issued', invoice_id = v_id, issued_by = v_actor, issued_at = p_at, updated_at = p_at
   where id = p_draft;
  return v_id;
end $$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('gestion.invoice_drafts', 'select', false);
select core.protect('gestion.invoice_draft_lines', 'select', false);
-- DR25: the staff who read invoices. PROVISIONAL (MER2): a draft is not an invoice, so a merchant does not see it.
create policy invoice_drafts_select on gestion.invoice_drafts for select to fastgo_app using (core.staff_reads_finance());
create policy invoice_draft_lines_select on gestion.invoice_draft_lines for select to fastgo_app using (core.staff_reads_finance());

grant select, insert on gestion.invoice_drafts, gestion.invoice_draft_lines to fastgo_invoice_writer;
grant update (status, invoice_id, issued_by, issued_at, updated_at) on gestion.invoice_drafts to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.invoice_drafts for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.invoice_draft_lines for all to fastgo_invoice_writer using (true) with check (true);

revoke execute on function gestion.invoice_draft_totals(uuid) from public;
grant execute on function gestion.invoice_draft_totals(uuid) to fastgo_app, fastgo_invoice_writer;
revoke execute on function gestion.add_to_invoice_draft(uuid, timestamptz) from public;
revoke execute on function gestion.orders_invoice() from public;
revoke execute on function gestion.issue_invoice_draft(uuid, timestamptz) from public;
grant execute on function gestion.issue_invoice_draft(uuid, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.add_to_invoice_draft(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.orders_invoice() owner to fastgo_invoice_writer;
alter function gestion.issue_invoice_draft(uuid, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
