-- INV4 (R501, R504, R605, R606, R607, R608, T25, T44, #349 items 1 and 3, #358 item 1): the hand-back of a returned parcel, the return fee and the refund.
--
-- * R501 / R606: `core.hand_back_parcel` moves a `returning` parcel to `returned` (the staff route POST /v1/parcels/:id/hand-back). It is a NEW definer;
--   `core.move_parcel` keeps its two allowed pairs. The caller says who is at fault (`none` or `gofast`), stored on the parcel (`return_fault`).
-- * R504: the return fee an order announces is snapshotted on the order at creation (`return_fee_millimes`, filled by a BEFORE INSERT trigger from the
--   price settings); old rows stay NULL and the hand-back reads `coalesce(order fee, current setting)` (PROVISIONAL, INV4).
-- * R606 / R607: with fault `none` and a fee above 0 the hand-back writes the return charge of the parcel in the SAME transaction, BEFORE the order status
--   moves, so the deferred invoice trigger (0063) bills a `returnFee` line at commit. With fault `gofast` no charge is written. A refused freight-due
--   parcel (R607) is a fault `none` return: the sender is billed the freight and the fee.
-- * R605: `core.return_charges` was for individuals only (`account_id` = the order's owner). A merchant order has a company owner: `account_id` is now
--   nullable and `company_id` is new; exactly one is set and equals the order's owner. `core.return_balance` stays account-based (R605 is for private
--   customers): a company's charge is billed by the order's invoice and counts for no member's balance.
-- * R606 / R608: `gestion.refunds`, the money GOFAST pays back against an issued credit note, entered by the accountant through `gestion.create_refund`.
--   Append-only. `gestion.invoice_settle` counts them: due = greatest(total - issued credit notes - (valid payments - refunds), 0).
--
-- RV-21: the app reads, writes nothing. The definers are owned by NOLOGIN roles (fastgo_order_writer for the parcel, fastgo_invoice_writer for the
-- refund), the app only has EXECUTE. Errors: 42501 forbidden, 40001 state conflict, 22023 rule refusals (the hint says which one), P0002 not found.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- R504: the fee the order announced ---------------------------------------------------------------------------------------------------
-- NULL passes a CHECK, so the NULL case is written on purpose (RV-23): an old row has no snapshot, a new one gets it from the trigger.
alter table core.orders add column return_fee_millimes bigint
  constraint orders_return_fee check (return_fee_millimes is null or return_fee_millimes >= 0);

create function core.orders_return_fee() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.return_fee_millimes is null then
    select s.return_fee_millimes into new.return_fee_millimes from core.pricing_settings s;
  end if;
  return new;
end $$;
revoke execute on function core.orders_return_fee() from public;
create trigger orders_return_fee before insert on core.orders
  for each row execute function core.orders_return_fee();
grant select (return_fee_millimes) on core.pricing_settings to fastgo_order_writer;
-- The read-only login reads every column of the orders but the hashes (R__access.sql): the new column too.
grant select (return_fee_millimes) on core.orders to fastgo_readonly;

-- ---- R606: who caused the return -------------------------------------------------------------------------------------------------------
alter table core.parcels add column return_fault text
  constraint parcels_return_fault check (return_fault is null or return_fault in ('none', 'gofast')),
  add constraint parcels_return_fault_returned check (return_fault is null or status = 'returned');
grant update (return_fault) on core.parcels to fastgo_order_writer;
grant select (return_fault) on core.parcels to fastgo_readonly;

-- ---- R605: a return charge of a company's order --------------------------------------------------------------------------------------
alter table core.return_charges alter column account_id drop not null;
alter table core.return_charges add column company_id uuid references core.companies (id);
-- Exactly one owner. Both sides are tested with IS NULL (RV-23): a row with both NULL or both set is refused.
alter table core.return_charges add constraint return_charges_one_owner check ((account_id is null) <> (company_id is null));
create index return_charges_company on core.return_charges (company_id) where company_id is not null;

-- The row must be the parcel's own order, and the account or the company the order's owner. IS DISTINCT FROM: a NULL never passes (RV-23).
create or replace function core.return_charges_consistent() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
declare
  v_owner record;
begin
  if (select p.order_id from core.parcels p where p.id = new.parcel_id) is distinct from new.order_id then
    raise exception 'return charge: the parcel is not of this order' using errcode = 'check_violation', constraint = 'return_charges_parcel_order';
  end if;
  select o.owner_account_id, o.owner_company_id into v_owner from core.orders o where o.id = new.order_id;
  if not found
     or v_owner.owner_account_id is distinct from new.account_id
     or v_owner.owner_company_id is distinct from new.company_id then
    raise exception 'return charge: the owner is not the owner of the order' using errcode = 'check_violation', constraint = 'return_charges_owner';
  end if;
  return new;
end $$;
drop trigger return_charges_consistent on core.return_charges;
create trigger return_charges_consistent before insert or update of parcel_id, order_id, account_id, company_id on core.return_charges
  for each row execute function core.return_charges_consistent();

-- What hand_back_parcel (fastgo_order_writer) writes and the consistency trigger reads as that role.
grant insert (parcel_id, order_id, account_id, company_id, amount_millimes, created_at) on core.return_charges to fastgo_order_writer;
create policy order_writer_insert on core.return_charges for insert to fastgo_order_writer with check (true);
grant select (owner_account_id, owner_company_id, return_fee_millimes, status) on core.orders to fastgo_order_writer;
grant select (id, order_id) on core.parcels to fastgo_order_writer;

-- ---- the hand-back --------------------------------------------------------------------------------------------------------------------
-- core.move_parcel's shape: the caller is checked and the order locked by lock_parcel, compare-and-set on the parcel and the order as the API read
-- them, `app.at` and the event time from the API clock (history_time). One event for the parcel, one for the order if it moved. The domain decided
-- (checkStaffParcelMove 'handBack'); here only the net: `returning` -> `returned`, the order unchanged or `in_transit` -> `returned` /
-- `partially_delivered`, a reason when GOFAST is at fault.
create function core.hand_back_parcel(p_parcel uuid, p_from text, p_order_from text, p_order_to text, p_fault text, p_reason_note text, p_at timestamptz)
  returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_order_status text;
  v_attempts integer;
  v_at timestamptz;
  v_owner_account uuid;
  v_owner_company uuid;
  v_fee bigint;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.lock_parcel(p_parcel, 'incident');
  if p_from is distinct from 'returning' then
    raise exception 'hand-back refused from %', p_from using errcode = 'invalid_parameter_value';
  end if;
  if p_fault is null or p_fault not in ('none', 'gofast') then
    raise exception 'fault must be none or gofast' using errcode = 'invalid_parameter_value';
  end if;
  if p_fault = 'gofast' and coalesce(btrim(p_reason_note), '') = '' then
    raise exception 'a reason is required when GOFAST is at fault' using errcode = 'invalid_parameter_value';
  end if;
  -- The order stays as it is, or ends: `in_transit` -> `returned` / `partially_delivered` (nextOrderOutcome).
  if p_order_to is distinct from p_order_from
     and not (p_order_from = 'in_transit' and p_order_to in ('returned', 'partially_delivered')) then
    raise exception 'order outcome not producible by this move: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  select p.status, p.attempts into v_status, v_attempts from core.parcels p where p.id = p_parcel;
  select o.status, o.owner_account_id, o.owner_company_id, coalesce(o.return_fee_millimes, (select s.return_fee_millimes from core.pricing_settings s))
    into v_order_status, v_owner_account, v_owner_company, v_fee
    from core.orders o where o.id = v_order;
  if v_status is distinct from p_from or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_status, v_order_status using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  -- R606: no fee when GOFAST is at fault; a fee of 0 charges nothing (PROVISIONAL, INV4). The charge comes BEFORE the order status moves: the deferred
  -- invoice trigger (0063) reads the charges of the order at commit.
  if p_fault = 'none' and coalesce(v_fee, 0) > 0 then
    insert into core.return_charges (parcel_id, order_id, account_id, company_id, amount_millimes, created_at)
      values (p_parcel, v_order, v_owner_account, v_owner_company, v_fee, v_at);
  end if;
  update core.parcels set status = 'returned', return_fault = p_fault where id = p_parcel;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'parcel', p_parcel, p_from, 'returned', v_actor, v_at, nullif(btrim(p_reason_note), ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (v_order, 'order', v_order, p_order_from, p_order_to, v_actor, v_at);
  end if;
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', 'returned', 'attempts', v_attempts);
end $$;
revoke execute on function core.hand_back_parcel(uuid, text, text, text, text, text, timestamptz) from public;
grant execute on function core.hand_back_parcel(uuid, text, text, text, text, text, timestamptz) to fastgo_app;

-- ---- R606, R608: the refunds ----------------------------------------------------------------------------------------------------------
create table gestion.refunds (
  id uuid primary key default gen_random_uuid(),
  credit_note_id uuid not null references gestion.credit_notes (id),
  invoice_id uuid not null references gestion.invoices (id),
  amount_millimes bigint not null,
  method text not null,
  reference text not null,
  -- A day in Africa/Tunis.
  refunded_on date not null,
  entered_by uuid not null references core.accounts (id),
  entered_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint refunds_amount check (amount_millimes > 0),
  constraint refunds_method check (method in ('cash', 'transfer', 'check')),
  constraint refunds_reference check (btrim(reference) <> '')
);
create index refunds_invoice on gestion.refunds (invoice_id);
create index refunds_credit_note on gestion.refunds (credit_note_id);

-- R608: a refund is never changed or deleted, for the owner and a superuser too.
create function gestion.refunds_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R608: a refund never changes and is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger refunds_guard before update or delete on gestion.refunds
  for each row execute function gestion.refunds_guard();
create trigger refunds_no_truncate before truncate on gestion.refunds
  for each statement execute function gestion.refunds_guard();

select core.protect('gestion.refunds', 'select', false);
create policy refunds_select on gestion.refunds for select to fastgo_app using (core.actor_has('accountant'));
grant select, insert on gestion.refunds to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.refunds for all to fastgo_invoice_writer using (true) with check (true);

-- ---- the settle, counting the refunds ----------------------------------------------------------------------------------------------
-- 0067's gestion.invoice_settle, plus the refunds: the money paid back is no longer paid. Owned by fastgo_invoice_writer: drop and create.
drop function gestion.invoice_settle(uuid);
create function gestion.invoice_settle(p_invoice uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_total bigint;
  v_credited bigint;
  v_paid bigint;
  v_refunded bigint;
  v_due bigint;
begin
  select i.total_millimes into v_total from gestion.invoices i where i.id = p_invoice for update;
  if not found then return; end if;
  select coalesce(sum(c.total_millimes), 0) into v_credited from gestion.credit_notes c where c.invoice_id = p_invoice and c.status = 'issued';
  select coalesce(sum(p.amount_millimes), 0) into v_paid from gestion.payments p where p.invoice_id = p_invoice and p.canceled_at is null;
  select coalesce(sum(r.amount_millimes), 0) into v_refunded from gestion.refunds r where r.invoice_id = p_invoice;
  v_due := greatest(v_total - v_credited - (v_paid - v_refunded), 0);
  update gestion.invoices
     set due_millimes = v_due,
         status = case when v_due = 0 then 'paid' when v_due = v_total then 'unpaid' else 'partial' end
   where id = p_invoice;
end $$;
revoke execute on function gestion.invoice_settle(uuid) from public;

-- The Refund of the contract.
create function gestion.refund_json(p_refund uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', r.id,
    'credit_note_id', r.credit_note_id,
    'credit_note_number', c.number,
    'invoice_id', r.invoice_id,
    'invoice_number', i.number,
    'amount_millimes', r.amount_millimes,
    'method', r.method,
    'reference', r.reference,
    'refunded_on', r.refunded_on,
    'entered_by', jsonb_build_object('id', r.entered_by, 'name', (select a.full_name from core.accounts a where a.id = r.entered_by)),
    'entered_at', gestion.payment_ts(r.entered_at))
  from gestion.refunds r
  join gestion.credit_notes c on c.id = r.credit_note_id
  join gestion.invoices i on i.id = r.invoice_id
  where r.id = p_refund
$$;

-- create_refund (R606, R608). Accountant only (42501). The invoice is locked FOR UPDATE before anything is read. Refusals (22023, hint):
-- creditNoteNotFound (none, or not issued), exceedsRefundable, futureDate (after today in Africa/Tunis at `p_at`), required (blank reference),
-- invalid (amount below 1, unknown method, no date). The overpaid is what the customer paid beyond what they owe: valid payments - refunds -
-- (invoice total - issued credit notes). A refund is also at most what is left of its credit note.
create function gestion.create_refund(p_credit_note uuid, p_amount bigint, p_method text, p_reference text, p_refunded_on date, p_at timestamptz)
  returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_ref text := nullif(btrim(p_reference), '');
  v_invoice uuid;
  v_cn record;
  v_total bigint;
  v_credited bigint;
  v_paid bigint;
  v_refunded bigint;
  v_cn_refunded bigint;
  v_refundable bigint;
  v_id uuid;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_amount is null or p_amount < 1 or p_method is null or p_method not in ('cash', 'transfer', 'check') or p_refunded_on is null then
    raise exception 'invalid refund' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select c.invoice_id into v_invoice from gestion.credit_notes c where c.id = p_credit_note;
  if not found then raise exception 'no such credit note' using errcode = 'invalid_parameter_value', hint = 'creditNoteNotFound'; end if;
  select i.total_millimes into v_total from gestion.invoices i where i.id = v_invoice for update;
  select c.status, c.total_millimes into v_cn from gestion.credit_notes c where c.id = p_credit_note;
  if v_cn.status is distinct from 'issued' then
    raise exception 'the credit note is not issued' using errcode = 'invalid_parameter_value', hint = 'creditNoteNotFound';
  end if;
  if p_refunded_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the refund date is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  select coalesce(sum(c.total_millimes), 0) into v_credited from gestion.credit_notes c where c.invoice_id = v_invoice and c.status = 'issued';
  select coalesce(sum(p.amount_millimes), 0) into v_paid from gestion.payments p where p.invoice_id = v_invoice and p.canceled_at is null;
  select coalesce(sum(r.amount_millimes), 0) into v_refunded from gestion.refunds r where r.invoice_id = v_invoice;
  select coalesce(sum(r.amount_millimes), 0) into v_cn_refunded from gestion.refunds r where r.credit_note_id = p_credit_note;
  v_refundable := least(v_cn.total_millimes - v_cn_refunded, v_paid - v_refunded - (v_total - v_credited));
  if p_amount > v_refundable then raise exception 'more than what can be refunded' using errcode = 'invalid_parameter_value', hint = 'exceedsRefundable'; end if;
  insert into gestion.refunds (credit_note_id, invoice_id, amount_millimes, method, reference, refunded_on, entered_by, entered_at)
    values (p_credit_note, v_invoice, p_amount, p_method, v_ref, p_refunded_on, v_actor, p_at)
    returning id into v_id;
  perform gestion.invoice_settle(v_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'refundEntered', 'refund', v_id::text,
            jsonb_build_object('credit_note_id', p_credit_note, 'invoice_id', v_invoice, 'amount_millimes', p_amount, 'method', p_method,
                               'reference', v_ref, 'refunded_on', p_refunded_on));
  return gestion.refund_json(v_id);
end $$;

-- ---- rights ---------------------------------------------------------------------------------------------------------------------------
revoke execute on function gestion.refund_json(uuid) from public;
revoke execute on function gestion.create_refund(uuid, bigint, text, text, date, timestamptz) from public;
revoke execute on function gestion.refunds_guard() from public;
grant execute on function gestion.create_refund(uuid, bigint, text, text, date, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_invoice_writer, fastgo_order_writer;
alter function core.orders_return_fee() owner to fastgo_order_writer;
alter function core.hand_back_parcel(uuid, text, text, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function gestion.invoice_settle(uuid) owner to fastgo_invoice_writer;
alter function gestion.refund_json(uuid) owner to fastgo_invoice_writer;
alter function gestion.create_refund(uuid, bigint, text, text, date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core, gestion from fastgo_invoice_writer, fastgo_order_writer;
