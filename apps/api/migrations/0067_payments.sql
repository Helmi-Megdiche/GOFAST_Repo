-- INV3 (FIN-05, R608, R605, DR26; numbered 0067: main's highest is 0066 (INV8)): the offline payments of the accountant, and the cash a driver collected.
--
-- * R608: the accountant enters a payment (cash, transfer, cheque) with its reference and date against ONE invoice (PROVISIONAL, INV3). A payment
--   is never deleted: cancelling it adds who, when and why (R706, audit row `paymentCanceled`). The table is append-only except those columns.
-- * R602: the invoice itself never changes; only `status` and `due_millimes`, set by `gestion.invoice_settle` from the valid payments.
-- * #349 (A21 "Système"): the freight a driver collected in cash settles the invoice at collection, as a `cashSession` payment (PROVISIONAL: when the
--   driver records it, not when the cashier counts it, R703). Triggers on gestion.invoices (the invoice issued after the cash) and on
--   gestion.cash_entries (the cash recorded after the invoice, or corrected by the driver, 0054).
-- * R605 "amount due reads invoices": core.return_balance and core.amount_due now read the invoices. A payment goes to the freight first, then to the
--   return fees (PROVISIONAL, INV3).
--
-- RV-21: the app reads under RLS and writes nothing. The writers are definers owned by the NOLOGIN role fastgo_invoice_writer (reused, 0063).
-- Errors: 42501 forbidden, 40001 state conflict, 22023 rule refusals (the hint says which one), P0002 not found.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references gestion.invoices (id),
  amount_millimes bigint not null,
  method text not null,
  reference text,
  -- A day in Africa/Tunis.
  paid_on date not null,
  source text not null,
  -- The freight entry of the driver that this payment settles (`cashSession` only).
  cash_entry_id uuid references gestion.cash_entries (id),
  entered_by uuid references core.accounts (id),
  entered_at timestamptz not null,
  canceled_at timestamptz,
  -- NULL for a platform cancel (a driver's corrected cash amount replaces its payment).
  canceled_by uuid references core.accounts (id),
  cancel_reason text,
  created_at timestamptz not null default now(),
  constraint payments_amount check (amount_millimes > 0),
  constraint payments_method check (method in ('cash', 'transfer', 'check')),
  constraint payments_source check (source in ('manual', 'cashSession')),
  -- NULL passes a CHECK, so each side is tested with IS [NOT] NULL on purpose (RV-23).
  constraint payments_source_shape check (
    (source = 'manual' and entered_by is not null and cash_entry_id is null and reference is not null and btrim(reference) <> '')
    or (source = 'cashSession' and entered_by is null and cash_entry_id is not null and method = 'cash')),
  constraint payments_cancel check (
    (canceled_at is null and canceled_by is null and cancel_reason is null)
    or (canceled_at is not null and cancel_reason is not null and btrim(cancel_reason) <> ''))
);
create index payments_invoice on gestion.payments (invoice_id);
create index payments_entered on gestion.payments (entered_at desc, id desc);
-- One VALID cash payment per cash entry: a correction cancels the old one first.
create unique index payments_one_cash on gestion.payments (cash_entry_id) where source = 'cashSession' and canceled_at is null;

-- R602, R608: the guard. UPDATE may only add the cancellation (once); DELETE and TRUNCATE are never allowed, for the owner and a superuser too.
create function gestion.payments_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R608: a payment is never deleted (cancel it)' using errcode = 'restrict_violation';
  end if;
  if (new.id, new.invoice_id, new.amount_millimes, new.method, new.reference, new.paid_on, new.source, new.cash_entry_id, new.entered_by,
      new.entered_at, new.created_at)
     is distinct from
     (old.id, old.invoice_id, old.amount_millimes, old.method, old.reference, old.paid_on, old.source, old.cash_entry_id, old.entered_by,
      old.entered_at, old.created_at)
     or old.canceled_at is not null then
    raise exception 'R608: a payment never changes, only its cancellation is added' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger payments_guard before update or delete on gestion.payments
  for each row execute function gestion.payments_guard();
create function gestion.payments_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R608: a payment is never deleted (cancel it)' using errcode = 'restrict_violation';
end $$;
create trigger payments_no_truncate before truncate on gestion.payments
  for each statement execute function gestion.payments_no_truncate();

-- ---- RV-21: the app reads under RLS, writes nothing -----------------------------------------------------------------------------------
select core.protect('gestion.payments', 'select', false);
-- DR26: the accountant only (the session's role; the definers check the STORED role, RV-19). No customer reads a payment in INV3.
create policy payments_select on gestion.payments for select to fastgo_app using (core.actor_has('accountant'));

-- ---- fastgo_invoice_writer: what the definers need ------------------------------------------------------------------------------------
grant select, insert on gestion.payments to fastgo_invoice_writer;
grant update (canceled_at, canceled_by, cancel_reason) on gestion.payments to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.payments for all to fastgo_invoice_writer using (true) with check (true);
-- The settle moves the status and the amount due of an invoice (0063's guard lets exactly these two change); FOR UPDATE needs the UPDATE right.
grant update (status, due_millimes) on gestion.invoices to fastgo_invoice_writer;
-- The freight the driver collected (read only).
grant select (id, session_id, driver_id, order_id, kind, collected_millimes, collected_at) on gestion.cash_entries to fastgo_invoice_writer;
create policy invoice_writer_select on gestion.cash_entries for select to fastgo_invoice_writer using (true);
-- The audit trail (0003): insert only.
grant insert (actor_id, actor_role, action, entity, entity_id, details) on gestion.audit_events to fastgo_invoice_writer;
create policy audit_insert_invoice_writer on gestion.audit_events for insert to fastgo_invoice_writer with check (true);
-- The caller, checked on the STORED account: its row is locked FOR SHARE (UPDATE on one harmless column and a policy whose CHECK is false, as 0035).
grant select (role, status) on core.accounts to fastgo_invoice_writer;
grant update (updated_at) on core.accounts to fastgo_invoice_writer;
create policy invoice_writer_lock on core.accounts for update to fastgo_invoice_writer using (id = core.app_user_id()) with check (false);

-- ---- the settle -----------------------------------------------------------------------------------------------------------------------
-- The one place that sets `due_millimes` and `status` of an invoice: total minus the valid payments, never below 0. The invoice row is locked FOR
-- UPDATE first (two payments at once never overpay). Zero payments: unpaid; all of it: paid; between: partial.
-- The issued credit notes (INV2, gestion.credit_notes status 'issued') are taken off the total too, and gestion.issue_credit_note settles at its end.
create function gestion.invoice_settle(p_invoice uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_total bigint;
  v_credited bigint;
  v_paid bigint;
  v_due bigint;
begin
  select i.total_millimes into v_total from gestion.invoices i where i.id = p_invoice for update;
  if not found then return; end if;
  select coalesce(sum(c.total_millimes), 0) into v_credited from gestion.credit_notes c where c.invoice_id = p_invoice and c.status = 'issued';
  select coalesce(sum(p.amount_millimes), 0) into v_paid from gestion.payments p where p.invoice_id = p_invoice and p.canceled_at is null;
  v_due := greatest(v_total - v_credited - v_paid, 0);
  update gestion.invoices
     set due_millimes = v_due,
         status = case when v_due = 0 then 'paid' when v_due = v_total then 'unpaid' else 'partial' end
   where id = p_invoice;
end $$;

-- ---- INV2's issue, now settling the invoice ------------------------------------------------------------------------------------------
-- 0065's gestion.issue_credit_note line for line (same owner, same grants), plus the settle of the invoice at the end: an issued credit note
-- lowers the amount due. (The writer already reads gestion.credit_notes, 0065.)
drop function gestion.issue_credit_note(uuid, timestamptz);
create function gestion.issue_credit_note(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  n record;
  v_year integer;
  v_n integer;
  v_invoice uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  select c.id, c.status, c.proposed_by, c.approved_by into n from gestion.credit_notes c
    where c.id = p_id and core.staff_reads_finance() for update;
  if not found then raise exception 'credit note not found' using errcode = 'no_data_found'; end if;
  if n.approved_by = v_actor then
    raise exception 'the approver cannot issue' using errcode = 'CN001', hint = 'approvedBySelf';
  end if;
  if n.proposed_by = v_actor then
    raise exception 'the proposer cannot issue' using errcode = 'CN001', hint = 'proposedBySelf';
  end if;
  if n.status <> 'approved' then
    raise exception 'the credit note is not approved' using errcode = 'CN002', hint = 'notApproved';
  end if;
  v_year := extract(year from p_at at time zone 'Africa/Tunis')::integer;
  insert into gestion.invoice_counters (kind, year, last_number) values ('creditNote', v_year, 1)
    on conflict (kind, year) do update set last_number = gestion.invoice_counters.last_number + 1
    returning last_number into v_n;
  update gestion.credit_notes
     set status = 'issued', issued_by = v_actor, issued_at = p_at, number = 'AV-' || v_year::text || '-' || lpad(v_n::text, 7, '0')
   where id = p_id
   returning invoice_id into v_invoice;
  perform gestion.invoice_settle(v_invoice);
  return p_id;
end $$;

-- ---- the actor and the JSON of a payment ---------------------------------------------------------------------------------------------
-- The caller's STORED role, active, its account row locked FOR SHARE first (RV-19).
create function gestion.payment_actor() returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  return v_role;
end $$;

create function gestion.payment_ts(p timestamptz) returns text
  language sql immutable set search_path = pg_catalog as $$
  select case when p is null then null else to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end
$$;

-- The Payment of the contract. `_c` (the cursor of the list, microseconds) is added by the list and removed by the API.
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
    'invoice_status', i.status)
  from gestion.payments p
  join gestion.invoices i on i.id = p.invoice_id
  left join gestion.cash_entries e on e.id = p.cash_entry_id
  where p.id = p_payment
$$;

-- ---- create_payment (R608, FIN-05) -------------------------------------------------------------------------------------------------
-- Accountant only (42501). The invoice is locked FOR UPDATE BEFORE its due amount is read. Refusals (22023, hint): invoiceNotFound, exceedsDue,
-- futureDate (after today in Africa/Tunis at `p_at`), required (blank reference), invalid (amount below 1, unknown method).
create function gestion.create_payment(p_invoice uuid, p_amount bigint, p_method text, p_reference text, p_paid_on date, p_at timestamptz)
  returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_ref text := nullif(btrim(p_reference), '');
  v_due bigint;
  v_id uuid;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_amount is null or p_amount < 1 or p_method is null or p_method not in ('cash', 'transfer', 'check') or p_paid_on is null then
    raise exception 'invalid payment' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  perform 1 from gestion.invoices i where i.id = p_invoice for update;
  if not found then raise exception 'no such invoice' using errcode = 'invalid_parameter_value', hint = 'invoiceNotFound'; end if;
  -- The settled due (the issued credit notes and the valid payments are in it), not a stored figure that might be older.
  perform gestion.invoice_settle(p_invoice);
  select i.due_millimes into v_due from gestion.invoices i where i.id = p_invoice;
  if p_paid_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the payment date is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  if p_amount > v_due then raise exception 'more than what is due' using errcode = 'invalid_parameter_value', hint = 'exceedsDue'; end if;
  insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
    values (p_invoice, p_amount, p_method, v_ref, p_paid_on, 'manual', v_actor, p_at)
    returning id into v_id;
  perform gestion.invoice_settle(p_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'paymentEntered', 'payment', v_id::text,
            jsonb_build_object('invoice_id', p_invoice, 'amount_millimes', p_amount, 'method', p_method, 'reference', v_ref, 'paid_on', p_paid_on));
  return gestion.payment_json(v_id);
end $$;

-- ---- cancel_payment (R608) -----------------------------------------------------------------------------------------------------------
-- Accountant only. NULL: no such payment (404). 40001: already canceled (409). Lock order: the payment row, then the invoice (through the settle).
create function gestion.cancel_payment(p_payment uuid, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_reason text := nullif(btrim(p_reason), '');
  v_invoice uuid;
  v_canceled timestamptz;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if v_reason is null then raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select p.invoice_id, p.canceled_at into v_invoice, v_canceled from gestion.payments p where p.id = p_payment for update;
  if not found then return null; end if;
  if v_canceled is not null then
    raise exception 'the payment is already canceled' using errcode = 'serialization_failure', hint = 'alreadyCanceled';
  end if;
  update gestion.payments set canceled_at = p_at, canceled_by = v_actor, cancel_reason = v_reason where id = p_payment;
  perform gestion.invoice_settle(v_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'paymentCanceled', 'payment', p_payment::text, jsonb_build_object('invoice_id', v_invoice, 'reason', v_reason));
  return gestion.payment_json(p_payment);
end $$;

-- ---- list_payments (DR26, A21) -------------------------------------------------------------------------------------------------------
-- Newest `entered_at` first. The cursor is the microsecond text of `entered_at` and the id of the last row of the previous page.
create function gestion.list_payments(p_invoice uuid, p_customer uuid, p_status text, p_method text, p_from date, p_to date,
                                      p_after_at timestamptz, p_after_id uuid, p_limit integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := gestion.payment_actor();
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  return coalesce((
    select jsonb_agg(gestion.payment_json(x.id) || jsonb_build_object('_c', to_char(x.entered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) order by x.entered_at desc, x.id desc)
      from (select p.id, p.entered_at
              from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
             where (p_invoice is null or p.invoice_id = p_invoice)
               and (p_customer is null or i.customer_id = p_customer)
               and (p_status is null or (p_status = 'valid') = (p.canceled_at is null))
               and (p_method is null or p.method = p_method)
               and (p_from is null or p.paid_on >= p_from)
               and (p_to is null or p.paid_on <= p_to)
               and (p_after_at is null or (p.entered_at, p.id) < (p_after_at, p_after_id))
             order by p.entered_at desc, p.id desc
             limit p_limit) x), '[]'::jsonb);
end $$;

-- ---- the cash a driver collected (#349, A21 "Système") ------------------------------------------------------------------------------------
-- The freight cash entry of an order that has an invoice becomes a `cashSession` payment: amount least(collected, due), method cash, no
-- reference, entered_by NULL, paid_on the Tunis day of the collection. Skipped when nothing was collected, nothing is due, or the entry already
-- has a valid payment. Locks the invoice first.
create function gestion.invoice_apply_cash(p_order uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_invoice uuid;
  v_due bigint;
  e record;
begin
  select i.id into v_invoice from gestion.invoices i where i.source_order_id = p_order;
  if not found then return; end if;
  select i.due_millimes into v_due from gestion.invoices i where i.id = v_invoice for update;
  select ce.id, ce.collected_millimes, ce.collected_at into e
    from gestion.cash_entries ce where ce.order_id = p_order and ce.kind = 'freight';
  if not found or e.collected_millimes <= 0 or v_due <= 0 then return; end if;
  if exists (select 1 from gestion.payments p where p.cash_entry_id = e.id and p.source = 'cashSession' and p.canceled_at is null) then return; end if;
  insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, cash_entry_id, entered_by, entered_at)
    values (v_invoice, least(e.collected_millimes, v_due), 'cash', null, (e.collected_at at time zone 'Africa/Tunis')::date, 'cashSession', e.id, null, p_at);
  perform gestion.invoice_settle(v_invoice);
end $$;

-- (a) the invoice issued after the cash was recorded: its transaction is the one that ended the order, so the entry is visible here.
create function gestion.invoices_apply_cash() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  if new.source_order_id is not null then
    perform gestion.invoice_apply_cash(new.source_order_id, new.issued_at);
  end if;
  return null;
end $$;
create trigger invoices_apply_cash after insert on gestion.invoices
  for each row execute function gestion.invoices_apply_cash();

-- (b) the cash recorded after the invoice, or the amount corrected on an open session (0054): the old cash payment is canceled by the platform
-- (canceled_by NULL, reason cashCorrected), then the new amount is applied. Lock order: the payment row, then the invoice (as cancel_payment).
create function gestion.cash_entries_apply() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_old record;
  -- The collection time (the API's clock) for a new entry; the database clock for a correction (the correction has no time of its own, 0054).
  v_at timestamptz := case when tg_op = 'INSERT' then new.collected_at else now() end;
begin
  if tg_op = 'UPDATE' then
    for v_old in select p.id, p.invoice_id from gestion.payments p
                  where p.cash_entry_id = new.id and p.source = 'cashSession' and p.canceled_at is null for update loop
      update gestion.payments set canceled_at = v_at, canceled_by = null, cancel_reason = 'cashCorrected' where id = v_old.id;
      perform gestion.invoice_settle(v_old.invoice_id);
    end loop;
  end if;
  perform gestion.invoice_apply_cash(new.order_id, v_at);
  return null;
end $$;
create trigger cash_entries_apply after insert on gestion.cash_entries
  for each row when (new.kind = 'freight') execute function gestion.cash_entries_apply();
create trigger cash_entries_apply_update after update of collected_millimes on gestion.cash_entries
  for each row when (new.kind = 'freight' and old.collected_millimes is distinct from new.collected_millimes)
  execute function gestion.cash_entries_apply();


-- ---- R605: the amount due reads the invoices ------------------------------------------------------------------------------------------
-- The return balance: the open return charges (settled_at is null) that no invoice bills + for each of the account's own invoices (company_id null)
-- the part of its return-fee lines that is still due. A charge an invoice bills (a returnFee line of its parcel) is replaced by that line; one
-- written after the invoice (nothing writes charges yet, #349) still counts as before. PROVISIONAL (INV3): a payment goes to the freight first,
-- then to the return fees, so the fees still due are least(due, sum of the returnFee lines). Invoker rights, as 0029 (RLS of the caller).
create or replace function core.return_balance(p_account uuid) returns bigint
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select (
    coalesce((select sum(c.amount_millimes) from core.return_charges c
               where c.account_id = p_account and c.settled_at is null
                 and not exists (select 1 from gestion.invoice_lines l where l.parcel_id = c.parcel_id and l.kind = 'returnFee')), 0)
    + coalesce((select sum(least(i.due_millimes, f.fees))
                  from gestion.invoices i
                  cross join lateral (select coalesce(sum(l.net_millimes), 0) as fees from gestion.invoice_lines l
                                       where l.invoice_id = i.id and l.kind = 'returnFee') f
                 where i.company_id is null and i.customer_id = p_account), 0)
  )::bigint
$$;
-- What a person owes GOFAST: the amount due of its own invoices (the freight still due, plus the fees still due) + the charges no invoice bills.
-- The fees part is the return balance: the one reader of it (RV-15). close_account reads this.
create or replace function core.amount_due(p_account uuid) returns bigint
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select (
    coalesce((select sum(i.due_millimes - least(i.due_millimes, f.fees))
                from gestion.invoices i
                cross join lateral (select coalesce(sum(l.net_millimes), 0) as fees from gestion.invoice_lines l
                                     where l.invoice_id = i.id and l.kind = 'returnFee') f
               where i.company_id is null and i.customer_id = p_account), 0)
    + core.return_balance(p_account)
  )::bigint
$$;

-- Every role that reaches these two reads the invoices as itself (invoker rights): fastgo_app (the routes), fastgo_account_eraser (close_account),
-- fastgo_account_writer (order_phone_account, a light account), fastgo_order_writer (phone_order_customer, redefined below). Each gets the columns
-- it needs and a policy that matches what it already sees of core.return_charges.
grant usage on schema gestion to fastgo_account_eraser, fastgo_account_writer, fastgo_order_writer;
grant select (id, customer_id, company_id, due_millimes) on gestion.invoices
  to fastgo_account_eraser, fastgo_account_writer, fastgo_order_writer;
grant select (invoice_id, kind, net_millimes, parcel_id) on gestion.invoice_lines
  to fastgo_account_eraser, fastgo_account_writer, fastgo_order_writer;
create policy eraser_select on gestion.invoices for select to fastgo_account_eraser using (customer_id = core.app_user_id());
create policy account_writer_select on gestion.invoices for select to fastgo_account_writer
  using (exists (
    select 1 from core.accounts a
     where a.id = customer_id and a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null));
create policy order_writer_select on gestion.invoices for select to fastgo_order_writer using (true);
create policy eraser_select on gestion.invoice_lines for select to fastgo_account_eraser using (exists (select 1 from gestion.invoices i where i.id = invoice_id));
create policy account_writer_select on gestion.invoice_lines for select to fastgo_account_writer using (exists (select 1 from gestion.invoices i where i.id = invoice_id));
create policy order_writer_select on gestion.invoice_lines for select to fastgo_order_writer using (true);
-- The new reads also test whether an invoice bills the charge's parcel: `parcel_id` of the return charges.
grant select (parcel_id) on core.return_charges to fastgo_account_eraser, fastgo_account_writer, fastgo_order_writer;
grant execute on function core.return_balance(uuid) to fastgo_order_writer;

-- phone_order_customer (0041), line for line, except the return balance of a customer, which now comes from core.return_balance.
-- Owned by fastgo_order_writer (CREATE OR REPLACE is refused to the migrator): drop and create, rights given back below.
drop function core.phone_order_customer(uuid);
create function core.phone_order_customer(p_customer uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_found record;
  v_company uuid;
  v_balance bigint := 0;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found or v_role not in ('agent', 'operations', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- The customer's row is locked FOR SHARE too: a close (R105) that commits first is seen as closed, one that comes later waits for the order.
  select a.id, a.role, a.phone_e164, a.phone_verified_at into v_found
    from core.accounts a
   where a.id = p_customer and a.status = 'active' and a.kind in ('customer', 'merchant') and a.role in ('individual', 'merchant')
     for share;
  if not found then return null; end if;
  if v_found.role = 'merchant' then
    -- One company only: with two, which one owns the order is not for the function to guess (the answer is the same as for an unknown id).
    if (select count(distinct m.company_id) from core.company_members m where m.account_id = p_customer) <> 1 then return null; end if;
    select m.company_id into v_company from core.company_members m where m.account_id = p_customer limit 1;
  else
    -- INV3 (R605): the one reader of the balance, which now reads the invoices too (it was the inline sum of the open return charges).
    v_balance := core.return_balance(p_customer);
  end if;
  return jsonb_build_object('id', v_found.id, 'role', v_found.role, 'phone', v_found.phone_e164,
                            'phone_verified', v_found.phone_verified_at is not null, 'company_id', v_company,
                            'return_balance_millimes', v_balance);
end $$;

-- ---- rights --------------------------------------------------------------------------------------------------------------------------
revoke execute on function core.phone_order_customer(uuid) from public;
grant execute on function core.phone_order_customer(uuid) to fastgo_app;
revoke execute on function gestion.invoice_settle(uuid) from public;
revoke execute on function gestion.payment_actor() from public;
revoke execute on function gestion.payment_ts(timestamptz) from public;
revoke execute on function gestion.payment_json(uuid) from public;
revoke execute on function gestion.create_payment(uuid, bigint, text, text, date, timestamptz) from public;
revoke execute on function gestion.cancel_payment(uuid, text, timestamptz) from public;
revoke execute on function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer) from public;
revoke execute on function gestion.invoice_apply_cash(uuid, timestamptz) from public;
revoke execute on function gestion.invoices_apply_cash() from public;
revoke execute on function gestion.cash_entries_apply() from public;
revoke execute on function gestion.issue_credit_note(uuid, timestamptz) from public;
grant execute on function gestion.issue_credit_note(uuid, timestamptz) to fastgo_app;
grant execute on function gestion.create_payment(uuid, bigint, text, text, date, timestamptz) to fastgo_app;
grant execute on function gestion.cancel_payment(uuid, text, timestamptz) to fastgo_app;
grant execute on function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_invoice_writer, fastgo_order_writer;
alter function core.phone_order_customer(uuid) owner to fastgo_order_writer;
alter function gestion.invoice_settle(uuid) owner to fastgo_invoice_writer;
alter function gestion.issue_credit_note(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.payment_actor() owner to fastgo_invoice_writer;
alter function gestion.payment_ts(timestamptz) owner to fastgo_invoice_writer;
alter function gestion.payment_json(uuid) owner to fastgo_invoice_writer;
alter function gestion.create_payment(uuid, bigint, text, text, date, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.cancel_payment(uuid, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer) owner to fastgo_invoice_writer;
alter function gestion.invoice_apply_cash(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.invoices_apply_cash() owner to fastgo_invoice_writer;
alter function gestion.cash_entries_apply() owner to fastgo_invoice_writer;
revoke create on schema core, gestion from fastgo_invoice_writer, fastgo_order_writer;
