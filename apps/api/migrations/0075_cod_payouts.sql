-- MER4 (PRO-04, FIN-08, R707, R708, D10, EX11, DR30; numbered 0075: main's highest is 0074, MER3's credit balance): the weekly COD payouts of a merchant.
--
-- * FIN-08: on or after the Tuesday `payout_on`, the accountant prepares one payout per company: every delivered parcel of its orders whose COD
--   the driver collected and whose cash session the cashier counted before `payout_on` 00:00 Africa/Tunis, and that is on no payout yet. A parcel
--   is on one payout only (cahier data model). The accountant then records the bank or postal transfer (D10).
-- * R707: when the company's approved contract says so (`cod_offsets_overdue`), its overdue invoices are taken from the COD, oldest due date
--   first, each as a `codPayout` payment of the invoice. A payout and such a payment are never undone.
-- * R708: the COD is the merchant's money: no invoice, no invoice line, no revenue is made here.
-- * Fees are 0 on every parcel (Helmi, 21 Dec 2026): the freight of an order on account stays on the monthly invoice.
--
-- RV-21: the app reads under RLS and writes nothing. The writers are definers owned by the existing NOLOGIN role fastgo_invoice_writer.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the contract says whether overdue invoices are taken -------------------------------------------------------------------------
alter table core.contracts add column cod_offsets_overdue boolean not null default false;
-- 0068's guard, plus the new column in the terms that never change.
create or replace function core.contracts_guard() returns trigger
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
  if (new.id, new.company_id, new.credit_limit_millimes, new.payment_terms_days, new.cod_cycle, new.created_by, new.created_at, new.cod_offsets_overdue)
     is distinct from
     (old.id, old.company_id, old.credit_limit_millimes, old.payment_terms_days, old.cod_cycle, old.created_by, old.created_at, old.cod_offsets_overdue) then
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

-- 0068's create, plus the new term. The signature changes, so the old one is dropped.
drop function core.create_contract(uuid, bigint, integer, text, timestamptz);
create function core.create_contract(p_company uuid, p_limit bigint, p_terms integer, p_cycle text, p_offsets boolean, p_at timestamptz)
  returns uuid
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
  insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, cod_offsets_overdue, created_by, created_at)
    values (p_company, p_limit, p_terms, p_cycle, coalesce(p_offsets, false), v_actor, p_at) returning id into v_id;
  return v_id;
end $$;

-- ---- the payouts ------------------------------------------------------------------------------------------------------------------
create table gestion.cod_payouts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.companies (id),
  payout_on date not null,
  period_from date not null,
  period_to date not null,
  status text not null,
  collected_millimes bigint not null,
  fees_millimes bigint not null,
  deducted_millimes bigint not null,
  net_millimes bigint not null,
  prepared_by uuid not null references core.accounts (id),
  prepared_at timestamptz not null,
  transferred_on date,
  transfer_reference text,
  transferred_by uuid references core.accounts (id),
  transferred_at timestamptz,
  constraint cod_payouts_one_per_tuesday unique (company_id, payout_on),
  constraint cod_payouts_tuesday check (extract(isodow from payout_on) = 2),
  constraint cod_payouts_period check (period_from = payout_on - 7 and period_to = payout_on - 1),
  constraint cod_payouts_status check (status in ('prepared', 'transferred', 'offset')),
  constraint cod_payouts_amounts check (collected_millimes >= 0 and fees_millimes >= 0 and deducted_millimes >= 0 and net_millimes >= 0),
  constraint cod_payouts_net check (net_millimes = collected_millimes - fees_millimes - deducted_millimes),
  constraint cod_payouts_offset check ((status = 'offset') = (net_millimes = 0)),
  -- NULL passes a CHECK, so the transfer columns are counted on purpose (RV-23): all four when transferred, none otherwise.
  constraint cod_payouts_transfer check (
    num_nonnulls(transferred_on, transfer_reference, transferred_by, transferred_at) = case when status = 'transferred' then 4 else 0 end),
  constraint cod_payouts_reference check (transfer_reference is null or btrim(transfer_reference) <> '')
);
create index cod_payouts_date on gestion.cod_payouts (payout_on desc);

-- The statement per parcel (R707). The barcode and the tracking number are written here: the accountant and management read no order (R602).
create table gestion.cod_payout_lines (
  payout_id uuid not null references gestion.cod_payouts (id),
  parcel_id uuid not null unique references core.parcels (id),
  cash_entry_id uuid not null unique references gestion.cash_entries (id),
  order_id uuid not null references core.orders (id),
  barcode text not null,
  tracking_number text not null,
  cod_millimes bigint not null,
  collected_millimes bigint not null,
  fee_millimes bigint not null,
  delivered_at timestamptz not null,
  constraint cod_payout_lines_cod check (cod_millimes >= 0),
  constraint cod_payout_lines_collected check (collected_millimes > 0),
  -- Helmi, 21 Dec 2026: no COD fee. A later migration lifts this when GOFAST names one.
  constraint cod_payout_lines_fee check (fee_millimes = 0)
);
create index cod_payout_lines_payout on gestion.cod_payout_lines (payout_id);

-- The overdue invoices a payout took (R707), as written when it was prepared: the statement reads them without reading the payments (DR26).
create table gestion.cod_payout_deductions (
  payout_id uuid not null references gestion.cod_payouts (id),
  invoice_id uuid not null references gestion.invoices (id),
  invoice_number text not null,
  due_on date not null,
  amount_millimes bigint not null,
  primary key (payout_id, invoice_id),
  constraint cod_payout_deductions_amount check (amount_millimes > 0)
);

-- A payout is born prepared or offset; only prepared -> transferred, setting the transfer columns and nothing else; never deleted.
create function gestion.cod_payouts_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'FIN-08: a COD payout is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status not in ('prepared', 'offset') then
      raise exception 'FIN-08: a COD payout is born prepared or offset' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if old.status <> 'prepared' or new.status <> 'transferred'
     or (new.id, new.company_id, new.payout_on, new.period_from, new.period_to, new.collected_millimes, new.fees_millimes,
         new.deducted_millimes, new.net_millimes, new.prepared_by, new.prepared_at)
        is distinct from
        (old.id, old.company_id, old.payout_on, old.period_from, old.period_to, old.collected_millimes, old.fees_millimes,
         old.deducted_millimes, old.net_millimes, old.prepared_by, old.prepared_at) then
    raise exception 'FIN-08: a COD payout only moves from prepared to transferred' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger cod_payouts_guard before insert or update or delete on gestion.cod_payouts
  for each row execute function gestion.cod_payouts_guard();
create function gestion.cod_payouts_append_only() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'FIN-08: % of a COD payout is never changed or deleted', tg_table_name using errcode = 'restrict_violation';
end $$;
create trigger cod_payouts_no_truncate before truncate on gestion.cod_payouts
  for each statement execute function gestion.cod_payouts_append_only();
create trigger cod_payout_lines_guard before update or delete on gestion.cod_payout_lines
  for each row execute function gestion.cod_payouts_append_only();
create trigger cod_payout_lines_no_truncate before truncate on gestion.cod_payout_lines
  for each statement execute function gestion.cod_payouts_append_only();
create trigger cod_payout_deductions_guard before update or delete on gestion.cod_payout_deductions
  for each row execute function gestion.cod_payouts_append_only();
create trigger cod_payout_deductions_no_truncate before truncate on gestion.cod_payout_deductions
  for each statement execute function gestion.cod_payouts_append_only();

-- ---- the codPayout payment (R707) -------------------------------------------------------------------------------------------------
alter table gestion.payments add column cod_payout_id uuid references gestion.cod_payouts (id);
alter table gestion.payments drop constraint payments_method, drop constraint payments_source, drop constraint payments_source_shape;
alter table gestion.payments
  add constraint payments_method check (method in ('cash', 'transfer', 'check', 'codOffset')),
  add constraint payments_source check (source in ('manual', 'cashSession', 'codPayout')),
  -- NULL passes a CHECK, so each side is tested with IS [NOT] NULL on purpose (RV-23). `codOffset` goes with `codPayout` only.
  add constraint payments_source_shape check (
    (source = 'manual' and entered_by is not null and cash_entry_id is null and cod_payout_id is null and method <> 'codOffset'
       and reference is not null and btrim(reference) <> '')
    or (source = 'cashSession' and entered_by is null and cash_entry_id is not null and cod_payout_id is null and method = 'cash')
    or (source = 'codPayout' and entered_by is null and cash_entry_id is null and reference is null and cod_payout_id is not null
       and method = 'codOffset'));
-- 0067's guard, plus the new column in what never changes, and no cancellation of a COD offset (the cancel definer's refusal, backed up).
create or replace function gestion.payments_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R608: a payment is never deleted (cancel it)' using errcode = 'restrict_violation';
  end if;
  if (new.id, new.invoice_id, new.amount_millimes, new.method, new.reference, new.paid_on, new.source, new.cash_entry_id, new.entered_by,
      new.entered_at, new.created_at, new.cod_payout_id)
     is distinct from
     (old.id, old.invoice_id, old.amount_millimes, old.method, old.reference, old.paid_on, old.source, old.cash_entry_id, old.entered_by,
      old.entered_at, old.created_at, old.cod_payout_id)
     or old.canceled_at is not null then
    raise exception 'R608: a payment never changes, only its cancellation is added' using errcode = 'restrict_violation';
  end if;
  if old.source = 'codPayout'
     and (new.canceled_at is not null or new.canceled_by is not null or new.cancel_reason is not null) then
    raise exception 'a COD offset is never canceled' using errcode = '55000', hint = 'codPayout';
  end if;
  return new;
end $$;

-- 0071's Payment, plus `cod_payout_id`; 0067's cancel, plus the refusal of a COD offset. Both are the writer's: dropped and made again.
drop function gestion.payment_json(uuid);
create function gestion.payment_json(p_payment uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', p.id,
    'invoice_id', p.invoice_id,
    'invoice_number', i.number,
    'customer_id', i.customer_id,
    'buyer_name', i.buyer_name,
    'amount_millimes', p.amount_millimes,
    'method', p.method,
    'reference', p.reference,
    'paid_on', p.paid_on,
    'source', p.source,
    'cash_session_id', e.session_id,
    'cod_payout_id', p.cod_payout_id,
    'collected_by', case when e.driver_id is null then null
                         else jsonb_build_object('id', e.driver_id, 'name', (select a.full_name from core.accounts a where a.id = e.driver_id)) end,
    'entered_by', case when p.entered_by is null then null
                       else jsonb_build_object('id', p.entered_by, 'name', (select a.full_name from core.accounts a where a.id = p.entered_by)) end,
    'entered_at', gestion.payment_ts(p.entered_at),
    'status', case when p.canceled_at is null then 'valid' else 'canceled' end,
    'canceled_at', gestion.payment_ts(p.canceled_at),
    'canceled_by', case when p.canceled_by is null then null
                        else jsonb_build_object('id', p.canceled_by, 'name', (select a.full_name from core.accounts a where a.id = p.canceled_by)) end,
    'cancel_reason', p.cancel_reason,
    'invoice_due_millimes', i.due_millimes,
    'invoice_status', i.status,
    'proof', case when f.payment_id is null then null
                  else jsonb_build_object('content_type', f.content_type, 'size_bytes', f.size_bytes,
                                          'uploaded_at', gestion.payment_ts(f.uploaded_at),
                                          'uploaded_by', jsonb_build_object('id', f.uploaded_by,
                                                                            'name', (select a.full_name from core.accounts a where a.id = f.uploaded_by))) end)
  from gestion.payments p
  join gestion.invoices i on i.id = p.invoice_id
  left join gestion.cash_entries e on e.id = p.cash_entry_id
  left join gestion.payment_proofs f on f.payment_id = p.id
  where p.id = p_payment
$$;

drop function gestion.cancel_payment(uuid, text, timestamptz);
create function gestion.cancel_payment(p_payment uuid, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_reason text := nullif(btrim(p_reason), '');
  v_invoice uuid;
  v_canceled timestamptz;
  v_source text;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if v_reason is null then raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select p.invoice_id, p.canceled_at, p.source into v_invoice, v_canceled, v_source from gestion.payments p where p.id = p_payment for update;
  if not found then return null; end if;
  -- MER4 (R707): a COD offset is never canceled, its payout is never undone.
  if v_source = 'codPayout' then
    raise exception 'a COD offset is never canceled' using errcode = '55000', hint = 'codPayout';
  end if;
  if v_canceled is not null then
    raise exception 'the payment is already canceled' using errcode = 'serialization_failure', hint = 'alreadyCanceled';
  end if;
  update gestion.payments set canceled_at = p_at, canceled_by = v_actor, cancel_reason = v_reason where id = p_payment;
  perform gestion.invoice_settle(v_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'paymentCanceled', 'payment', p_payment::text, jsonb_build_object('invoice_id', v_invoice, 'reason', v_reason));
  return gestion.payment_json(p_payment);
end $$;

-- ---- prepare (FIN-08, R707, R708) -----------------------------------------------------------------------------------------------------
-- Accountant only (the STORED role, 42501). Refusals: 22023 `notTuesday`; P0002 unknown company; 55000 `tooEarly` / `alreadyPrepared` /
-- `nothingToPay`. The advisory lock queues two prepares of one company, so the second sees the first one's lines; the unique parcel is the net.
-- A closed company is still owed its COD, so only its existence is asked.
create function gestion.create_cod_payout(p_company uuid, p_payout_on date, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_entries uuid[];
  v_collected bigint;
  v_fees bigint := 0;
  v_left bigint;
  v_take bigint;
  v_deducted bigint := 0;
  v_takes jsonb := '[]';
  v_id uuid;
  i record;
begin
  if p_at is null or p_payout_on is null then raise exception 'p_at and p_payout_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  if extract(isodow from p_payout_on) <> 2 then
    raise exception 'not a Tuesday' using errcode = 'invalid_parameter_value', hint = 'notTuesday';
  end if;
  if not exists (select 1 from core.companies c where c.id = p_company) then
    raise exception 'company not found' using errcode = 'no_data_found';
  end if;
  if p_payout_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the Tuesday is not there yet' using errcode = '55000', hint = 'tooEarly';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('codPayout:' || p_company::text, 0));
  if exists (select 1 from gestion.cod_payouts k where k.company_id = p_company and k.payout_on = p_payout_on) then
    raise exception 'already prepared' using errcode = '55000', hint = 'alreadyPrepared';
  end if;

  -- The set is read ONCE: the sums and the lines below are of exactly these entries.
  select array_agg(e.id), coalesce(sum(e.collected_millimes), 0) into v_entries, v_collected
    from gestion.cash_entries e
    join gestion.cash_sessions s on s.id = e.session_id
    join core.parcels p on p.id = e.parcel_id
    join core.orders o on o.id = e.order_id
   where e.kind = 'cod' and e.collected_millimes > 0 and p.status = 'handed_over' and o.owner_company_id = p_company
     -- A session not counted yet has `counted_at` NULL, which this comparison leaves out (RV-23).
     and s.counted_at < (p_payout_on::timestamp at time zone 'Africa/Tunis')
     and not exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id);
  if v_entries is null then raise exception 'nothing to pay' using errcode = '55000', hint = 'nothingToPay'; end if;

  v_left := v_collected - v_fees;
  if exists (select 1 from core.contracts k where k.company_id = p_company and k.status = 'approved' and k.cod_offsets_overdue) then
    -- Each invoice row is locked: a payment entered at the same time waits, or has won and its amount is seen here.
    for i in select v.id, v.number, v.due_on, v.due_millimes from gestion.invoices v
              where v.company_id = p_company and v.due_on < p_payout_on and v.due_millimes > 0 and v.status <> 'paid'
              order by v.due_on, v.number for update loop
      exit when v_left = 0;
      v_take := least(i.due_millimes, v_left);
      v_left := v_left - v_take;
      v_deducted := v_deducted + v_take;
      v_takes := v_takes || jsonb_build_object('id', i.id, 'number', i.number, 'due_on', i.due_on, 'amount', v_take);
    end loop;
  end if;

  insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
                                   deducted_millimes, net_millimes, prepared_by, prepared_at)
    values (p_company, p_payout_on, p_payout_on - 7, p_payout_on - 1, case when v_left = 0 then 'offset' else 'prepared' end,
            v_collected, v_fees, v_deducted, v_left, v_actor, p_at)
    returning id into v_id;
  insert into gestion.cod_payout_lines (payout_id, parcel_id, cash_entry_id, order_id, barcode, tracking_number, cod_millimes,
                                        collected_millimes, fee_millimes, delivered_at)
    select v_id, e.parcel_id, e.id, e.order_id, coalesce(p.barcode, ''), o.tracking_number, e.expected_millimes, e.collected_millimes, 0,
           e.collected_at
      from gestion.cash_entries e
      join core.parcels p on p.id = e.parcel_id
      join core.orders o on o.id = e.order_id
     where e.id = any (v_entries);

  for i in select (t ->> 'id')::uuid as id, t ->> 'number' as number, (t ->> 'due_on')::date as due_on, (t ->> 'amount')::bigint as amount
             from jsonb_array_elements(v_takes) t loop
    insert into gestion.cod_payout_deductions (payout_id, invoice_id, invoice_number, due_on, amount_millimes)
      values (v_id, i.id, i.number, i.due_on, i.amount);
    insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, cod_payout_id, entered_by, entered_at)
      values (i.id, i.amount, 'codOffset', null, p_payout_on, 'codPayout', v_id, null, p_at);
    perform gestion.invoice_settle(i.id);
  end loop;

  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'codPayoutPrepared', 'codPayout', v_id::text,
            jsonb_build_object('company_id', p_company, 'payout_on', p_payout_on, 'parcels', cardinality(v_entries),
                               'collected_millimes', v_collected, 'deducted_millimes', v_deducted, 'net_millimes', v_left));
  return v_id;
end $$;

-- ---- transfer (FIN-08, D10) -------------------------------------------------------------------------------------------------------
-- Accountant only. 22023 `required` (blank reference) / `futureDate`; P0002 unknown; 55000 `notPrepared`. The payout row is locked first.
create function gestion.transfer_cod_payout(p_id uuid, p_reference text, p_transferred_on date, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_ref text := nullif(btrim(p_reference), '');
  v_status text;
begin
  if p_at is null or p_transferred_on is null then raise exception 'p_at and p_transferred_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select k.status into v_status from gestion.cod_payouts k where k.id = p_id for update;
  if not found then raise exception 'payout not found' using errcode = 'no_data_found'; end if;
  if v_status <> 'prepared' then raise exception 'the payout is not prepared' using errcode = '55000', hint = 'notPrepared'; end if;
  if p_transferred_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the transfer day is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  update gestion.cod_payouts
     set status = 'transferred', transferred_on = p_transferred_on, transfer_reference = v_ref, transferred_by = v_actor, transferred_at = p_at
   where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'codPayoutTransferred', 'codPayout', p_id::text,
            jsonb_build_object('reference', v_ref, 'transferred_on', p_transferred_on));
  return p_id;
end $$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('gestion.cod_payouts', 'select', false);
select core.protect('gestion.cod_payout_lines', 'select', false);
select core.protect('gestion.cod_payout_deductions', 'select', false);
-- EX11: a merchant reads its own company's (for staff app_company_id() is NULL, which matches no row, RV-23). DR30: the four staff roles read all.
create policy cod_payouts_select on gestion.cod_payouts for select to fastgo_app
  using (company_id = (select core.app_company_id()) or core.actor_has('management', 'operations', 'accountant', 'admin'));
-- A line or a deduction is read with its payout (the policy above applies inside the subquery).
create policy cod_payout_lines_select on gestion.cod_payout_lines for select to fastgo_app
  using (exists (select 1 from gestion.cod_payouts k where k.id = payout_id));
create policy cod_payout_deductions_select on gestion.cod_payout_deductions for select to fastgo_app
  using (exists (select 1 from gestion.cod_payouts k where k.id = payout_id));

grant select, insert on gestion.cod_payouts, gestion.cod_payout_lines, gestion.cod_payout_deductions to fastgo_invoice_writer;
grant update (status, transferred_on, transfer_reference, transferred_by, transferred_at) on gestion.cod_payouts to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.cod_payouts for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.cod_payout_lines for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.cod_payout_deductions for all to fastgo_invoice_writer using (true) with check (true);
-- What a payout is made of (read only).
grant select (parcel_id, expected_millimes) on gestion.cash_entries to fastgo_invoice_writer;
grant select (id, counted_at) on gestion.cash_sessions to fastgo_invoice_writer;
create policy invoice_writer_select on gestion.cash_sessions for select to fastgo_invoice_writer using (true);
grant select (status, barcode) on core.parcels to fastgo_invoice_writer;

revoke execute on function gestion.cod_payouts_guard() from public;
revoke execute on function gestion.cod_payouts_append_only() from public;
revoke execute on function core.create_contract(uuid, bigint, integer, text, boolean, timestamptz) from public;
revoke execute on function gestion.payment_json(uuid) from public;
revoke execute on function gestion.cancel_payment(uuid, text, timestamptz) from public;
revoke execute on function gestion.create_cod_payout(uuid, date, timestamptz) from public;
revoke execute on function gestion.transfer_cod_payout(uuid, text, date, timestamptz) from public;
grant execute on function core.create_contract(uuid, bigint, integer, text, boolean, timestamptz) to fastgo_app;
grant execute on function gestion.cancel_payment(uuid, text, timestamptz) to fastgo_app;
grant execute on function gestion.create_cod_payout(uuid, date, timestamptz) to fastgo_app;
grant execute on function gestion.transfer_cod_payout(uuid, text, date, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_invoice_writer;
alter function core.create_contract(uuid, bigint, integer, text, boolean, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.payment_json(uuid) owner to fastgo_invoice_writer;
alter function gestion.cancel_payment(uuid, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.create_cod_payout(uuid, date, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.transfer_cod_payout(uuid, text, date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core, gestion from fastgo_invoice_writer;
