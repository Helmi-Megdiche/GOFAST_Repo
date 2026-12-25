-- CMD-11, R205, R206: recurring orders of a customer (PROVISIONAL: the cahier has two words).
--
-- What: `core.recurring_orders` repeats a finished order on chosen weekdays at one pickup window (Africa/Tunis). It holds no personal data:
-- the content is read from the source order each time (so R105 erasure covers it). Kept: what the customer agreed to (the total and the
-- three announced fees) and who agreed. `core.recurring_order_days` is what became of each day: one row at most (R202).
-- The api writes both under RLS, with the owner test of core.orders. The worker has no right on the tables: it asks
-- `core.recurring_orders_due` which ones to look at, then acts AS the customer through the app login, and `core.sms_recurring_payload`
-- for the SMS (read when it leaves).
-- Lock: the transaction that writes a day, or an order of a day, takes the recurring order FOR UPDATE first: a stop or a skip that commits
-- first wins.
-- Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.recurring_orders (
  id uuid primary key default gen_random_uuid(),
  owner_account_id uuid references core.accounts (id),
  owner_company_id uuid references core.companies (id),
  source_order_id uuid not null references core.orders (id),
  weekdays smallint[] not null constraint recurring_orders_weekdays
    check (cardinality(weekdays) >= 1 and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]),
  pickup_start time not null,
  pickup_end time not null,
  payment_mode text not null constraint recurring_orders_payment check (payment_mode in ('cashPickup', 'cashDelivery', 'account')),
  freight_payer_accepted boolean not null,
  agreed_total_millimes bigint not null check (agreed_total_millimes >= 0),
  agreed_retry_fee_millimes bigint not null check (agreed_retry_fee_millimes >= 0),
  agreed_return_fee_millimes bigint not null check (agreed_return_fee_millimes >= 0),
  agreed_travel_fee_millimes bigint not null check (agreed_travel_fee_millimes >= 0),
  agreed_by uuid not null references core.accounts (id),
  agreed_at timestamptz not null,
  -- the next day not yet decided
  next_day date not null,
  next_start_at timestamptz not null,
  created_at timestamptz not null,
  stopped_at timestamptz,
  constraint recurring_orders_owner check ((owner_account_id is null) <> (owner_company_id is null)),
  constraint recurring_orders_window check (pickup_end > pickup_start)
);
create index recurring_orders_account on core.recurring_orders (owner_account_id) where owner_account_id is not null;
create index recurring_orders_company on core.recurring_orders (owner_company_id) where owner_company_id is not null;
create index recurring_orders_due on core.recurring_orders (next_start_at) where stopped_at is null;

-- one live one per owner, source order, days and window: a creation done again after a lost answer makes no double (the api looks first)
create unique index recurring_orders_same on core.recurring_orders
  ((coalesce(owner_company_id, owner_account_id)), source_order_id, weekdays, pickup_start, pickup_end) where stopped_at is null;

create table core.recurring_order_days (
  recurring_order_id uuid not null references core.recurring_orders (id),
  day date not null,
  start_at timestamptz not null,
  end_at timestamptz not null,
  state text not null constraint recurring_order_days_state check (state in ('ordered', 'waiting', 'skipped', 'missed')),
  reason text,
  order_id uuid references core.orders (id),
  created_at timestamptz not null,
  decided_at timestamptz,
  primary key (recurring_order_id, day),
  constraint recurring_order_days_order check ((state = 'ordered') = (order_id is not null))
);

select core.protect('core.recurring_orders', 'select');
select core.protect('core.recurring_order_days', 'select');
grant insert (owner_account_id, owner_company_id, source_order_id, weekdays, pickup_start, pickup_end, payment_mode, freight_payer_accepted,
              agreed_total_millimes, agreed_retry_fee_millimes, agreed_return_fee_millimes, agreed_travel_fee_millimes, agreed_by, agreed_at,
              next_day, next_start_at, created_at),
      update (agreed_total_millimes, agreed_retry_fee_millimes, agreed_return_fee_millimes, agreed_travel_fee_millimes, agreed_by, agreed_at,
              next_day, next_start_at, stopped_at)
  on core.recurring_orders to fastgo_app;
grant insert (recurring_order_id, day, start_at, end_at, state, reason, order_id, created_at, decided_at),
      update (state, reason, order_id, decided_at)
  on core.recurring_order_days to fastgo_app;

-- The owner test of core.orders, without the staff: no staff screen reads these. The owner columns are never updated.
create policy recurring_orders_select on core.recurring_orders for select to fastgo_app
  using (owner_account_id = (select core.app_user_id()) or owner_company_id = (select core.app_company_id()));
-- The source order has the same owner; `agreed_by` is the person signed in.
create policy recurring_orders_insert on core.recurring_orders for insert to fastgo_app
  with check ((owner_account_id = (select core.app_user_id()) or owner_company_id = (select core.app_company_id()))
    and agreed_by = (select core.app_user_id())
    and exists (select 1 from core.orders o where o.id = source_order_id
                  and o.owner_account_id is not distinct from recurring_orders.owner_account_id
                  and o.owner_company_id is not distinct from recurring_orders.owner_company_id));
create policy recurring_orders_update on core.recurring_orders for update to fastgo_app
  using (owner_account_id = (select core.app_user_id()) or owner_company_id = (select core.app_company_id()))
  with check (owner_account_id = (select core.app_user_id()) or owner_company_id = (select core.app_company_id()));

-- A day is as visible as its recurring order (the subselect goes through its RLS).
create policy recurring_order_days_select on core.recurring_order_days for select to fastgo_app
  using (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id));
create policy recurring_order_days_insert on core.recurring_order_days for insert to fastgo_app
  with check (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id));
create policy recurring_order_days_update on core.recurring_order_days for update to fastgo_app
  using (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id))
  with check (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id));

grant select on core.recurring_orders, core.recurring_order_days to fastgo_order_writer;
create policy order_writer_select on core.recurring_orders for select to fastgo_order_writer using (true);
create policy order_writer_select on core.recurring_order_days for select to fastgo_order_writer using (true);
grant select (role) on core.company_members to fastgo_order_writer;
grant select (status) on core.companies to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The live ones whose next pickup starts at `p_until` or before, with the person the worker acts as: the one who agreed while still active
-- (and, for a company, still a member: `holder`), else an active member of the company, an admin first. Nothing for a closed account or
-- company, nor when nobody is left.
create function core.recurring_orders_due(p_until timestamptz)
  returns table (id uuid, company_id uuid, actor_id uuid, holder boolean)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select r.id, r.owner_company_id, p.id, p.id = r.agreed_by
    from core.recurring_orders r
   cross join lateral (
     select a.id from core.accounts a
      where r.owner_company_id is null and a.id = r.owner_account_id and a.status = 'active'
     union all
     (select a.id from core.company_members m join core.accounts a on a.id = m.account_id
       where m.company_id = r.owner_company_id and m.removed_at is null and a.status = 'active' and a.role = 'merchant'
         and exists (select 1 from core.companies c where c.id = r.owner_company_id and c.status = 'active')
       order by a.id = r.agreed_by desc, m.role = 'admin' desc, a.id
       limit 1)) p
   where r.stopped_at is null and r.next_start_at <= p_until
   order by r.next_start_at, r.id
$$;

-- The SMS of a day that waits or was missed, read when it leaves (R105): the phone and language of the person who agreed, else an active
-- admin of the company. Null: nothing to send (stopped, answered meanwhile, closed, nobody left).
create function core.sms_recurring_payload(p_recurring uuid, p_day date) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', p.phone_e164, 'locale', p.locale, 'merchant', r.owner_company_id is not null)
    from core.recurring_orders r
   cross join lateral (
     select a.phone_e164, a.locale from core.accounts a
      where r.owner_company_id is null and a.id = r.owner_account_id and a.status = 'active'
     union all
     (select a.phone_e164, a.locale from core.company_members m join core.accounts a on a.id = m.account_id
       where m.company_id = r.owner_company_id and m.removed_at is null and a.status = 'active' and a.role = 'merchant'
         and a.phone_e164 is not null and (a.id = r.agreed_by or m.role = 'admin')
         and exists (select 1 from core.companies c where c.id = r.owner_company_id and c.status = 'active')
       order by a.id = r.agreed_by desc, a.id
       limit 1)) p
   where r.id = p_recurring and r.stopped_at is null and p.phone_e164 is not null
     and exists (select 1 from core.recurring_order_days d
                  where d.recurring_order_id = r.id and d.day = p_day and d.state in ('waiting', 'missed'))
$$;

revoke execute on function core.recurring_orders_due(timestamptz) from public;
revoke execute on function core.sms_recurring_payload(uuid, date) from public;
grant execute on function core.recurring_orders_due(timestamptz) to fastgo_worker;
grant execute on function core.sms_recurring_payload(uuid, date) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
