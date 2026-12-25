-- ZA2 (R601, R602, R606, R803, R708). PROVISIONAL: a `lost` order not paid on account whose freight a driver already collected gets its invoice,
-- so that the money can be credited and refunded. The freight only (VAT and stamp as the order has them): no retry, travel or return fee, and
-- COD never counts. Nothing collected, no invoice. Orders on account are unchanged. Orders already lost are not billed here (no backfill).
-- * gestion.issue_invoice (0107) and gestion.cash_entries_apply (0123) are replaced as their owner: owners and grants stay.
-- * The trigger orders_invoice (0072) also fires for `lost`; its function does not change.

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

create or replace function gestion.issue_invoice(p_order uuid, p_at timestamptz) returns uuid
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
  v_base bigint;
  v_travel bigint;
  v_retry bigint;
begin
  select id, tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, status, lines, total_millimes,
         cancel_fee, cancel_fee_millimes, retry_fee_millimes
    into o from core.orders where id = p_order;
  if not found then return null; end if;
  select id into v_existing from gestion.invoices where source_order_id = p_order;
  if found then return v_existing; end if;
  -- Orders paid on account are billed by the monthly invoice (FIN-02, not built): no per-order invoice.
  if o.payment_mode = 'account' then return null; end if;
  if o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then return null; end if;
  -- PROVISIONAL (ZA2, R606): a lost order is billed only when a driver already collected its freight, so that it can be credited or refunded.
  -- COD never counts (R708). Checked before the counter is taken: no number is burnt (R603).
  if o.status = 'lost' and not exists (select 1 from gestion.cash_entries e
                                        where e.order_id = p_order and e.kind = 'freight' and e.collected_millimes > 0) then return null; end if;
  -- R505 (BOR5): the travel fees staff charged. A lost order adds no fee.
  select coalesce(sum(f.amount_millimes), 0) into v_travel from core.pickup_fees f
   where f.order_id = p_order and f.decision = 'charged' and o.status <> 'lost';
  -- R601 "canceled with a fee": `applies`, or travel fees. PROVISIONAL (INV1): a fee of 0 gives no invoice. PROVISIONAL (BOR5): when the fee does not
  -- apply, the invoice waits until no travel fee of the order is pending.
  if o.status = 'canceled' then
    v_base := case when o.cancel_fee is not distinct from 'applies' then coalesce(o.cancel_fee_millimes, 0) else 0 end;
    if o.cancel_fee is distinct from 'applies' and exists (select 1 from core.pending_pickup_fees(array[p_order])) then return null; end if;
    if v_base + v_travel = 0 then return null; end if;
  end if;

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
    v_net := v_base;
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
  v_retry := 0;
  if o.status not in ('canceled', 'lost') then
    -- R504 (RA3): the new delivery attempts of the order, at the fee the order announced.
    v_retry := core.order_new_attempts(p_order) * o.retry_fee_millimes;
    select coalesce(sum(rc.amount_millimes), 0) into v_fee from core.return_charges rc where rc.order_id = p_order;
  end if;

  insert into gestion.invoices (number, customer_id, company_id, source_order_id, issued_at, net_millimes, vat_millimes, stamp_millimes,
                                total_millimes, due_millimes, buyer_name, buyer_address, buyer_tax_number)
    values ('FAC-' || v_year::text || '-' || lpad(v_n::text, 7, '0'), v_customer, o.owner_company_id, p_order, p_at,
            v_net + v_fee + v_travel + v_retry, v_vat, v_stamp, v_net + v_fee + v_travel + v_retry + coalesce(v_vat, 0) + coalesce(v_stamp, 0),
            v_net + v_fee + v_travel + v_retry + coalesce(v_vat, 0) + coalesce(v_stamp, 0), v_name, v_address, v_tax)
    returning id into v_id;

  if o.status <> 'canceled' or v_net > 0 then
    insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
      values (v_id, p_order, o.tracking_number, case when o.status = 'canceled' then 'cancelFee' else 'freight' end, o.service, v_net);
  end if;
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
    select v_id, p_order, o.tracking_number, 'travelFee', o.service, f.amount_millimes
      from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged' and f.amount_millimes > 0 and o.status <> 'lost'
     order by f.decided_at, f.mission_id;
  if v_retry > 0 then
    insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
      values (v_id, p_order, o.tracking_number, 'retryFee', o.service, v_retry);
  end if;
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes)
    select v_id, p_order, o.tracking_number, 'returnFee', rc.parcel_id, pp.idx, o.service, rc.amount_millimes
      from core.return_charges rc
      join (select id, (row_number() over (order by position nulls last, id))::integer as idx from core.parcels where order_id = p_order) pp
        on pp.id = rc.parcel_id
     where rc.order_id = p_order and o.status not in ('canceled', 'lost')
     order by pp.idx;
  return v_id;
end $$;

create or replace function gestion.cash_entries_apply() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_old record;
  o record;
  -- RV-08: the collection time for a new entry; the time of the correction (`app.at`, set by enter_mission_cash) for an update.
  v_at timestamptz := case when tg_op = 'INSERT' then new.collected_at
                      else coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()) end;
begin
  if tg_op = 'UPDATE' then
    for v_old in select p.id, p.invoice_id from gestion.payments p
                  where p.cash_entry_id = new.id and p.source = 'cashSession' and p.canceled_at is null for update loop
      update gestion.payments set canceled_at = greatest(v_at, entered_at), canceled_by = null, cancel_reason = 'cashCorrected' where id = v_old.id;
      perform gestion.invoice_settle(v_old.invoice_id);
    end loop;
  end if;
  -- ZA2: cash recorded (or corrected from 0) after the order ended `lost` makes its invoice now; the new invoice takes the cash itself
  -- (invoices_apply_cash), so the call below then does nothing. A driver's time is the phone's and driver cash is never refused: the invoice is
  -- never dated before the order ended, nor in a closed month (invoices_books, 0143). greatest() ignores the NULL of "nothing closed".
  select x.status, x.ended_at into o from core.orders x where x.id = new.order_id;
  if o.status = 'lost' and not exists (select 1 from gestion.invoices i where i.source_order_id = new.order_id) then
    perform gestion.issue_invoice(new.order_id,
      greatest(o.ended_at, v_at, (gestion.books_closed_through() + 1)::timestamp at time zone 'Africa/Tunis'));
  end if;
  perform gestion.invoice_apply_cash(new.order_id, v_at);
  return null;
end $$;

-- The migrator creates the trigger below.
grant execute on function gestion.orders_invoice() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;

drop trigger orders_invoice on core.orders;
create constraint trigger orders_invoice after update of status on core.orders
  deferrable initially deferred for each row
  when (old.status is distinct from new.status and new.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
  execute function gestion.orders_invoice();
