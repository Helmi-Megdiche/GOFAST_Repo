-- XB6 (GES-07, DR19, DR31, screen A27): mileage, maintenance, equipment and expenses of the fleet, with their receipts.
--
-- * Everything here is PROVISIONAL: the cahier has one line (GES-07). No approval of an expense and no accounting entry is made (the chart and
--   the paying account are to be agreed with the expert-comptable); `payment_method` is kept so entries can be made later.
-- * The readings of a vehicle are read from three places and copied nowhere: typed (`core.vehicle_mileage`), an expense with `mileage_km` and a
--   done maintenance with `done_km`. `core.vehicle_readings` is their one source and `core.check_odometer` the one rule, used by the three
--   writers once the vehicle is locked: the odometer never goes back.
-- * The receipts are documents of the library (kind `expense_receipt`, link `expense`): an accounting piece (R105), kept 120 months, never erased
--   by a period. A removed expense keeps its row and files; its receipts are no longer listed or opened.
-- * XA10: an expense of a closed month is not created, changed or removed, and its receipts are not removed. The closing counts those without a
--   receipt and warns. One exception, PROVISIONAL: a change of `mileage_km` alone is accepted (to a number or none), so a mistyped km does not
--   block the odometer of the vehicle for good; the odometer check and the audit are as for any change.
-- * The app login has no right on the four tables (RV-21): definers of fastgo_driver_writer, which read the STORED role (RV-19).
-- * Lock order of every writer: the record, then the vehicle rows by id, then the closing's advisory lock (shared). A closing only tries for that
--   lock and takes no row, so it cannot be part of a deadlock.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_driver_writer', 'fastgo_order_writer', 'fastgo_invoice_writer', 'fastgo_account_eraser'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the tables -----------------------------------------------------------------------------------------------------------------------------
create table core.vehicle_mileage (
  id uuid primary key default gen_random_uuid(),
  vehicle_id uuid not null references core.vehicles (id),
  -- a day in Africa/Tunis
  read_on date not null,
  km integer not null constraint vehicle_mileage_km check (km between 0 and 2000000),
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  constraint vehicle_mileage_removal check ((removed_at is null) = (removed_by is null))
);
create index vehicle_mileage_vehicle on core.vehicle_mileage (vehicle_id, read_on) where removed_at is null;

create table core.vehicle_maintenance (
  id uuid primary key default gen_random_uuid(),
  vehicle_id uuid not null references core.vehicles (id),
  work text not null constraint vehicle_maintenance_work check (char_length(btrim(work)) between 1 and 120),
  due_on date,
  due_km integer constraint vehicle_maintenance_due_km check (due_km between 0 and 2000000),
  -- NULL: planned
  done_on date,
  done_km integer constraint vehicle_maintenance_done_km check (done_km between 0 and 2000000),
  note text constraint vehicle_maintenance_note check (char_length(btrim(note)) between 1 and 500),
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  -- RV-23: IS NULL only, no branch can answer NULL
  constraint vehicle_maintenance_planned check (done_on is not null or due_on is not null or due_km is not null),
  constraint vehicle_maintenance_done check (done_km is null or done_on is not null),
  constraint vehicle_maintenance_removal check ((removed_at is null) = (removed_by is null))
);
create index vehicle_maintenance_vehicle on core.vehicle_maintenance (vehicle_id) where removed_at is null;

-- A reference as it is compared: no case, no space.
create function core.reference_key(p_reference text) returns text
  language sql immutable parallel safe as $$ select regexp_replace(lower(p_reference), '\s', '', 'g') $$;

create table core.equipment (
  id uuid primary key default gen_random_uuid(),
  name text not null constraint equipment_name check (char_length(btrim(name)) between 1 and 80),
  reference text constraint equipment_reference check (char_length(btrim(reference)) between 1 and 60),
  driver_id uuid references core.accounts (id),
  vehicle_id uuid references core.vehicles (id),
  condition text not null constraint equipment_condition check (condition in ('good', 'toRepair', 'lost', 'retired')),
  note text constraint equipment_note check (char_length(btrim(note)) between 1 and 500),
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  constraint equipment_one_holder check (num_nonnulls(driver_id, vehicle_id) <= 1),
  constraint equipment_holder_usable check (condition in ('good', 'toRepair') or num_nonnulls(driver_id, vehicle_id) = 0)
);
create unique index equipment_reference_key on core.equipment (core.reference_key(reference));
create index equipment_list on core.equipment (name, id);
create index equipment_driver on core.equipment (driver_id) where driver_id is not null;
create index equipment_vehicle on core.equipment (vehicle_id) where vehicle_id is not null;

create table gestion.fleet_expenses (
  id uuid primary key default gen_random_uuid(),
  category text not null constraint fleet_expenses_category
    check (category in ('fuel', 'maintenance', 'insurance', 'inspection', 'equipment', 'other')),
  -- millimes, tax included
  amount_millimes bigint not null constraint fleet_expenses_amount check (amount_millimes between 1 and 100000000000),
  spent_on date not null,
  vehicle_id uuid references core.vehicles (id),
  payment_method text not null constraint fleet_expenses_method check (payment_method in ('cash', 'transfer', 'check')),
  fuel_ml integer constraint fleet_expenses_fuel_ml check (fuel_ml between 1 and 10000000),
  mileage_km integer constraint fleet_expenses_mileage check (mileage_km between 0 and 2000000),
  supplier text constraint fleet_expenses_supplier check (char_length(btrim(supplier)) between 1 and 80),
  note text constraint fleet_expenses_note check (char_length(btrim(note)) between 1 and 500),
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  constraint fleet_expenses_vehicle check (category in ('equipment', 'other') or vehicle_id is not null),
  constraint fleet_expenses_fuel check (fuel_ml is null or category = 'fuel'),
  constraint fleet_expenses_mileage_vehicle check (mileage_km is null or vehicle_id is not null),
  constraint fleet_expenses_removal check ((removed_at is null) = (removed_by is null))
);
-- XB7 reads by vehicle and period
create index fleet_expenses_vehicle on gestion.fleet_expenses (vehicle_id, spent_on) where removed_at is null;
create index fleet_expenses_spent_on on gestion.fleet_expenses (spent_on, id) where removed_at is null;

alter table core.documents
  add column expense_id uuid references gestion.fleet_expenses (id),
  drop constraint documents_link,
  drop constraint documents_kind;
-- 0133's and 0142's rules, with the receipt of an expense.
alter table core.documents add constraint documents_kind
  check (kind in ('order_document', 'customer_document', 'contract', 'driver_document', 'vehicle_document', 'expense_receipt'));
alter table core.documents add constraint documents_link
  check (num_nonnulls(order_id, company_id, account_id, driver_id, vehicle_id, expense_id) = 1 and case kind
    when 'order_document' then order_id is not null
    when 'customer_document' then company_id is not null or account_id is not null
    when 'contract' then company_id is not null
    when 'vehicle_document' then vehicle_id is not null
    when 'expense_receipt' then expense_id is not null
    else driver_id is not null end);
create index documents_expense on core.documents (expense_id) where expense_id is not null;

alter table core.vehicle_mileage enable row level security;
alter table core.vehicle_mileage force row level security;
alter table core.vehicle_maintenance enable row level security;
alter table core.vehicle_maintenance force row level security;
alter table core.equipment enable row level security;
alter table core.equipment force row level security;
alter table gestion.fleet_expenses enable row level security;
alter table gestion.fleet_expenses force row level security;
revoke all on core.vehicle_mileage, core.vehicle_maintenance, core.equipment, gestion.fleet_expenses from public;

-- ---- what the fleet's writer may read and write ---------------------------------------------------------------------------------------------
grant select, insert on core.vehicle_mileage, core.vehicle_maintenance, core.equipment, gestion.fleet_expenses to fastgo_driver_writer;
grant update (removed_at, removed_by) on core.vehicle_mileage to fastgo_driver_writer;
grant update (vehicle_id, work, due_on, due_km, done_on, done_km, note, removed_at, removed_by) on core.vehicle_maintenance to fastgo_driver_writer;
grant update (name, reference, driver_id, vehicle_id, condition, note) on core.equipment to fastgo_driver_writer;
grant update (category, amount_millimes, spent_on, vehicle_id, payment_method, fuel_ml, mileage_km, supplier, note, removed_at, removed_by)
  on gestion.fleet_expenses to fastgo_driver_writer;
do $$
declare
  v_table text;
begin
  foreach v_table in array array['core.vehicle_mileage', 'core.vehicle_maintenance', 'core.equipment', 'gestion.fleet_expenses'] loop
    execute format('create policy driver_writer_select on %s for select to fastgo_driver_writer using (true)', v_table);
    -- DR19: only while a Logistique or Admin acts
    execute format('create policy driver_writer_insert on %s for insert to fastgo_driver_writer with check (core.actor_has(''logistics'', ''admin''))',
                   v_table);
    execute format('create policy driver_writer_update on %s for update to fastgo_driver_writer
                    using (core.actor_has(''logistics'', ''admin'')) with check (core.actor_has(''logistics'', ''admin''))', v_table);
  end loop;
end $$;

-- the receipts listed with an expense
grant select (id, kind, expense_id, file_id, created_at, removed_at) on core.documents to fastgo_driver_writer;
create policy driver_writer_receipt_select on core.documents for select to fastgo_driver_writer using (expense_id is not null);
grant select (id, file_name, mime_type) on core.files to fastgo_driver_writer;
create policy driver_writer_receipt_select on core.files for select to fastgo_driver_writer
  using (exists (select 1 from core.documents d where d.file_id = files.id and d.expense_id is not null));

-- the library (fastgo_order_writer) and the closing (fastgo_invoice_writer)
grant select (id, vehicle_id, spent_on, supplier, removed_at) on gestion.fleet_expenses to fastgo_order_writer;
create policy order_writer_select on gestion.fleet_expenses for select to fastgo_order_writer using (true);
-- FOR SHARE needs an UPDATE right; the policy's WITH CHECK refuses every actual update.
grant update (removed_at) on gestion.fleet_expenses to fastgo_order_writer;
create policy order_writer_lock on gestion.fleet_expenses for update to fastgo_order_writer using (true) with check (false);
grant select (expense_id), insert (expense_id) on core.documents to fastgo_order_writer;
grant select (id, spent_on, removed_at) on gestion.fleet_expenses to fastgo_invoice_writer;
create policy invoice_writer_select on gestion.fleet_expenses for select to fastgo_invoice_writer using (true);
grant select (expense_id, removed_at) on core.documents to fastgo_invoice_writer;
create policy invoice_writer_receipt_select on core.documents for select to fastgo_invoice_writer using (expense_id is not null);

-- "Has a receipt", one definition for the list and the closing (RV-15). Not a definer: it reads with the caller's rights.
create function gestion.expense_has_receipt(p_expense uuid) returns boolean
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.documents d where d.expense_id = p_expense and d.removed_at is null)
$$;
-- What names an expense in the library.
create function core.expense_label(p_day date, p_plate text, p_supplier text) returns text
  language sql stable parallel safe set search_path = pg_catalog as $$
  select concat_ws(' · ', to_char(p_day, 'YYYY-MM-DD'), p_plate, p_supplier)
$$;
revoke execute on function gestion.expense_has_receipt(uuid), core.expense_label(date, text, text), core.reference_key(text) from public;
grant execute on function gestion.expense_has_receipt(uuid) to fastgo_driver_writer, fastgo_invoice_writer;
grant execute on function core.expense_label(date, text, text) to fastgo_order_writer;
grant execute on function core.reference_key(text) to fastgo_driver_writer;

-- ---- the closed month, for the fleet and the library ------------------------------------------------------------------------------------------
alter table gestion.accounting_closings add column expenses_without_receipt integer not null default 0
  constraint accounting_closings_receipts check (expenses_without_receipt >= 0);
create or replace function gestion.accounting_closings_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'accounting_closings' then
    if old.reopened_at is null and new.reopened_at is not null
       and (new.id, new.month, new.closed_by, new.closed_at, new.open_cash_sessions, new.undecided_counts, new.ttn_pending, new.expenses_without_receipt,
            new.created_at)
           is not distinct from
           (old.id, old.month, old.closed_by, old.closed_at, old.open_cash_sessions, old.undecided_counts, old.ttn_pending, old.expenses_without_receipt,
            old.created_at) then
      return new;
    end if;
  end if;
  raise exception 'GES-05: a closing never changes, only its reopening is added' using errcode = 'restrict_violation';
end $$;

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- True when `p_day` is closed: 0143's books_closed_on, its shared lock first, for the writers outside the accounting.
create function gestion.fleet_books_closed(p_day date) returns boolean
  language sql volatile security definer set search_path = pg_catalog, gestion, pg_temp as $$ select gestion.books_closed_on(p_day) $$;
-- The last closed day, for the reads: no lock.
create function gestion.fleet_books_through() returns date
  language sql stable security definer set search_path = pg_catalog, gestion, pg_temp as $$ select gestion.books_closed_through() $$;
revoke execute on function gestion.fleet_books_closed(date), gestion.fleet_books_through() from public;
grant execute on function gestion.fleet_books_closed(date), gestion.fleet_books_through() to fastgo_driver_writer, fastgo_order_writer;

-- ---- XA10, "Avant la clôture": the bodies of 0143 with the expenses without a receipt ----------------------------------------------------------
drop function gestion.accounting_month_checks(date);
create function gestion.accounting_month_checks(p_month date) returns table (open_cash_sessions integer, undecided_counts integer, ttn_pending integer,
  expenses_without_receipt integer)
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  with b as (select ((p_month + interval '1 month')::date)::timestamp at time zone 'Africa/Tunis' as t_to)
  select (select count(*) from gestion.cash_sessions s, b
           where s.counted_at is null and exists (select 1 from gestion.cash_entries e where e.session_id = s.id
                          and coalesce(e.accounting_on, (e.collected_at at time zone 'Africa/Tunis')::date) < (p_month + interval '1 month')::date))::integer,
         (select count(*) from gestion.cash_sessions s, b where s.counted_at < b.t_to and s.status <> 'closed')::integer,
         (select count(*) from gestion.ttn_submissions t
            left join gestion.invoices i on i.id = t.invoice_id left join gestion.credit_notes c on c.id = t.credit_note_id, b
           where t.status in ('queued', 'sending', 'rejected') and coalesce(i.issued_at, c.issued_at) < b.t_to)::integer,
         (select count(*) from gestion.fleet_expenses x
           where x.removed_at is null and x.spent_on < (p_month + interval '1 month')::date
             and not gestion.expense_has_receipt(x.id))::integer
$$;
revoke execute on function gestion.accounting_month_checks(date) from public;

create or replace function gestion.accounting_closing_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select jsonb_build_object(
    'month', to_char(c.month, 'YYYY-MM'),
    'closed_by', gestion.weekly_party(c.closed_by),
    'closed_at', gestion.payment_ts(c.closed_at),
    'checks', jsonb_build_object('open_cash_sessions', c.open_cash_sessions, 'undecided_counts', c.undecided_counts, 'ttn_pending', c.ttn_pending,
                                 'expenses_without_receipt', c.expenses_without_receipt),
    'reopened', case when c.reopened_at is null then null else jsonb_build_object(
        'by', gestion.weekly_party(c.reopened_by), 'at', gestion.payment_ts(c.reopened_at), 'reason', c.reopen_reason) end)
    from gestion.accounting_closings c where c.id = p_id
$$;

create or replace function gestion.accounting_months(p_at timestamptz, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_next date;
  k record;
begin
  perform gestion.ledger_reader();
  if p_at is null or p_limit is null then
    raise exception 'p_at and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  v_next := gestion.accounting_next_month();
  if v_next is not null then select * into k from gestion.accounting_month_checks(v_next); end if;
  return jsonb_build_object(
    'closed_through', to_char(gestion.books_closed_through(), 'YYYY-MM-DD'),
    'next', case when v_next is null then null else jsonb_build_object(
      'month', to_char(v_next, 'YYYY-MM'),
      'ended', (v_next + interval '1 month')::date <= (p_at at time zone 'Africa/Tunis')::date,
      'checks', jsonb_build_object('open_cash_sessions', k.open_cash_sessions, 'undecided_counts', k.undecided_counts, 'ttn_pending', k.ttn_pending,
                                   'expenses_without_receipt', k.expenses_without_receipt)) end,
    'closings', coalesce((select jsonb_agg(gestion.accounting_closing_json(c.id) order by c.closed_at desc, c.id)
                            from (select x.id, x.closed_at from gestion.accounting_closings x order by x.closed_at desc, x.id limit p_limit) c), '[]'::jsonb));
end $$;

create or replace function gestion.close_accounting_month(p_month date, p_bank_checked boolean, p_open_cash_accepted boolean, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.credit_note_actor('accountant');
  v_id uuid;
  v_end date;
  k record;
begin
  if p_month is null or p_at is null or p_month <> date_trunc('month', p_month)::date then
    raise exception 'p_month (a first day) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  perform gestion.books_lock();
  select c.id into v_id from gestion.accounting_closings c where c.month = p_month and c.reopened_at is null;
  if found then return gestion.accounting_closing_json(v_id); end if;
  v_end := (p_month + interval '1 month')::date - 1;
  if v_end >= (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the month is not over' using errcode = 'invalid_parameter_value', hint = 'running';
  end if;
  if p_month is distinct from gestion.accounting_next_month() then
    raise exception 'not the next month to close' using errcode = 'invalid_parameter_value', hint = 'notNext';
  end if;
  if p_bank_checked is not true then
    raise exception 'the bank is not checked' using errcode = 'invalid_parameter_value', hint = 'bankNotChecked';
  end if;
  select * into k from gestion.accounting_month_checks(p_month);
  if k.open_cash_sessions > 0 and p_open_cash_accepted is not true then
    raise exception 'cash of the month is not counted' using errcode = 'invalid_parameter_value', hint = 'openCash';
  end if;
  insert into gestion.accounting_closings (month, closed_by, closed_at, open_cash_sessions, undecided_counts, ttn_pending,
                                           expenses_without_receipt)
    values (p_month, v_actor, p_at, k.open_cash_sessions, k.undecided_counts, k.ttn_pending, k.expenses_without_receipt)
    returning id into v_id;
  -- The closing just written ends after `v_end`'s month began, so accounting_opening reads the one before it: ask for the first day of the month.
  insert into gestion.accounting_closing_balances (closing_id, account, balance)
    select v_id, x.account, sum(x.amount)::bigint from (
      select o.account, o.balance as amount from gestion.accounting_opening(p_month) o
      union all
      select l.account, l.debit - l.credit from gestion.accounting_lines(p_month, v_end) l
    ) x group by x.account;
  if (select coalesce(sum(b.balance), 0) from gestion.accounting_closing_balances b where b.closing_id = v_id) <> 0 then
    raise exception 'GES-05: the balances of the month do not sum to 0';
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'accountingMonthClosed', 'accountingMonth', to_char(p_month, 'YYYY-MM'),
            jsonb_build_object('open_cash_sessions', k.open_cash_sessions, 'undecided_counts', k.undecided_counts, 'ttn_pending', k.ttn_pending,
                               'expenses_without_receipt', k.expenses_without_receipt));
  return gestion.accounting_closing_json(v_id);
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- the fleet ----------------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The ONE source of the readings of a vehicle. Internal (no definer).
create function core.vehicle_readings(p_vehicle uuid) returns table (source text, id uuid, km integer, read_on date)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select 'typed', m.id, m.km, m.read_on from core.vehicle_mileage m where m.vehicle_id = p_vehicle and m.removed_at is null
  union all
  select 'expense', e.id, e.mileage_km, e.spent_on from gestion.fleet_expenses e
   where e.vehicle_id = p_vehicle and e.removed_at is null and e.mileage_km is not null
  union all
  select 'maintenance', w.id, w.done_km, w.done_on from core.vehicle_maintenance w
   where w.vehicle_id = p_vehicle and w.removed_at is null and w.done_km is not null
$$;

-- The current mileage: the highest reading of the latest day.
create function core.vehicle_current_reading(p_vehicle uuid) returns table (km integer, read_on date)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select r.km, r.read_on from core.vehicle_readings(p_vehicle) r order by r.read_on desc, r.km desc limit 1
$$;

-- The odometer never goes back: against the readings of the EARLIER and of the LATER days, the record's own old one left out. The caller
-- holds the vehicle, so two writes at once cannot both pass.
create function core.check_odometer(p_vehicle uuid, p_day date, p_km integer, p_source text, p_id uuid) returns void
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.vehicle_readings(p_vehicle) r
              where (r.source, r.id) is distinct from (p_source, p_id) and r.read_on < p_day and r.km > p_km) then
    raise exception 'below an earlier reading' using errcode = '22023', hint = 'mileageBelowEarlier';
  end if;
  if exists (select 1 from core.vehicle_readings(p_vehicle) r
              where (r.source, r.id) is distinct from (p_source, p_id) and r.read_on > p_day and r.km < p_km) then
    raise exception 'above a later reading' using errcode = '22023', hint = 'mileageAboveLater';
  end if;
end $$;

-- The vehicles a write touches, locked by id so two moves cannot deadlock. NULLs are ignored.
create function core.lock_vehicles(p_ids uuid[]) returns void
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
begin
  perform 1 from core.vehicles v where v.id = any (p_ids) order by v.id for update;
end $$;

-- As packages/domain `maintenanceState` (an integration test holds them equal); the two limits come from there.
create function core.maintenance_state(p_due_on date, p_due_km integer, p_done_on date, p_mileage integer, p_today date, p_soon_days integer,
  p_soon_km integer) returns text
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select case
    when p_done_on is not null then 'done'
    -- a NULL comparison is not true: no due date or km, or no known mileage, does not count
    when p_due_on < p_today or p_mileage >= p_due_km then 'overdue'
    when p_due_on - p_today <= p_soon_days or p_due_km - p_mileage <= p_soon_km then 'soon'
    else 'planned' end
$$;

-- One audit line: the values before and after, and of a free text only its name (this log is never erased). `p_new` NULL: a removal.
create function core.fleet_audit(p_role text, p_action text, p_entity text, p_id uuid, p_old jsonb, p_new jsonb) returns void
  language sql volatile set search_path = pg_catalog, core, gestion, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  select core.app_user_id(), p_role, p_action, p_entity, p_id::text,
         jsonb_build_object(
           'before', coalesce(jsonb_object_agg(k.key, p_old -> k.key) filter (where not k.free and p_old is not null), '{}'::jsonb),
           'after', coalesce(jsonb_object_agg(k.key, p_new -> k.key) filter (where not k.free and p_new is not null), '{}'::jsonb),
           'typed', coalesce(jsonb_agg(k.key order by k.key) filter (where k.free and p_new is not null), '[]'::jsonb))
    from (select n.key, n.key in ('work', 'note', 'name', 'reference', 'supplier') as free
            from jsonb_each(coalesce(p_new, p_old)) n
           where n.key not in ('id', 'created_by', 'created_at', 'removed_at', 'removed_by')
             and (p_new is null or p_old is null and n.value <> 'null'::jsonb or p_old is not null and n.value is distinct from p_old -> n.key)) k
$$;

-- ---- mileage -----------------------------------------------------------------------------------------------------------------------------------
-- One page, newest day first then the highest km. The cursor is the last row.
create function core.mileage_list(p_vehicle uuid, p_after_on date, p_after_km integer, p_after_source text, p_after_id uuid, p_limit integer)
  returns table (source text, id uuid, km integer, read_on text, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
begin
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  if not exists (select 1 from core.vehicles v where v.id = p_vehicle) then
    raise exception 'vehicle not found' using errcode = 'no_data_found';
  end if;
  return query
    select r.source, r.id, r.km, to_char(r.read_on, 'YYYY-MM-DD'), r.source = 'typed' and v_role in ('logistics', 'admin')
      from core.vehicle_readings(p_vehicle) r
     where p_after_id is null
        or r.read_on < p_after_on
        or (r.read_on = p_after_on and (r.km < p_after_km or (r.km = p_after_km and (r.source, r.id) > (p_after_source, p_after_id))))
     order by r.read_on desc, r.km desc, r.source, r.id
     limit p_limit;
end $$;

create function core.add_mileage(p_vehicle uuid, p_day date, p_km integer, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_id uuid;
begin
  if p_day is null or p_km is null or p_at is null then
    raise exception 'the day, the km and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.lock_vehicles(array[p_vehicle]);
  if not exists (select 1 from core.vehicles v where v.id = p_vehicle) then
    raise exception 'vehicle not found' using errcode = 'no_data_found';
  end if;
  if p_day > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  perform core.check_odometer(p_vehicle, p_day, p_km, 'typed', null);
  insert into core.vehicle_mileage (vehicle_id, read_on, km, created_by, created_at)
    values (p_vehicle, p_day, p_km, core.app_user_id(), p_at) returning id into v_id;
  perform core.fleet_audit(v_role, 'vehicleMileage.added', 'vehicleMileage', v_id, null,
                           jsonb_build_object('vehicle_id', p_vehicle, 'read_on', p_day, 'km', p_km));
  return v_id;
end $$;

create function core.remove_mileage(p_vehicle uuid, p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_mileage;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from core.vehicle_mileage m where m.id = p_id and m.vehicle_id = p_vehicle for update;
  if not found then raise exception 'reading not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  update core.vehicle_mileage set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'vehicleMileage.removed', 'vehicleMileage', p_id, to_jsonb(v_old), null);
end $$;

-- ---- maintenance --------------------------------------------------------------------------------------------------------------------------------
-- The most urgent first (`grp` 0 overdue, 1 soon, 2 planned; then due_on and due_km, none last), then the done ones (`grp` 3), newest first.
-- `k1`, `k2`: that order as numbers, the key of the cursor.
create function core.maintenance_keys(p_today date, p_soon_days integer, p_soon_km integer)
  returns table (id uuid, vehicle_id uuid, work text, due_on date, due_km integer, done_on date, done_km integer, note text, state text,
                 grp integer, k1 integer, k2 integer)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select w.id, w.vehicle_id, w.work, w.due_on, w.due_km, w.done_on, w.done_km, w.note, s.state,
         case s.state when 'overdue' then 0 when 'soon' then 1 when 'planned' then 2 else 3 end,
         case when w.done_on is not null then -(w.done_on - date '2000-01-01')
              else coalesce(w.due_on - date '2000-01-01', 2147483647) end,
         case when w.done_on is not null then 0 else coalesce(w.due_km, 2147483647) end
    from core.vehicle_maintenance w
    left join lateral core.vehicle_current_reading(w.vehicle_id) r on w.done_on is null
   cross join lateral (select core.maintenance_state(w.due_on, w.due_km, w.done_on, r.km, p_today, p_soon_days, p_soon_km)) s(state)
   where w.removed_at is null
$$;

create function core.maintenance_rows(p_id uuid, p_vehicle uuid, p_state text, p_after_grp integer, p_after_k1 integer, p_after_k2 integer,
  p_after_id uuid, p_limit integer, p_at timestamptz, p_soon_days integer, p_soon_km integer)
  returns table (id uuid, vehicle jsonb, work text, due_on text, due_km integer, done_on text, done_km integer, note text, state text,
                 grp integer, k1 integer, k2 integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_limit is null or p_soon_days is null or p_soon_km is null then
    raise exception 'p_limit, p_at and the limits are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select k.id, jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate), k.work, to_char(k.due_on, 'YYYY-MM-DD'), k.due_km,
           to_char(k.done_on, 'YYYY-MM-DD'), k.done_km, k.note, k.state, k.grp, k.k1, k.k2
      from core.maintenance_keys((p_at at time zone 'Africa/Tunis')::date, p_soon_days, p_soon_km) k
      join core.vehicles v on v.id = k.vehicle_id
     where (p_id is null or k.id = p_id)
       and (p_vehicle is null or k.vehicle_id = p_vehicle)
       and (p_state is null or (k.state = 'done') = (p_state = 'done'))
       and (p_after_id is null or (k.grp, k.k1, k.k2, k.id) > (p_after_grp, p_after_k1, p_after_k2, p_after_id))
     order by k.grp, k.k1, k.k2, k.id
     limit p_limit;
end $$;

-- The mileage and the next maintenance of the vehicles of a page, one row each.
create function core.vehicle_fleet_facts(p_ids uuid[], p_at timestamptz, p_soon_days integer, p_soon_km integer)
  returns table (vehicle_id uuid, mileage_km integer, mileage_on text, next_maintenance jsonb)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_soon_days is null or p_soon_km is null then
    raise exception 'p_at and the limits are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select i.id, r.km, to_char(r.read_on, 'YYYY-MM-DD'), n.next
      from unnest(p_ids) i(id)
      left join lateral core.vehicle_current_reading(i.id) r on true
      left join lateral (
        select jsonb_build_object('id', k.id, 'work', k.work, 'due_on', to_char(k.due_on, 'YYYY-MM-DD'), 'due_km', k.due_km, 'state', k.state)
          from core.maintenance_keys((p_at at time zone 'Africa/Tunis')::date, p_soon_days, p_soon_km) k
         where k.vehicle_id = i.id and k.state <> 'done'
         order by k.grp, k.k1, k.k2, k.id limit 1) n(next) on true;
end $$;

-- The banner: planned ones overdue or soon, over ALL the vehicles in service.
create function core.maintenance_due_total(p_at timestamptz, p_soon_days integer, p_soon_km integer) returns integer
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_soon_days is null or p_soon_km is null then
    raise exception 'p_at and the limits are required' using errcode = 'null_value_not_allowed';
  end if;
  return (select count(*)::integer
            from core.maintenance_keys((p_at at time zone 'Africa/Tunis')::date, p_soon_days, p_soon_km) k
            join core.vehicles v on v.id = k.vehicle_id and v.retired_at is null
           where k.state in ('overdue', 'soon'));
end $$;

-- Adds (`p_id` NULL) or changes the fields present in `p_changes`. The same values again write nothing. The refusals are those of the contract,
-- in its order: 22023 with hints `dueRequired`, `doneKmInvalid`, `futureDate`, `vehicleNotFound`, then the odometer.
create function core.save_maintenance(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_maintenance;
  v_new core.vehicle_maintenance;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from core.vehicle_maintenance w where w.id = p_id and w.removed_at is null for update;
    if not found then raise exception 'maintenance not found' using errcode = 'no_data_found'; end if;
  end if;
  v_new := v_old;
  if p_changes ? 'vehicle_id' then v_new.vehicle_id := (p_changes ->> 'vehicle_id')::uuid; end if;
  if p_changes ? 'work' then v_new.work := p_changes ->> 'work'; end if;
  if p_changes ? 'due_on' then v_new.due_on := (p_changes ->> 'due_on')::date; end if;
  if p_changes ? 'due_km' then v_new.due_km := (p_changes ->> 'due_km')::integer; end if;
  if p_changes ? 'done_on' then v_new.done_on := (p_changes ->> 'done_on')::date; end if;
  if p_changes ? 'done_km' then v_new.done_km := (p_changes ->> 'done_km')::integer; end if;
  if p_changes ? 'note' then v_new.note := p_changes ->> 'note'; end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;

  if v_new.done_on is null and v_new.due_on is null and v_new.due_km is null then
    raise exception 'a planned one needs a date or a mileage' using errcode = '22023', hint = 'dueRequired';
  end if;
  if v_new.done_km is not null and v_new.done_on is null then
    raise exception 'a mileage done needs the day' using errcode = '22023', hint = 'doneKmInvalid';
  end if;
  perform core.lock_vehicles(array[v_old.vehicle_id, v_new.vehicle_id]);
  if v_new.done_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  if not exists (select 1 from core.vehicles v where v.id = v_new.vehicle_id) then
    raise exception 'vehicle not found' using errcode = '22023', hint = 'vehicleNotFound';
  end if;
  if v_new.done_km is not null then
    perform core.check_odometer(v_new.vehicle_id, v_new.done_on, v_new.done_km, 'maintenance', p_id);
  end if;

  if p_id is null then
    insert into core.vehicle_maintenance (vehicle_id, work, due_on, due_km, done_on, done_km, note, created_by, created_at)
      values (v_new.vehicle_id, v_new.work, v_new.due_on, v_new.due_km, v_new.done_on, v_new.done_km, v_new.note, core.app_user_id(), p_at)
      returning id into v_new.id;
  else
    update core.vehicle_maintenance set vehicle_id = v_new.vehicle_id, work = v_new.work, due_on = v_new.due_on, due_km = v_new.due_km,
           done_on = v_new.done_on, done_km = v_new.done_km, note = v_new.note
     where id = p_id;
  end if;
  perform core.fleet_audit(v_role, case when p_id is null then 'vehicleMaintenance.created' else 'vehicleMaintenance.changed' end, 'vehicleMaintenance',
                           v_new.id, case when p_id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return v_new.id;
end $$;

create function core.remove_maintenance(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.vehicle_maintenance;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from core.vehicle_maintenance w where w.id = p_id for update;
  if not found then raise exception 'maintenance not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  update core.vehicle_maintenance set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'vehicleMaintenance.removed', 'vehicleMaintenance', p_id, to_jsonb(v_old), null);
end $$;

-- ---- equipment -----------------------------------------------------------------------------------------------------------------------------------
create function core.equipment_rows(p_id uuid, p_condition text, p_driver uuid, p_vehicle uuid, p_q text, p_after_name text, p_after_id uuid,
  p_limit integer)
  returns table (id uuid, name text, reference text, driver jsonb, vehicle jsonb, condition text, note text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  return query
    select e.id, e.name, e.reference,
           case when a.id is not null then jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, '')) end,
           case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
           e.condition, e.note
      from core.equipment e
      left join core.accounts a on a.id = e.driver_id
      left join core.vehicles v on v.id = e.vehicle_id
     where (p_id is null or e.id = p_id)
       and (p_condition is null or e.condition = p_condition)
       and (p_driver is null or e.driver_id = p_driver)
       and (p_vehicle is null or e.vehicle_id = p_vehicle)
       and (p_q is null or position(lower(p_q) in lower(e.name)) > 0 or position(lower(p_q) in lower(coalesce(e.reference, ''))) > 0)
       and (p_after_id is null or (e.name, e.id) > (p_after_name, p_after_id))
     order by e.name, e.id
     limit p_limit;
end $$;

-- Adds (`p_id` NULL) or changes the fields present. A driver frees the vehicle and a vehicle the driver; lost and retired free both. Refusals in
-- the contract's order: `referenceTaken`, `notUsableDriver` / `notUsableVehicle`, `driverNotFound`, `vehicleNotFound`, `outOfService`. A holder
-- already held is not checked again.
create function core.save_equipment(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old core.equipment;
  v_new core.equipment;
  v_usable boolean;
  v_retired timestamptz;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from core.equipment e where e.id = p_id for update;
    if not found then raise exception 'equipment not found' using errcode = 'no_data_found'; end if;
  end if;
  v_new := v_old;
  if p_changes ? 'name' then v_new.name := p_changes ->> 'name'; end if;
  if p_changes ? 'reference' then v_new.reference := p_changes ->> 'reference'; end if;
  if p_changes ? 'condition' then v_new.condition := p_changes ->> 'condition'; end if;
  v_new.condition := coalesce(v_new.condition, 'good');
  if p_changes ? 'note' then v_new.note := p_changes ->> 'note'; end if;
  if p_changes ? 'driver_id' then
    v_new.driver_id := (p_changes ->> 'driver_id')::uuid;
    if v_new.driver_id is not null then v_new.vehicle_id := null; end if;
  end if;
  if p_changes ? 'vehicle_id' then
    v_new.vehicle_id := (p_changes ->> 'vehicle_id')::uuid;
    if v_new.vehicle_id is not null then v_new.driver_id := null; end if;
  end if;

  if exists (select 1 from core.equipment e where core.reference_key(e.reference) = core.reference_key(v_new.reference)
              and e.id is distinct from p_id) then
    raise exception 'reference taken' using errcode = '22023', hint = 'referenceTaken';
  end if;
  v_usable := v_new.condition in ('good', 'toRepair');
  if not v_usable then
    if p_changes ->> 'driver_id' is not null then
      raise exception 'no holder' using errcode = '55000', hint = 'notUsableDriver';
    end if;
    if p_changes ->> 'vehicle_id' is not null then
      raise exception 'no holder' using errcode = '55000', hint = 'notUsableVehicle';
    end if;
    v_new.driver_id := null;
    v_new.vehicle_id := null;
  end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;

  if v_new.driver_id is not null and v_new.driver_id is distinct from v_old.driver_id then
    perform 1 from core.accounts a where a.id = v_new.driver_id and a.role = 'driver' and a.status = 'active' for share;
    if not found then raise exception 'driver not found' using errcode = '22023', hint = 'driverNotFound'; end if;
  end if;
  if v_new.vehicle_id is not null and v_new.vehicle_id is distinct from v_old.vehicle_id then
    select v.retired_at into v_retired from core.vehicles v where v.id = v_new.vehicle_id for share;
    if not found then raise exception 'vehicle not found' using errcode = '22023', hint = 'vehicleNotFound'; end if;
    if v_retired is not null then raise exception 'out of service' using errcode = '55000', hint = 'outOfService'; end if;
  end if;

  begin
    if p_id is null then
      insert into core.equipment (name, reference, driver_id, vehicle_id, condition, note, created_by, created_at)
        values (v_new.name, v_new.reference, v_new.driver_id, v_new.vehicle_id, v_new.condition, v_new.note, core.app_user_id(), p_at)
        returning id into v_new.id;
    else
      update core.equipment set name = v_new.name, reference = v_new.reference, driver_id = v_new.driver_id, vehicle_id = v_new.vehicle_id,
             condition = v_new.condition, note = v_new.note
       where id = p_id;
    end if;
  exception when unique_violation then
    raise exception 'reference taken' using errcode = '22023', hint = 'referenceTaken';
  end;
  -- the history of the holders is this log
  perform core.fleet_audit(v_role, case when p_id is null then 'equipment.created' else 'equipment.changed' end, 'equipment', v_new.id,
                           case when p_id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return v_new.id;
end $$;

-- ---- expenses ------------------------------------------------------------------------------------------------------------------------------------
-- An expense as the contract gives it. Internal (no definer): the caller has checked the role.
create function core.fleet_expense_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', e.id, 'category', e.category, 'amount_millimes', e.amount_millimes, 'spent_on', to_char(e.spent_on, 'YYYY-MM-DD'),
    'vehicle', case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
    'payment_method', e.payment_method, 'fuel_ml', e.fuel_ml, 'mileage_km', e.mileage_km, 'supplier', e.supplier, 'note', e.note,
    'receipts', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'name', f.file_name, 'content_type', f.mime_type)
                                           order by d.created_at, d.id)
                            from core.documents d join core.files f on f.id = d.file_id
                           where d.expense_id = e.id and d.removed_at is null), '[]'::jsonb),
    'editable', not coalesce(e.spent_on <= gestion.fleet_books_through(), false),
    'entered_by', jsonb_build_object('id', a.id, 'name', a.full_name),
    'entered_at', to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    from gestion.fleet_expenses e
    left join core.vehicles v on v.id = e.vehicle_id
    join core.accounts a on a.id = e.created_by
   where e.id = p_id and e.removed_at is null
$$;

-- NULL: unknown or removed.
create function core.fleet_expense(p_id uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'accountant', 'admin']);
  return core.fleet_expense_json(p_id);
end $$;

-- One page, newest day first; the total and the count over every match, read in the same statement.
create function core.fleet_expense_list(p_vehicle uuid, p_category text, p_from date, p_to date, p_missing boolean, p_after_day date,
  p_after_id uuid, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set plan_cache_mode = force_custom_plan as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'accountant', 'admin']);
  if p_limit is null or p_missing is null then
    raise exception 'p_limit and p_missing are required' using errcode = 'null_value_not_allowed';
  end if;
  return (
    with m as materialized (
      select e.id, e.spent_on, e.amount_millimes from gestion.fleet_expenses e
       where e.removed_at is null
         and (p_vehicle is null or e.vehicle_id = p_vehicle)
         and (p_category is null or e.category = p_category)
         and (p_from is null or e.spent_on >= p_from)
         and (p_to is null or e.spent_on <= p_to)
         and (not p_missing or not gestion.expense_has_receipt(e.id))
    ), page as (
      select m.id, m.spent_on from m
       where p_after_id is null or (m.spent_on, m.id) < (p_after_day, p_after_id)
       order by m.spent_on desc, m.id desc
       limit p_limit
    )
    select jsonb_build_object(
      'total_millimes', (select coalesce(sum(m.amount_millimes), 0) from m),
      'count', (select count(*) from m),
      'items', coalesce((select jsonb_agg(core.fleet_expense_json(p.id) order by p.spent_on desc, p.id desc) from page p), '[]'::jsonb)));
end $$;

-- Adds (`p_id` NULL) or changes the fields present. The same values again write nothing, closed month or not. Refusals in the contract's order:
-- `vehicleRequired`, `fuelNotFuel`, `mileageNoVehicle`, `futureDate`, `monthClosed` (the old or the new day), `vehicleNotFound`, the odometer.
-- A change whose only difference is `mileage_km` passes a closed month.
create function core.save_fleet_expense(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old gestion.fleet_expenses;
  v_new gestion.fleet_expenses;
  v_rest gestion.fleet_expenses;
  v_closed boolean;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from gestion.fleet_expenses e where e.id = p_id and e.removed_at is null for update;
    if not found then raise exception 'expense not found' using errcode = 'no_data_found'; end if;
  end if;
  v_new := v_old;
  if p_changes ? 'category' then v_new.category := p_changes ->> 'category'; end if;
  if p_changes ? 'amount_millimes' then v_new.amount_millimes := (p_changes ->> 'amount_millimes')::bigint; end if;
  if p_changes ? 'spent_on' then v_new.spent_on := (p_changes ->> 'spent_on')::date; end if;
  if p_changes ? 'vehicle_id' then v_new.vehicle_id := (p_changes ->> 'vehicle_id')::uuid; end if;
  if p_changes ? 'payment_method' then v_new.payment_method := p_changes ->> 'payment_method'; end if;
  if p_changes ? 'fuel_ml' then v_new.fuel_ml := (p_changes ->> 'fuel_ml')::integer; end if;
  if p_changes ? 'mileage_km' then v_new.mileage_km := (p_changes ->> 'mileage_km')::integer; end if;
  if p_changes ? 'supplier' then v_new.supplier := p_changes ->> 'supplier'; end if;
  if p_changes ? 'note' then v_new.note := p_changes ->> 'note'; end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;

  if v_new.vehicle_id is null and v_new.category not in ('equipment', 'other') then
    raise exception 'this category needs a vehicle' using errcode = '22023', hint = 'vehicleRequired';
  end if;
  if v_new.fuel_ml is not null and v_new.category <> 'fuel' then
    raise exception 'litres are of fuel only' using errcode = '22023', hint = 'fuelNotFuel';
  end if;
  if v_new.mileage_km is not null and v_new.vehicle_id is null then
    raise exception 'a mileage needs a vehicle' using errcode = '22023', hint = 'mileageNoVehicle';
  end if;
  perform core.lock_vehicles(array[v_old.vehicle_id, v_new.vehicle_id]);
  if v_new.spent_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  -- XA10: neither the day it was nor the day it would be. NULL (a new one has no old day) is not closed.
  v_closed := gestion.fleet_books_closed(v_old.spent_on) or gestion.fleet_books_closed(v_new.spent_on);
  -- the record as it would be, but with its old km
  v_rest := v_new;
  v_rest.mileage_km := v_old.mileage_km;
  if v_closed and (p_id is null or v_rest is distinct from v_old) then
    raise exception 'the accounting month is closed' using errcode = '22023', hint = 'monthClosed';
  end if;
  if v_new.vehicle_id is not null and not exists (select 1 from core.vehicles v where v.id = v_new.vehicle_id) then
    raise exception 'vehicle not found' using errcode = '22023', hint = 'vehicleNotFound';
  end if;
  if v_new.mileage_km is not null then
    perform core.check_odometer(v_new.vehicle_id, v_new.spent_on, v_new.mileage_km, 'expense', p_id);
  end if;

  if p_id is null then
    insert into gestion.fleet_expenses (category, amount_millimes, spent_on, vehicle_id, payment_method, fuel_ml, mileage_km, supplier, note,
                                        created_by, created_at)
      values (v_new.category, v_new.amount_millimes, v_new.spent_on, v_new.vehicle_id, v_new.payment_method, v_new.fuel_ml, v_new.mileage_km,
              v_new.supplier, v_new.note, core.app_user_id(), p_at)
      returning id into v_new.id;
  else
    update gestion.fleet_expenses set category = v_new.category, amount_millimes = v_new.amount_millimes, spent_on = v_new.spent_on,
           vehicle_id = v_new.vehicle_id, payment_method = v_new.payment_method, fuel_ml = v_new.fuel_ml, mileage_km = v_new.mileage_km,
           supplier = v_new.supplier, note = v_new.note
     where id = p_id;
  end if;
  perform core.fleet_audit(v_role, case when p_id is null then 'fleetExpense.created' else 'fleetExpense.changed' end, 'fleetExpense',
                           v_new.id, case when p_id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  return v_new.id;
end $$;

create function core.remove_fleet_expense(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_old gestion.fleet_expenses;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from gestion.fleet_expenses e where e.id = p_id for update;
  if not found then raise exception 'expense not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  if gestion.fleet_books_closed(v_old.spent_on) then
    raise exception 'the accounting month is closed' using errcode = '55000', hint = 'monthClosed';
  end if;
  update gestion.fleet_expenses set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'fleetExpense.removed', 'fleetExpense', p_id, to_jsonb(v_old), null);
end $$;

revoke execute on function core.vehicle_readings(uuid), core.vehicle_current_reading(uuid),
  core.check_odometer(uuid, date, integer, text, uuid), core.lock_vehicles(uuid[]),
  core.maintenance_state(date, integer, date, integer, date, integer, integer), core.fleet_audit(text, text, text, uuid, jsonb, jsonb),
  core.maintenance_keys(date, integer, integer), core.fleet_expense_json(uuid),
  core.mileage_list(uuid, date, integer, text, uuid, integer), core.add_mileage(uuid, date, integer, timestamptz),
  core.remove_mileage(uuid, uuid, timestamptz),
  core.maintenance_rows(uuid, uuid, text, integer, integer, integer, uuid, integer, timestamptz, integer, integer),
  core.vehicle_fleet_facts(uuid[], timestamptz, integer, integer), core.maintenance_due_total(timestamptz, integer, integer),
  core.save_maintenance(uuid, jsonb, timestamptz), core.remove_maintenance(uuid, timestamptz),
  core.equipment_rows(uuid, text, uuid, uuid, text, text, uuid, integer), core.save_equipment(uuid, jsonb, timestamptz),
  core.fleet_expense(uuid), core.fleet_expense_list(uuid, text, date, date, boolean, date, uuid, integer),
  core.save_fleet_expense(uuid, jsonb, timestamptz), core.remove_fleet_expense(uuid, timestamptz) from public;
grant execute on function core.mileage_list(uuid, date, integer, text, uuid, integer), core.add_mileage(uuid, date, integer, timestamptz),
  core.remove_mileage(uuid, uuid, timestamptz),
  core.maintenance_rows(uuid, uuid, text, integer, integer, integer, uuid, integer, timestamptz, integer, integer),
  core.vehicle_fleet_facts(uuid[], timestamptz, integer, integer), core.maintenance_due_total(timestamptz, integer, integer),
  core.save_maintenance(uuid, jsonb, timestamptz), core.remove_maintenance(uuid, timestamptz),
  core.equipment_rows(uuid, text, uuid, uuid, text, text, uuid, integer), core.save_equipment(uuid, jsonb, timestamptz),
  core.fleet_expense(uuid), core.fleet_expense_list(uuid, text, date, date, boolean, date, uuid, integer),
  core.save_fleet_expense(uuid, jsonb, timestamptz), core.remove_fleet_expense(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the documents: the bodies of 0133 and 0142, with the receipts ------------------------------------------------------------------------------
-- 0133's lists, with the receipt (packages/domain documents.ts; an integration test calls every cell both ways). Its managers are the default.
create or replace function core.document_readers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'invoice' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'credit_note' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'delivery_proof' then array['operations', 'agent', 'customer_service', 'admin']
    when 'application_paper' then array['management', 'operations', 'logistics', 'admin']
    when 'order_document' then array['operations', 'agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['management', 'operations', 'agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['management', 'operations', 'accountant', 'admin']
    when 'driver_document' then array['management', 'operations', 'logistics', 'admin', 'hr']
    when 'vehicle_document' then array['management', 'operations', 'logistics', 'admin']
    when 'expense_receipt' then array['management', 'operations', 'logistics', 'accountant', 'admin']
    else array[]::text[] end
$$;
create or replace function core.document_adders(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'order_document' then array['agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['accountant', 'admin']
    when 'driver_document' then array['logistics', 'admin', 'hr']
    when 'vehicle_document' then array['logistics', 'admin']
    when 'expense_receipt' then array['logistics', 'accountant', 'admin']
    else array[]::text[] end
$$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.document_uploads(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'upload'::text, d.id, d.kind, f.file_name, f.mime_type, l.type, l.id, l.label, d.created_at,
           case d.kind when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                       when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                       when 'vehicle_document' then s.document_vehicle_months
                       -- an accounting piece (R105): as an invoice, no setting
                       when 'expense_receipt' then 120 end,
           d.expires_on,
           (me.role = any (core.document_managers(d.kind))
             or (d.created_by = me.id and me.role = any (core.document_adders(d.kind))))
             -- nobody removes the receipt of a closed month
             and not coalesce(x.spent_on <= gestion.fleet_books_through(), false)
      from (select a.id, a.role from core.accounts a where a.id = core.app_user_id() and a.status = 'active') me
     cross join core.pricing_settings s
      join core.documents d on d.removed_at is null and me.role = any (core.document_readers(d.kind))
      join core.files f on f.id = d.file_id and f.scanned_at is not null
      left join core.orders o on o.id = d.order_id
      left join core.companies c on c.id = d.company_id
      left join core.accounts p on p.id = coalesce(d.account_id, d.driver_id)
      left join core.vehicles v on v.id = d.vehicle_id
      left join core.accounts w on w.id = v.driver_id
      left join gestion.fleet_expenses x on x.id = d.expense_id
      left join core.vehicles xv on xv.id = x.vehicle_id
     cross join lateral (select case when d.order_id is not null then 'order' when d.driver_id is not null then 'driver'
                                     when d.vehicle_id is not null then 'vehicle'
                                     when d.expense_id is not null then 'expense' else 'customer' end,
                                coalesce(d.order_id, d.company_id, d.account_id, d.driver_id, d.vehicle_id, d.expense_id),
                                -- an expense first: vehicle_label of no vehicle is '', not NULL
                                case when d.expense_id is not null then core.expense_label(x.spent_on, xv.plate, x.supplier)
                                     else coalesce(o.tracking_number, c.legal_name, p.full_name,
                                                   core.vehicle_label(v.plate, v.name, w.full_name), '') end) l(type, id, label)
     where (p_only is null or d.id = p_only)
       -- the receipts of a removed expense are neither listed nor opened
       and x.removed_at is null
       and (p_link_id is null
            or (p_link_type = 'order' and d.order_id = p_link_id)
            or (p_link_type = 'driver' and d.driver_id = p_link_id)
            or (p_link_type = 'vehicle' and d.vehicle_id = p_link_id)
            or (p_link_type = 'expense' and d.expense_id = p_link_id)
            or (p_link_type = 'customer' and (d.company_id = p_link_id or d.account_id = p_link_id)))
       and (p_after_id is null or (d.created_at, d.id) < (p_after_at, p_after_id))
       and core.document_matches(d.kind, f.file_name, l.label, p_kinds, p_q, p_match_kinds)
     order by d.created_at desc, d.id desc
     limit p_limit;
end $$;

create or replace function core.create_document(p_kind text, p_link uuid, p_expires date, p_key text, p_mime text, p_size integer, p_sha text,
  p_name text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
  v_order uuid;
  v_company uuid;
  v_account uuid;
  v_driver uuid;
  v_vehicle uuid;
  v_expense uuid;
  v_id uuid;
begin
  if p_kind is null or p_link is null or p_at is null then
    raise exception 'kind, link and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role = any (core.document_adders(p_kind)) for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_kind = 'order_document' then
    select o.id into v_order from core.orders o where o.id = p_link;
  elsif p_kind in ('customer_document', 'contract') then
    -- a contract: an active merchant company only; a closed company keeps the documents of a customer
    select c.id into v_company from core.companies c where c.id = p_link and (p_kind = 'customer_document' or c.status = 'active');
    if v_company is null and p_kind = 'customer_document' then
      select a.id into v_account from core.accounts a
       where a.id = p_link and a.kind = 'customer' and a.role = 'individual' and a.status = 'active' for share;
    end if;
  elsif p_kind = 'vehicle_document' then
    select v.id into v_vehicle from core.vehicles v where v.id = p_link;
  elsif p_kind = 'expense_receipt' then
    -- locked: nothing is added to an expense being removed (RV-20). A closed month takes a receipt too.
    select e.id into v_expense from gestion.fleet_expenses e where e.id = p_link and e.removed_at is null for share;
  else
    select a.id into v_driver from core.accounts a where a.id = p_link and a.role = 'driver' and a.status = 'active' for share;
  end if;
  if num_nonnulls(v_order, v_company, v_account, v_driver, v_vehicle, v_expense) = 0 then
    raise exception 'nothing to link to' using errcode = '22023', hint = 'linkNotFound';
  end if;
  if p_key is null then return null; end if;
  if p_key !~ '^document/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.documents (id, kind, order_id, company_id, account_id, driver_id, vehicle_id, expense_id, file_id, expires_on, created_by,
                              created_at)
    values (gen_random_uuid(), p_kind, v_order, v_company, v_account, v_driver, v_vehicle, v_expense, v_file, p_expires, v_actor, p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'document.added', 'document', v_id::text,
            jsonb_build_object('kind', p_kind, 'link_id', p_link));
  return v_id;
end $$;

create or replace function core.remove_document(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_kind text;
  v_owner uuid;
  v_removed timestamptz;
  v_expense uuid;
  v_spent date;
  v_gone timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  select d.kind, d.created_by, d.expense_id into v_kind, v_owner, v_expense from core.documents d where d.id = p_id;
  if v_kind is null or v_role is null or not v_role = any (core.document_readers(v_kind)) then
    raise exception 'document not found' using errcode = 'no_data_found';
  end if;
  if v_expense is not null then
    -- locked: its day cannot move, nor the expense be removed, until this ends
    select e.spent_on, e.removed_at into v_spent, v_gone from gestion.fleet_expenses e where e.id = v_expense for share;
    if v_gone is not null then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  end if;
  if not (v_role = any (core.document_managers(v_kind)) or (v_owner = v_actor and v_role = any (core.document_adders(v_kind)))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- XA10: a receipt of a closed month stays. One already removed is answered as before.
  if v_expense is not null and exists (select 1 from core.documents d where d.id = p_id and d.removed_at is null)
     and gestion.fleet_books_closed(v_spent) then
    raise exception 'the accounting month is closed' using errcode = '55000', hint = 'monthClosed';
  end if;
  -- The policy lets this update see only a row not removed yet: of two calls at once, one finds it.
  update core.documents set removed_at = p_at, removed_by = v_actor where id = p_id and removed_at is null returning removed_at into v_removed;
  if v_removed is null then return; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'document.removed', 'document', p_id::text, jsonb_build_object('kind', v_kind));
end $$;

create or replace function core.document_links(p_kind text, p_q text) returns table (id uuid, label text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_q text := lower(p_q);
  -- a local number (8 digits) or E.164, spaces allowed
  v_phone text := case when replace(p_q, ' ', '') ~ '^[0-9]{8}$' then '+216' || replace(p_q, ' ', '') else replace(p_q, ' ', '') end;
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_adders(p_kind))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if v_q is null or char_length(v_q) < 2 then return; end if;
  if p_kind = 'order_document' then
    return query select o.id, o.tracking_number from core.orders o
      where starts_with(lower(o.tracking_number), v_q) order by o.tracking_number limit 10;
  elsif p_kind in ('customer_document', 'contract') then
    return query
      select r.id, r.label from (
        select c.id, c.legal_name as label from core.companies c
         where (p_kind = 'customer_document' or c.status = 'active')
           and (position(v_q in lower(c.legal_name)) > 0
                or exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                            where m.company_id = c.id and m.removed_at is null and a.phone_e164 = v_phone))
        union all
        select a.id, coalesce(a.full_name, '') from core.accounts a
         where p_kind = 'customer_document' and a.kind = 'customer' and a.role = 'individual' and a.status = 'active'
           and (position(v_q in lower(coalesce(a.full_name, ''))) > 0 or a.phone_e164 = v_phone)) r
       order by r.label, r.id limit 10;
  elsif p_kind = 'vehicle_document' then
    -- a plate is found with or without its spaces
    return query select v.id, core.vehicle_label(v.plate, v.name, a.full_name)
      from core.vehicles v left join core.accounts a on a.id = v.driver_id
     where position(v_q in lower(core.vehicle_label(v.plate, v.name, a.full_name))) > 0
        or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
     order by v.retired_at nulls first, 2, v.id limit 10;
  elsif p_kind = 'expense_receipt' then
    return query select e.id, core.expense_label(e.spent_on, v.plate, e.supplier)
      from gestion.fleet_expenses e left join core.vehicles v on v.id = e.vehicle_id
     where e.removed_at is null
       and (position(v_q in lower(coalesce(e.supplier, ''))) > 0
            or position(v_q in lower(coalesce(v.plate, ''))) > 0
            or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
            or position(v_q in lower(coalesce(v.name, ''))) > 0
            or to_char(e.spent_on, 'YYYY-MM-DD') = v_q)
     order by e.spent_on desc, e.id desc limit 10;
  else
    return query select a.id, a.full_name from core.accounts a
      where a.role = 'driver' and a.status = 'active' and position(v_q in lower(a.full_name)) > 0
      order by a.full_name, a.id limit 10;
  end if;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- 0133's pass, which never takes a receipt (R105).
grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);
create or replace function core.expire_documents(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_id uuid;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_id in
    select d.id
      from core.documents d
     cross join core.pricing_settings s
     cross join lateral (select case d.kind
                           when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                           when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                           when 'vehicle_document' then s.document_vehicle_months end) k(months)
     -- an expense receipt is an accounting piece (R105): no period erases it
     where k.months is not null and d.kind <> 'expense_receipt'
       -- greatest() ignores the NULL of a document with no expiry date
       and greatest(d.created_at, (d.expires_on + 1)::timestamp at time zone 'Africa/Tunis') + make_interval(months => k.months) < now()
     order by d.created_at, d.id limit p_limit
       for update of d skip locked
  loop
    perform core.erase_document(v_id);
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
