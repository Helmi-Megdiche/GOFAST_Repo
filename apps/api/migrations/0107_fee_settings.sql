-- RA3 (BO-13, R212, R504, R505, DR34, CC3, T43): the four fees are settings, and a fee a customer was shown or was charged never changes.
-- Numbered 0107: 0106 is taken by another pull request.
--
-- * `cancel_fee_millimes`, `retry_fee_millimes`, `return_fee_millimes`, `travel_fee_millimes` change by request and approval (0086).
-- * A quote keeps the retry, return and travel fees it announced; the order made from it takes them, an order without a quote takes the settings.
--   An order that names a quote which is not there is refused.
--   The application never chooses them. The cancel fee is the setting at the cancel, compared with what the customer saw (R212, 0012).
-- * Orders from before 0069 had no return fee and followed the setting: they are frozen at what was announced until now.
-- * The new delivery attempts of an ended order are billed, one `retryFee` line per order (R504).
--
-- RV-21: the app writes nothing here. Time and amounts come from the rows.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- they change by request and approval (0086) ---------------------------------------------------------------------------------------
-- 0093's rule and CHECK with the four fees.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('mission_offer_seconds',       'seconds',  true,  1,  86400),
      ('mission_refusals_alert',      'count',    true,  1,  1000),
      ('driver_presence_seconds',     'seconds',  false, 1,  86400),
      ('proof_distance_alert_m',      'meters',   true,  1,  100000),
      ('driver_alerts_escalate_count', 'count',   true,  1,  1000),
      ('driver_alerts_window_hours',  'hours',    true,  1,  8760),
      ('promise_express_hours',       'hours',    false, 1,  720),
      ('promise_standard_days',       'days',     false, 1,  30),
      ('confirm_alert_express_minutes',  'minutes', false, 1,  10080),
      ('confirm_alert_standard_minutes', 'minutes', false, 1,  10080),
      ('cancel_fee_millimes',         'millimes', false, 0,  100000000),
      ('retry_fee_millimes',          'millimes', false, 0,  100000000),
      ('return_fee_millimes',         'millimes', false, 0,  100000000),
      ('travel_fee_millimes',         'millimes', false, 0,  100000000),
      ('night_surcharge_millimes',    'millimes', false, 1,  100000000),
      ('night_ceiling_millimes',      'millimes', false, 1,  100000000),
      ('night_start_hour',            'hour',     false, 0,  23),
      ('night_end_hour',              'hour',     false, 0,  23),
      ('rain_surcharge_millimes',     'millimes', false, 1,  100000000),
      ('rain_ceiling_millimes',       'millimes', false, 1,  100000000),
      ('demand_surcharge_millimes',   'millimes', false, 1,  100000000),
      ('demand_ceiling_millimes',     'millimes', false, 1,  100000000),
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;

alter table gestion.setting_changes drop constraint setting_changes_setting;
alter table gestion.setting_changes add constraint setting_changes_setting check (setting in (
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'auto_confirm_max_millimes',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (cancel_fee_millimes, retry_fee_millimes, return_fee_millimes, travel_fee_millimes),
      update (cancel_fee_millimes, retry_fee_millimes, return_fee_millimes, travel_fee_millimes)
  on core.pricing_settings to fastgo_invoice_writer;

-- ---- the fees a quote announces ---------------------------------------------------------------------------------------------------------
-- The defaults fill the quotes that are alive (what was announced until now), then go: the trigger writes every new one.
alter table core.quotes
  add column retry_fee_millimes bigint not null default 0 constraint quotes_retry_fee check (retry_fee_millimes >= 0),
  add column return_fee_millimes bigint not null default 5000 constraint quotes_return_fee check (return_fee_millimes >= 0),
  add column travel_fee_millimes bigint not null default 5000 constraint quotes_travel_fee check (travel_fee_millimes >= 0);
alter table core.quotes
  alter column retry_fee_millimes drop default,
  alter column return_fee_millimes drop default,
  alter column travel_fee_millimes drop default;
grant select (retry_fee_millimes, return_fee_millimes, travel_fee_millimes) on core.quotes to fastgo_readonly;

-- Invoker's rights: the app reads the settings and the quotes. Whatever the insert carries is overwritten.
create function core.quotes_fees() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  select s.retry_fee_millimes, s.return_fee_millimes, s.travel_fee_millimes
    into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes
    from core.pricing_settings s;
  return new;
end $$;
revoke execute on function core.quotes_fees() from public;
create trigger quotes_fees before insert on core.quotes
  for each row execute function core.quotes_fees();

-- ---- the fees an order keeps ------------------------------------------------------------------------------------------------------------
alter table core.orders add column retry_fee_millimes bigint not null default 0
  constraint orders_retry_fee check (retry_fee_millimes >= 0);
alter table core.orders alter column retry_fee_millimes drop default;
grant select (retry_fee_millimes) on core.orders to fastgo_readonly;

-- A rewrite by the owner: no UPDATE, so no trigger runs and `updated_at` stays; row-level security does not apply to it.
alter table core.orders
  alter column return_fee_millimes type bigint using coalesce(return_fee_millimes, 5000),
  alter column travel_fee_millimes type bigint using coalesce(travel_fee_millimes, 5000);
alter table core.orders
  alter column return_fee_millimes set not null,
  alter column travel_fee_millimes set not null;

drop trigger orders_return_fee on core.orders;
drop function core.orders_return_fee();
drop trigger orders_travel_fee on core.orders;
drop function core.orders_travel_fee();

-- From the order's quote; from the settings only for an order without a quote. A quote that is named and not found refuses the order: it never
-- takes today's fees (an expired quote is refused before the insert and purged only 24 h later). Invoker's rights, as quotes_fees: a definer
-- owned by the migrator would see no quote (row-level security is forced).
create function core.orders_fees() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.quote_id is null then
    select s.retry_fee_millimes, s.return_fee_millimes, s.travel_fee_millimes
      into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes
      from core.pricing_settings s;
  else
    select q.retry_fee_millimes, q.return_fee_millimes, q.travel_fee_millimes
      into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes
      from core.quotes q where q.id = new.quote_id;
    if not found then
      raise exception 'the order''s quote does not exist' using errcode = 'foreign_key_violation';
    end if;
  end if;
  return new;
end $$;
revoke execute on function core.orders_fees() from public;
create trigger orders_fees before insert on core.orders
  for each row execute function core.orders_fees();

-- ---- R504: the new delivery attempts of an ended order ----------------------------------------------------------------------------------
-- `attempts` counts the failed deliveries (0028). A parcel delivered after n failures had n new attempts; one that was not delivered had n - 1.
-- The parcels go out together: the order's number is the greatest, not the sum. A lost parcel and a return at GOFAST's fault count nothing.
create function core.order_new_attempts(p_order uuid) returns integer
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(max(greatest(p.attempts + (p.status = 'handed_over')::integer - 1, 0)), 0)::integer
    from core.parcels p
   where p.order_id = p_order and p.status <> 'lost' and p.return_fault is distinct from 'gofast'
$$;
revoke execute on function core.order_new_attempts(uuid) from public;
grant execute on function core.order_new_attempts(uuid) to fastgo_invoice_writer;
grant select (attempts, status, return_fault) on core.parcels to fastgo_invoice_writer;
grant select (retry_fee_millimes) on core.orders to fastgo_invoice_writer;

-- ---- the invoice and the draft of an ended order (0094), with the retry fee ---------------------------------------------------------------
alter table gestion.invoice_lines drop constraint invoice_lines_kind,
  add constraint invoice_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee', 'travelFee', 'retryFee'));
alter table gestion.invoice_draft_lines drop constraint invoice_draft_lines_kind,
  add constraint invoice_draft_lines_kind check (kind in ('freight', 'returnFee', 'cancelFee', 'travelFee', 'retryFee'));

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
  v_retry := 0;
  if o.status <> 'canceled' then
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
      from core.pickup_fees f where f.order_id = p_order and f.decision = 'charged' and f.amount_millimes > 0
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
  v_retry bigint;
begin
  select id, tracking_number, owner_company_id, service, payment_mode, status, lines, total_millimes, cancel_fee, cancel_fee_millimes,
         retry_fee_millimes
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
  -- R504 (RA3): as issue_invoice.
  v_retry := case when o.status = 'canceled' then 0 else core.order_new_attempts(p_order) * o.retry_fee_millimes end;
  if v_retry > 0 then
    insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes)
      values (v_draft, p_order, o.tracking_number, 'retryFee', o.service, v_retry);
  end if;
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

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.issue_invoice(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.add_to_invoice_draft(uuid, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
