-- GES-10: the supplier purchases ("achats fournisseurs") and the fleet expenses they cover.
--
-- * Everything here is PROVISIONAL: the cahier has one line (GES-10) and no screen. No approval, no payment and no accounting entry is made
--   (the chart and the paying account are to be agreed with the expert-comptable).
-- * The expenses a purchase covers (GES-07) are part of its amount, never added to it. An expense is covered by one purchase at most (the key of
--   the link table). Expenses above the amount are accepted: the screen says so.
-- * A removed purchase keeps its row, its links are deleted: its expenses are free again and its number can be used again. The link of an expense
--   removed since stays; no read gives it.
-- * A supplier's number is taken once, supplier and number compared as core.reference_key does; none is checked without a number.
-- * XA10: a purchase of a closed month is not created, changed or removed, nor moved into one. An expense of a closed month can still be
--   covered: it does not change.
-- * DR02 reads (Direction, Opérations, Comptable, Admin), the Comptable alone writes. The app login has no right on the two tables (RV-21):
--   definers of fastgo_driver_writer, which read the STORED role (RV-19).
-- * Lock order: the purchase, then the closing's advisory lock (shared). An expense is not locked by a read of ours: one removed while it is linked is
--   the same as one removed after. The key of the link table takes its share lock on the expense, last, in the order of the ids.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.supplier_purchases (
  id uuid primary key default gen_random_uuid(),
  supplier text not null constraint supplier_purchases_supplier check (char_length(btrim(supplier)) between 1 and 80),
  reference text constraint supplier_purchases_reference check (char_length(btrim(reference)) between 1 and 60),
  bought_on date not null,
  -- millimes, tax included
  amount_millimes bigint not null constraint supplier_purchases_amount check (amount_millimes between 1 and 100000000000),
  note text constraint supplier_purchases_note check (char_length(btrim(note)) between 1 and 500),
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  constraint supplier_purchases_removal check ((removed_at is null) = (removed_by is null))
);
create unique index supplier_purchases_reference_key on gestion.supplier_purchases (core.reference_key(supplier), core.reference_key(reference))
  where removed_at is null and reference is not null;
create index supplier_purchases_bought_on on gestion.supplier_purchases (bought_on, id) where removed_at is null;

create table gestion.supplier_purchase_expenses (
  expense_id uuid primary key references gestion.fleet_expenses (id),
  purchase_id uuid not null references gestion.supplier_purchases (id)
);
create index supplier_purchase_expenses_purchase on gestion.supplier_purchase_expenses (purchase_id);

alter table gestion.supplier_purchases enable row level security;
alter table gestion.supplier_purchases force row level security;
alter table gestion.supplier_purchase_expenses enable row level security;
alter table gestion.supplier_purchase_expenses force row level security;
revoke all on gestion.supplier_purchases, gestion.supplier_purchase_expenses from public;

grant select, insert on gestion.supplier_purchases, gestion.supplier_purchase_expenses to fastgo_driver_writer;
grant update (supplier, reference, bought_on, amount_millimes, note, removed_at, removed_by) on gestion.supplier_purchases to fastgo_driver_writer;
grant delete on gestion.supplier_purchase_expenses to fastgo_driver_writer;
create policy driver_writer_select on gestion.supplier_purchases for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on gestion.supplier_purchases for insert to fastgo_driver_writer with check (core.actor_has('accountant'));
create policy driver_writer_update on gestion.supplier_purchases for update to fastgo_driver_writer
  using (core.actor_has('accountant')) with check (core.actor_has('accountant'));
create policy driver_writer_select on gestion.supplier_purchase_expenses for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on gestion.supplier_purchase_expenses for insert to fastgo_driver_writer
  with check (core.actor_has('accountant'));
create policy driver_writer_delete on gestion.supplier_purchase_expenses for delete to fastgo_driver_writer using (core.actor_has('accountant'));

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- ---- the fleet expense names its purchase -------------------------------------------------------------------------------------------------------
-- 0149's body, with `purchase`.
create or replace function core.fleet_expense_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', e.id, 'category', e.category, 'amount_millimes', e.amount_millimes, 'spent_on', to_char(e.spent_on, 'YYYY-MM-DD'),
    'vehicle', case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
    'payment_method', e.payment_method, 'fuel_ml', e.fuel_ml, 'mileage_km', e.mileage_km, 'supplier', e.supplier, 'note', e.note,
    'receipts', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'name', f.file_name, 'content_type', f.mime_type)
                                           order by d.created_at, d.id)
                            from core.documents d join core.files f on f.id = d.file_id
                           where d.expense_id = e.id and d.removed_at is null), '[]'::jsonb),
    'purchase', (select jsonb_build_object('id', p.id, 'supplier', p.supplier, 'reference', p.reference)
                   from gestion.supplier_purchase_expenses l join gestion.supplier_purchases p on p.id = l.purchase_id
                  where l.expense_id = e.id),
    'editable', not coalesce(e.spent_on <= gestion.fleet_books_through(), false),
    'entered_by', jsonb_build_object('id', a.id, 'name', a.full_name),
    'entered_at', to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    from gestion.fleet_expenses e
    left join core.vehicles v on v.id = e.vehicle_id
    join core.accounts a on a.id = e.created_by
   where e.id = p_id and e.removed_at is null
$$;

-- 0149's body, with `p_no_purchase` (`purchase=missing`): only those no purchase covers.
drop function core.fleet_expense_list(uuid, text, date, date, boolean, date, uuid, integer);
create function core.fleet_expense_list(p_vehicle uuid, p_category text, p_from date, p_to date, p_missing boolean, p_after_day date,
  p_after_id uuid, p_limit integer, p_no_purchase boolean) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set plan_cache_mode = force_custom_plan as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'accountant', 'admin']);
  if p_limit is null or p_missing is null or p_no_purchase is null then
    raise exception 'p_limit, p_missing and p_no_purchase are required' using errcode = 'null_value_not_allowed';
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
         and (not p_no_purchase or not exists (select 1 from gestion.supplier_purchase_expenses l where l.expense_id = e.id))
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

-- ---- the purchases --------------------------------------------------------------------------------------------------------------------------------
-- A purchase as the contract gives it. Internal (no definer): the caller has checked the role. NULL: unknown or removed.
create function core.supplier_purchase_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', p.id, 'supplier', p.supplier, 'reference', p.reference, 'bought_on', to_char(p.bought_on, 'YYYY-MM-DD'),
    'amount_millimes', p.amount_millimes, 'note', p.note, 'expenses', x.items, 'expenses_total_millimes', x.total,
    'editable', not coalesce(p.bought_on <= gestion.fleet_books_through(), false),
    'entered_by', jsonb_build_object('id', a.id, 'name', a.full_name),
    'entered_at', to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    from gestion.supplier_purchases p
    join core.accounts a on a.id = p.created_by
   cross join lateral (
     select coalesce(jsonb_agg(jsonb_build_object(
              'id', e.id, 'category', e.category, 'amount_millimes', e.amount_millimes, 'spent_on', to_char(e.spent_on, 'YYYY-MM-DD'),
              'vehicle', case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
              'supplier', e.supplier) order by e.spent_on, e.id), '[]'::jsonb) as items,
            coalesce(sum(e.amount_millimes), 0) as total
       from gestion.supplier_purchase_expenses l
       join gestion.fleet_expenses e on e.id = l.expense_id and e.removed_at is null
       left join core.vehicles v on v.id = e.vehicle_id
      where l.purchase_id = p.id) x
   where p.id = p_id and p.removed_at is null
$$;

-- The expenses a purchase covers, those removed since left out, by id. Internal.
create function core.supplier_purchase_held(p_id uuid) returns uuid[]
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(array_agg(l.expense_id order by l.expense_id), '{}')
    from gestion.supplier_purchase_expenses l
    join gestion.fleet_expenses e on e.id = l.expense_id and e.removed_at is null
   where l.purchase_id = p_id
$$;

create function core.supplier_purchase(p_id uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'accountant', 'admin']);
  return core.supplier_purchase_json(p_id);
end $$;

-- One page, newest day first; the total and the count over every match, read in the same statement. `p_q`: contained, without case.
create function core.supplier_purchase_list(p_q text, p_from date, p_to date, p_after_day date, p_after_id uuid, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set plan_cache_mode = force_custom_plan as $$
begin
  perform core.driver_staff_actor(array['management', 'operations', 'accountant', 'admin']);
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  return (
    with m as materialized (
      select p.id, p.bought_on, p.amount_millimes from gestion.supplier_purchases p
       where p.removed_at is null
         and (p_q is null or position(lower(p_q) in lower(p.supplier)) > 0 or position(lower(p_q) in lower(coalesce(p.reference, ''))) > 0)
         and (p_from is null or p.bought_on >= p_from)
         and (p_to is null or p.bought_on <= p_to)
    ), page as (
      select m.id, m.bought_on from m
       where p_after_id is null or (m.bought_on, m.id) < (p_after_day, p_after_id)
       order by m.bought_on desc, m.id desc
       limit p_limit
    )
    select jsonb_build_object(
      'total_millimes', (select coalesce(sum(m.amount_millimes), 0) from m),
      'count', (select count(*) from m),
      'items', coalesce((select jsonb_agg(core.supplier_purchase_json(p.id) order by p.bought_on desc, p.id desc) from page p), '[]'::jsonb)));
end $$;

-- Adds (`p_id` NULL) or changes the fields present. Expenses: `expense_ids` (a new one) or `add_expense_ids` are added,
-- `remove_expense_ids` taken off; nothing replaces the list, so two accountants keep each other's. The same values again write nothing, closed month or not.
-- Refusals in the contract's order: `futureDate`, `monthClosed` (the old or the new day), `referenceTaken`, `expenseNotFound`, `expenseTaken`.
-- An expense already covered is not checked again.
create function core.save_supplier_purchase(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['accountant']);
  v_old gestion.supplier_purchases;
  v_new gestion.supplier_purchases;
  v_held uuid[] := '{}';
  v_ids uuid[];
  v_added uuid[];
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from gestion.supplier_purchases p where p.id = p_id and p.removed_at is null for update;
    if not found then raise exception 'purchase not found' using errcode = 'no_data_found'; end if;
    v_held := core.supplier_purchase_held(p_id);
  end if;
  v_new := v_old;
  if p_changes ? 'supplier' then v_new.supplier := p_changes ->> 'supplier'; end if;
  if p_changes ? 'reference' then v_new.reference := p_changes ->> 'reference'; end if;
  if p_changes ? 'bought_on' then v_new.bought_on := (p_changes ->> 'bought_on')::date; end if;
  if p_changes ? 'amount_millimes' then v_new.amount_millimes := (p_changes ->> 'amount_millimes')::bigint; end if;
  if p_changes ? 'note' then v_new.note := p_changes ->> 'note'; end if;
  v_ids := v_held;
  if p_changes ?| array['expense_ids', 'add_expense_ids', 'remove_expense_ids'] then
    v_ids := array(
      select h.id from unnest(v_held) h(id)
       where h.id not in (select r.id::uuid from jsonb_array_elements_text(coalesce(p_changes -> 'remove_expense_ids', '[]'::jsonb)) r(id))
      union
      select a.id::uuid
        from jsonb_array_elements_text(coalesce(p_changes -> 'expense_ids', p_changes -> 'add_expense_ids', '[]'::jsonb)) a(id)
       order by 1);
  end if;
  if p_id is not null and v_new is not distinct from v_old and v_ids = v_held then return p_id; end if;

  if v_new.bought_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'a day to come' using errcode = '22023', hint = 'futureDate';
  end if;
  -- XA10: neither the day it was nor the day it would be. NULL (a new one has no old day) is not closed.
  if gestion.fleet_books_closed(v_old.bought_on) or gestion.fleet_books_closed(v_new.bought_on) then
    raise exception 'the accounting month is closed' using errcode = '22023', hint = 'monthClosed';
  end if;
  if exists (select 1 from gestion.supplier_purchases p
              where p.removed_at is null and p.id is distinct from p_id
                and core.reference_key(p.supplier) = core.reference_key(v_new.supplier)
                and core.reference_key(p.reference) = core.reference_key(v_new.reference)) then
    raise exception 'reference taken' using errcode = '22023', hint = 'referenceTaken';
  end if;
  v_added := array(select i.id from unnest(v_ids) i(id) where i.id <> all (v_held));
  if exists (select 1 from unnest(v_added) i(id)
              where not exists (select 1 from gestion.fleet_expenses e where e.id = i.id and e.removed_at is null)) then
    raise exception 'expense not found' using errcode = '22023', hint = 'expenseNotFound';
  end if;
  if exists (select 1 from gestion.supplier_purchase_expenses l where l.expense_id = any (v_added)) then
    raise exception 'expense taken' using errcode = '22023', hint = 'expenseTaken';
  end if;

  -- the two unique keys again, for two writers at once
  begin
    if p_id is null then
      insert into gestion.supplier_purchases (supplier, reference, bought_on, amount_millimes, note, created_by, created_at)
        values (v_new.supplier, v_new.reference, v_new.bought_on, v_new.amount_millimes, v_new.note, core.app_user_id(), p_at)
        returning id into v_new.id;
    else
      update gestion.supplier_purchases set supplier = v_new.supplier, reference = v_new.reference, bought_on = v_new.bought_on,
             amount_millimes = v_new.amount_millimes, note = v_new.note
       where id = p_id;
    end if;
  exception when unique_violation then
    raise exception 'reference taken' using errcode = '22023', hint = 'referenceTaken';
  end;
  if v_ids <> v_held then
    begin
      delete from gestion.supplier_purchase_expenses l
       where l.purchase_id = v_new.id and l.expense_id = any (v_held) and l.expense_id <> all (v_ids);
      -- by id: two writers of the same expenses meet in one order
      insert into gestion.supplier_purchase_expenses (expense_id, purchase_id)
        select i.id, v_new.id from unnest(v_added) i(id) order by i.id;
    exception when unique_violation then
      raise exception 'expense taken' using errcode = '22023', hint = 'expenseTaken';
    end;
  end if;
  perform core.fleet_audit(v_role, case when p_id is null then 'supplierPurchase.created' else 'supplierPurchase.changed' end, 'supplierPurchase',
                           v_new.id, case when p_id is not null then to_jsonb(v_old) || jsonb_build_object('expense_ids', v_held) end,
                           to_jsonb(v_new) || jsonb_build_object('expense_ids', v_ids));
  return v_new.id;
end $$;

-- Removed once; its links are deleted. 55000 `monthClosed`: its month is closed.
create function core.remove_supplier_purchase(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['accountant']);
  v_old gestion.supplier_purchases;
  v_held uuid[];
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_old from gestion.supplier_purchases p where p.id = p_id for update;
  if not found then raise exception 'purchase not found' using errcode = 'no_data_found'; end if;
  if v_old.removed_at is not null then return; end if;
  if gestion.fleet_books_closed(v_old.bought_on) then
    raise exception 'the accounting month is closed' using errcode = '55000', hint = 'monthClosed';
  end if;
  v_held := core.supplier_purchase_held(p_id);
  delete from gestion.supplier_purchase_expenses l where l.purchase_id = p_id;
  update gestion.supplier_purchases set removed_at = p_at, removed_by = core.app_user_id() where id = p_id;
  perform core.fleet_audit(v_role, 'supplierPurchase.removed', 'supplierPurchase', p_id,
                           to_jsonb(v_old) || jsonb_build_object('expense_ids', v_held), null);
end $$;

revoke execute on function core.fleet_expense_list(uuid, text, date, date, boolean, date, uuid, integer, boolean),
  core.supplier_purchase_json(uuid), core.supplier_purchase_held(uuid), core.supplier_purchase(uuid),
  core.supplier_purchase_list(text, date, date, date, uuid, integer), core.save_supplier_purchase(uuid, jsonb, timestamptz),
  core.remove_supplier_purchase(uuid, timestamptz) from public;
grant execute on function core.fleet_expense_list(uuid, text, date, date, boolean, date, uuid, integer, boolean), core.supplier_purchase(uuid),
  core.supplier_purchase_list(text, date, date, date, uuid, integer), core.save_supplier_purchase(uuid, jsonb, timestamptz),
  core.remove_supplier_purchase(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
