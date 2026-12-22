-- BOR5 (R505, R601, BO-09, DR09, DR10, T43): the travel fee of a pickup made impossible by the customer.
--
-- * The amount is a price setting (`travel_fee_millimes`, PROVISIONAL 5000), snapshotted on the order at creation. Older orders take the value of the
--   column's default when it was added (no row is updated).
-- * Staff decide each failed pickup (a pickup mission ended `pickupFailed`) once: `charged` or `waived`, in `core.pickup_fees`, append-only.
-- * `core.pending_pickup_fees` is the ONE definition of "pending": not decided, and the order can still bill it.
-- * R105: a charged fee that waits for its invoice is an amount due (it blocks closing the account); a pending one is dropped at the close.
-- * The invoice of an order (or its account draft) has one `travelFee` line per charged fee above 0. A canceled order whose cancellation fee does not
--   apply waits until no fee is pending. `lost` bills nothing.
--
-- RV-21: the app writes nothing; the definers are owned by NOLOGIN roles. Errors: 42501 forbidden, P0002 not found, 55000 refusals (hint).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the setting and the snapshot ----------------------------------------------------------------------------------------------------
alter table core.pricing_settings add column travel_fee_millimes bigint not null default 5000
  constraint pricing_settings_travel_fee check (travel_fee_millimes >= 0);

-- The default fills the old orders without an UPDATE, then goes: a new row takes the setting (the trigger). NULL is written on purpose (RV-23).
alter table core.orders add column travel_fee_millimes bigint default 5000
  constraint orders_travel_fee check (travel_fee_millimes is null or travel_fee_millimes >= 0);
alter table core.orders alter column travel_fee_millimes drop default;

create function core.orders_travel_fee() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.travel_fee_millimes is null then
    select s.travel_fee_millimes into new.travel_fee_millimes from core.pricing_settings s;
  end if;
  return new;
end $$;
revoke execute on function core.orders_travel_fee() from public;
create trigger orders_travel_fee before insert on core.orders
  for each row execute function core.orders_travel_fee();
grant select (travel_fee_millimes) on core.pricing_settings to fastgo_order_writer;
grant select (travel_fee_millimes) on core.orders to fastgo_readonly;

-- ---- the decisions -------------------------------------------------------------------------------------------------------------------
create table core.pickup_fees (
  mission_id uuid primary key references core.missions (id),
  order_id uuid not null references core.orders (id),
  decision text not null,
  amount_millimes bigint not null,
  decided_by uuid not null references core.accounts (id),
  decided_at timestamptz not null,
  constraint pickup_fees_decision check (decision in ('charged', 'waived')),
  constraint pickup_fees_amount check (amount_millimes >= 0 and (decision = 'charged' or amount_millimes = 0))
);
create index pickup_fees_order on core.pickup_fees (order_id);
create index missions_pickup_failed on core.missions (order_id) where end_reason = 'pickupFailed';

create function core.pickup_fees_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R505: a fee decision never changes and is never deleted' using errcode = 'restrict_violation';
end $$;
revoke execute on function core.pickup_fees_guard() from public;
create trigger pickup_fees_guard before update or delete on core.pickup_fees
  for each row execute function core.pickup_fees_guard();
create trigger pickup_fees_no_truncate before truncate on core.pickup_fees
  for each statement execute function core.pickup_fees_guard();

select core.protect('core.pickup_fees', 'select');
create policy pickup_fees_select on core.pickup_fees for select to fastgo_app using (core.staff_reads_orders());
grant select, insert on core.pickup_fees to fastgo_order_writer;
create policy order_writer_all on core.pickup_fees for all to fastgo_order_writer using (true) with check (true);
grant select on core.pickup_fees to fastgo_invoice_writer;
create policy invoice_writer_select on core.pickup_fees for select to fastgo_invoice_writer using (true);

grant select (id, order_id, kind, end_reason) on core.missions to fastgo_invoice_writer;
create policy invoice_writer_select on core.missions for select to fastgo_invoice_writer using (true);
grant select (travel_fee_millimes, tracking_number, sender_name, owner_account_id, owner_company_id, status, cancel_fee, payment_mode)
  on core.orders to fastgo_order_writer;
grant select (mission_id) on core.mission_failures to fastgo_order_writer;

-- ---- the one definition of "pending" -------------------------------------------------------------------------------------------------
-- Invoker's rights. NULL `p_orders`: every order. `cancel_fee` is NULL on an order that is not canceled: IS NOT DISTINCT FROM (RV-23).
create function core.pending_pickup_fees(p_orders uuid[]) returns table (mission_id uuid, order_id uuid)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select m.id, m.order_id
    from core.missions m
    join core.orders o on o.id = m.order_id
   where m.kind = 'pickup' and m.end_reason = 'pickupFailed'
     and (p_orders is null or m.order_id = any (p_orders))
     and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost')
     and not (o.status = 'canceled' and o.cancel_fee is not distinct from 'applies')
     and not exists (select 1 from core.pickup_fees f where f.mission_id = m.id)
     -- R105: the account of a customer is closed only with nothing owed; a fee still undecided then is dropped (PROVISIONAL, BOR5).
     and not exists (select 1 from core.accounts a where a.id = o.owner_account_id and a.status = 'closed')
$$;
revoke execute on function core.pending_pickup_fees(uuid[]) from public;
grant execute on function core.pending_pickup_fees(uuid[]) to fastgo_order_writer, fastgo_invoice_writer;

-- ---- the invoice of an ended order (0063), with the travel fees ----------------------------------------------------------------------
alter table gestion.invoice_lines drop constraint invoice_lines_kind,
  add constraint invoice_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee', 'travelFee'));
alter table gestion.invoice_draft_lines drop constraint invoice_draft_lines_kind,
  add constraint invoice_draft_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee', 'travelFee'));

-- Owned by fastgo_invoice_writer: drop and create.
drop function gestion.issue_invoice(uuid, timestamptz);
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
  v_base bigint;
  v_travel bigint;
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
  -- R505 (BOR5): the travel fees staff charged.
  select coalesce(sum(f.amount_millimes), 0) into v_travel from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged';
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
  if o.status <> 'canceled' then
    select coalesce(sum(rc.amount_millimes), 0) into v_fee from core.return_charges rc where rc.order_id = p_order;
  end if;

  insert into gestion.invoices (number, customer_id, company_id, source_order_id, issued_at, net_millimes, vat_millimes, stamp_millimes,
                                total_millimes, due_millimes, buyer_name, buyer_address, buyer_tax_number)
    values ('FAC-' || v_year::text || '-' || lpad(v_n::text, 7, '0'), v_customer, o.owner_company_id, p_order, p_at,
            v_net + v_fee + v_travel, v_vat, v_stamp, v_net + v_fee + v_travel + coalesce(v_vat, 0) + coalesce(v_stamp, 0),
            v_net + v_fee + v_travel + coalesce(v_vat, 0) + coalesce(v_stamp, 0), v_name, v_address, v_tax)
    returning id into v_id;

  if o.status <> 'canceled' or v_net > 0 then
    insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
      values (v_id, p_order, o.tracking_number, case when o.status = 'canceled' then 'cancelFee' else 'freight' end, o.service, v_net);
  end if;
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
    select v_id, p_order, o.tracking_number, 'travelFee', o.service, f.amount_millimes
      from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged' and f.amount_millimes > 0
     order by f.decided_at, f.mission_id;
  insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes)
    select v_id, p_order, o.tracking_number, 'returnFee', rc.parcel_id, pp.idx, o.service, rc.amount_millimes
      from core.return_charges rc
      join (select id, (row_number() over (order by position nulls last, id))::integer as idx from core.parcels where order_id = p_order) pp
        on pp.id = rc.parcel_id
     where rc.order_id = p_order and o.status <> 'canceled'
     order by pp.idx;
  return v_id;
end $$;

drop function gestion.add_to_invoice_draft(uuid, timestamptz);
create function gestion.add_to_invoice_draft(p_order uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  o record;
  v_at timestamptz := coalesce(p_at, now());
  v_period text;
  v_draft uuid;
  v_net bigint;
  v_vat bigint;
  v_base bigint;
  v_travel bigint;
begin
  select id, tracking_number, owner_company_id, service, payment_mode, status, lines, total_millimes, cancel_fee, cancel_fee_millimes
    into o from core.orders where id = p_order;
  if not found or o.payment_mode <> 'account' or o.owner_company_id is null then return null; end if;
  select l.draft_id into v_draft from gestion.invoice_draft_lines l where l.order_id = p_order limit 1;
  if found then return v_draft; end if;
  if o.status not in ('delivered', 'partially_delivered', 'returned', 'canceled') then return null; end if;
  -- R505 (BOR5): as issue_invoice.
  select coalesce(sum(f.amount_millimes), 0) into v_travel from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged';
  if o.status = 'canceled' then
    v_base := case when o.cancel_fee is not distinct from 'applies' then coalesce(o.cancel_fee_millimes, 0) else 0 end;
    if o.cancel_fee is distinct from 'applies' and exists (select 1 from core.pending_pickup_fees(array[p_order])) then return null; end if;
    if v_base + v_travel = 0 then return null; end if;
  end if;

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
    v_net := v_base;
  elsif o.lines is null then
    v_net := o.total_millimes;
  else
    -- PROVISIONAL (MER2): the order's stamp is not carried over (a stamp is due per invoice); its VAT is copied.
    select greatest(coalesce(sum((l ->> 'millimes')::bigint) filter (where l ->> 'kind' not in ('vat', 'stamp')), 0), 0),
           max((l ->> 'millimes')::bigint) filter (where l ->> 'kind' = 'vat')
      into v_net, v_vat from jsonb_array_elements(o.lines) as l;
  end if;

  if o.status <> 'canceled' or v_net > 0 then
    insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes, vat_millimes)
      values (v_draft, p_order, o.tracking_number, case when o.status = 'canceled' then 'cancelFee' else 'freight' end, o.service, v_net, v_vat);
  end if;
  insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes)
    select v_draft, p_order, o.tracking_number, 'travelFee', o.service, f.amount_millimes
      from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged' and f.amount_millimes > 0
     order by f.decided_at, f.mission_id;
  insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, parcel_id, parcel_index, service, net_millimes)
    select v_draft, p_order, o.tracking_number, 'returnFee', rc.parcel_id, pp.idx, o.service, rc.amount_millimes
      from core.return_charges rc
      join (select id, (row_number() over (order by position nulls last, id))::integer as idx from core.parcels where order_id = p_order) pp
        on pp.id = rc.parcel_id
     where rc.order_id = p_order and o.status <> 'canceled'
     order by pp.idx;
  return v_draft;
end $$;

revoke execute on function gestion.issue_invoice(uuid, timestamptz) from public;
revoke execute on function gestion.add_to_invoice_draft(uuid, timestamptz) from public;
-- decide_pickup_fee bills an order that is already canceled.
grant execute on function gestion.issue_invoice(uuid, timestamptz) to fastgo_order_writer;
grant execute on function gestion.add_to_invoice_draft(uuid, timestamptz) to fastgo_order_writer;

-- ---- the decision ----------------------------------------------------------------------------------------------------------------------
-- The stored role (RV-19). The order is locked first, then its pickup missions, as core.lock_parcel does. Every refusal comes before any write.
create function core.decide_pickup_fee(p_mission uuid, p_decision text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  o record;
  v_done record;
  v_after text;
  v_amount bigint;
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'admin']);
  if p_decision is null or p_decision not in ('charge', 'waive') or p_at is null then
    raise exception 'invalid decision' using errcode = 'invalid_parameter_value';
  end if;
  v_after := case p_decision when 'charge' then 'charged' else 'waived' end;
  select m.order_id into v_order from core.missions m where m.id = p_mission and m.kind = 'pickup' and m.end_reason = 'pickupFailed';
  if not found then raise exception 'failed pickup not found' using errcode = 'no_data_found'; end if;
  -- The account before the order, as every writer (0016): a close and a charge never pass each other.
  perform 1 from core.accounts a where a.id = (select x.owner_account_id from core.orders x where x.id = v_order) for share;
  select x.status, x.payment_mode, x.travel_fee_millimes into o from core.orders x where x.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  select f.decision, f.amount_millimes into v_done from core.pickup_fees f where f.mission_id = p_mission;
  if found then
    if v_done.decision <> v_after then raise exception 'already decided' using errcode = '55000', hint = 'alreadyDecided'; end if;
    return jsonb_build_object('id', p_mission, 'order_id', v_order, 'fee', v_done.decision, 'fee_millimes', v_done.amount_millimes);
  end if;
  if not exists (select 1 from core.pending_pickup_fees(array[v_order]) f where f.mission_id = p_mission) then
    raise exception 'the order ended without this fee' using errcode = '55000', hint = 'notBillable';
  end if;
  v_amount := case when p_decision = 'charge'
                then coalesce(o.travel_fee_millimes, (select s.travel_fee_millimes from core.pricing_settings s)) else 0 end;
  insert into core.pickup_fees (mission_id, order_id, decision, amount_millimes, decided_by, decided_at)
    values (p_mission, v_order, v_after, v_amount, v_actor, p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'pickupFeeDecided', 'order', v_order::text,
            jsonb_build_object('mission_id', p_mission, 'before', 'pending', 'after', v_after, 'amount_millimes', v_amount));
  -- An order already canceled is billed now (nothing else will); both functions say themselves when there is still nothing to bill.
  if o.status = 'canceled' then
    if o.payment_mode = 'account' then
      perform gestion.add_to_invoice_draft(v_order, p_at);
    else
      perform gestion.issue_invoice(v_order, p_at);
    end if;
  end if;
  return jsonb_build_object('id', p_mission, 'order_id', v_order, 'fee', v_after, 'fee_millimes', v_amount);
end $$;

-- ---- the list (BO-09) ------------------------------------------------------------------------------------------------------------------
-- The roles of core.parcel_queue (0049). Newest failure first; keyset (failure time, mission id). `fee_millimes`: what was charged, else the amount
-- `charge` would bill.
create function core.failed_pickups(p_fee text, p_after_t timestamptz, p_after_id uuid, p_limit integer)
  returns table (id uuid, order_id uuid, tracking_number text, order_status text, sender_name text, driver_name text, failure_reason text,
                 failure_note text, failure_at timestamptz, failure_photo uuid, fee text, fee_millimes bigint, cursor_t text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  with s as (
    select m.mission_id as mid, 'pending'::text as state, null::bigint as charged
      from core.pending_pickup_fees(null) m where p_fee = 'pending'
    union all
    select f.mission_id, f.decision, case when f.decision = 'charged' then f.amount_millimes end
      from core.pickup_fees f where f.decision = p_fee
  )
  select m.id, o.id, o.tracking_number, o.status, o.sender_name, a.full_name, x.reason_code, x.reason_note, x.occurred_at, x.photo_id, s.state,
         coalesce(s.charged, o.travel_fee_millimes, (select p.travel_fee_millimes from core.pricing_settings p)),
         to_char(x.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from s
    join core.missions m on m.id = s.mid
    join core.orders o on o.id = m.order_id
    left join core.accounts a on a.id = m.driver_id
    join lateral (select y.reason_code, y.reason_note, y.occurred_at, y.photo_id from core.mission_failures y
                   where y.mission_id = m.id and y.parcel_id is null order by y.occurred_at desc, y.id desc limit 1) x on true
   where p_after_id is null or x.occurred_at < p_after_t or (x.occurred_at = p_after_t and m.id < p_after_id)
   order by x.occurred_at desc, m.id desc
   limit p_limit;
end $$;

-- ---- what a cancel leaves to pay (the cancel option of an order) ----------------------------------------------------------------------
-- Charged and pending apart (a cancel with the cancellation fee ends the pending ones), for the orders the caller may see (its own, its company's, or the staff roles that read orders), stored role (RV-19).
create function core.order_travel_fees(p_orders uuid[]) returns table (order_id uuid, charged_millimes bigint, pending_millimes bigint)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found then return; end if;
  return query
  with seen as (
    select o.id, o.travel_fee_millimes from core.orders o
     where o.id = any (p_orders)
       and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
            or v_role in ('agent', 'operations', 'logistics', 'customer_service', 'admin'))
  ),
  fees as (
    select f.order_id as oid, f.amount_millimes as charged, 0::bigint as pending from core.pickup_fees f where f.order_id = any (p_orders)
    union all
    select p.order_id, 0::bigint, coalesce(s.travel_fee_millimes, (select x.travel_fee_millimes from core.pricing_settings x))
      from core.pending_pickup_fees(p_orders) p join seen s on s.id = p.order_id
  )
  select s.id, coalesce(sum(f.charged), 0)::bigint, coalesce(sum(f.pending), 0)::bigint from seen s left join fees f on f.oid = s.id group by s.id;
end $$;

-- ---- R105: what blocks closing an account (0067) --------------------------------------------------------------------------------------
-- The travel fees charged on the caller's canceled orders that wait for their invoice (another fee of the order is still pending). An open order
-- blocks the close by itself. Only the caller's own (RV-19).
create function core.unbilled_travel_fees(p_account uuid) returns bigint
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(sum(f.amount_millimes), 0)::bigint
    from core.pickup_fees f
    join core.orders o on o.id = f.order_id
   where p_account = core.app_user_id() and o.owner_account_id = p_account and o.status = 'canceled'
     and not exists (select 1 from gestion.invoices i where i.source_order_id = o.id)
$$;
grant select (source_order_id) on gestion.invoices to fastgo_order_writer;
create or replace function core.amount_due(p_account uuid) returns bigint
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select (
    coalesce((select sum(i.due_millimes - least(i.due_millimes, f.fees))
                from gestion.invoices i
                cross join lateral (select coalesce(sum(l.net_millimes), 0) as fees from gestion.invoice_lines l
                                     where l.invoice_id = i.id and l.kind = 'returnFee') f
               where i.company_id is null and i.customer_id = p_account), 0)
    + core.return_balance(p_account)
    + core.unbilled_travel_fees(p_account)
  )::bigint
$$;

-- ---- the cancel (0012), waiving the pending travel fees of a staff cancel without a fee ------------------------------------------------
-- Owned by fastgo_order_writer: drop and create.
drop function core.cancel_order(uuid, text, text, bigint, timestamptz);
create function core.cancel_order(p_order uuid, p_status text, p_fee text, p_fee_millimes bigint, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_at timestamptz;
  v_role text;
begin
  perform core.assert_order_actor(p_order, 'cancel');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  v_at := core.history_time(p_order, p_at);
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_status then
    raise exception 'order state conflict: expected %, found %', p_status, v_status using errcode = 'serialization_failure';
  end if;
  -- A final state is never canceled (again): without this a second cancel with p_status = 'canceled' would pass the compare-and-set
  -- and overwrite canceled_at, the fee and canceled_by. The states are those of packages/domain FINAL_ORDER_STATES; which states
  -- may be canceled is still the domain rule (R212), the API decides it; this is only the net.
  if v_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    raise exception 'order in a final state cannot be canceled: %', v_status using errcode = 'object_not_in_prerequisite_state';
  end if;
  if p_fee is null or p_fee not in ('none', 'applies', 'backOfficeDecides') then
    raise exception 'invalid cancel fee' using errcode = 'invalid_parameter_value';
  end if;
  -- The amount is the setting as the API read it ONCE, under the lock (core.pricing_settings is not read again here: a setting edited
  -- in between would raise a 22023 and a 500). The CHECK of the table keeps it non-negative.
  if (p_fee = 'applies') is distinct from (p_fee_millimes is not null) then
    raise exception 'invalid cancel fee amount' using errcode = 'invalid_parameter_value';
  end if;

  -- R505 (BOR5): staff who cancel a `pickup_failed` order with no fee waive every pending travel fee. BEFORE the status moves.
  if v_status = 'pickup_failed' and p_fee = 'none' then
    select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
    if v_role in ('agent', 'operations', 'logistics', 'admin') then
      with w as (
        insert into core.pickup_fees (mission_id, order_id, decision, amount_millimes, decided_by, decided_at)
          select f.mission_id, f.order_id, 'waived', 0, v_actor, v_at from core.pending_pickup_fees(array[p_order]) f
          returning mission_id)
      insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
        select v_actor, v_role, 'pickupFeeDecided', 'order', p_order::text,
               jsonb_build_object('mission_id', w.mission_id, 'before', 'pending', 'after', 'waived', 'amount_millimes', 0)
          from w;
    end if;
  end if;

  perform set_config('app.at', v_at::text, true);
  update core.orders set status = 'canceled', canceled_at = v_at, cancel_fee = p_fee,
         cancel_fee_millimes = case when p_fee = 'applies' then p_fee_millimes end, canceled_by = v_actor
   where id = p_order;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    values (p_order, 'order', p_order, p_status, 'canceled', v_actor, v_at);
  with u as (update core.parcels set status = 'canceled' where order_id = p_order and status = 'to_collect' returning id)
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    select p_order, 'parcel', u.id, 'to_collect', 'canceled', v_actor, v_at from u;
  with old as (select m.id, m.status from core.missions m
                where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null),
       u as (update core.missions m set status = 'finished', end_reason = 'orderCanceled', finished_at = v_at
              from old where m.id = old.id returning m.id)
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    select p_order, 'mission', old.id, old.status, 'finished', v_actor, v_at from old join u on u.id = old.id;
end $$;

-- ---- rights ----------------------------------------------------------------------------------------------------------------------------
revoke execute on function core.decide_pickup_fee(uuid, text, timestamptz) from public;
revoke execute on function core.failed_pickups(text, timestamptz, uuid, integer) from public;
revoke execute on function core.order_travel_fees(uuid[]) from public;
revoke execute on function core.unbilled_travel_fees(uuid) from public;
revoke execute on function core.cancel_order(uuid, text, text, bigint, timestamptz) from public;
grant execute on function core.decide_pickup_fee(uuid, text, timestamptz) to fastgo_app;
grant execute on function core.failed_pickups(text, timestamptz, uuid, integer) to fastgo_app;
grant execute on function core.order_travel_fees(uuid[]) to fastgo_app;
grant execute on function core.unbilled_travel_fees(uuid) to fastgo_app, fastgo_account_eraser;
grant execute on function core.cancel_order(uuid, text, text, bigint, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_invoice_writer, fastgo_order_writer;
alter function gestion.issue_invoice(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.add_to_invoice_draft(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.orders_travel_fee() owner to fastgo_order_writer;
alter function core.decide_pickup_fee(uuid, text, timestamptz) owner to fastgo_order_writer;
alter function core.failed_pickups(text, timestamptz, uuid, integer) owner to fastgo_order_writer;
alter function core.order_travel_fees(uuid[]) owner to fastgo_order_writer;
alter function core.unbilled_travel_fees(uuid) owner to fastgo_order_writer;
alter function core.cancel_order(uuid, text, text, bigint, timestamptz) owner to fastgo_order_writer;
revoke create on schema core, gestion from fastgo_invoice_writer, fastgo_order_writer;
