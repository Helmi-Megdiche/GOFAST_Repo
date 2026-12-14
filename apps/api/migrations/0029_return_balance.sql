-- GH-182 (R605): the return balance of a private customer, and the cash-order refusal it causes. Decisions: plan on #182 and the
-- supervisor's review 7589641157 (revised plan 7592532129). Numbered 0020 at first, renumbered 0029 when the PR opened (rule of 14 Dec:
-- above the highest on main, then 0028).
--
-- One row per returned parcel whose fee the customer owes (G-35: per parcel, PROVISIONAL). The amount is the one announced when the order
-- was placed (R504), frozen by the writer. THIS MIGRATION HAS NO WRITER: the return flow (26b, driver work) inserts the rows through its own
-- definer when a parcel reaches `returned` (a row even when paid on the spot, created and settled together), with no row for a fee of 0 and
-- none when GOFAST is at fault (R606); the cash work settles them (Cpt only, DR26, with an audit row).
-- Lock order for that writer and the settle: the account row FOR SHARE first, then the order, then the parcel (as close_account and
-- createOrder). A charge committed while an order of the same person is being created does not block that order (accepted).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.return_charges (
  id uuid primary key default gen_random_uuid(),
  parcel_id uuid not null unique references core.parcels (id),
  order_id uuid not null references core.orders (id),
  account_id uuid not null references core.accounts (id),
  amount_millimes bigint not null check (amount_millimes > 0),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  settled_by uuid references core.accounts (id),
  -- RV-23: written for NULL on purpose. Settled means both set; open means both NULL.
  constraint return_charges_settled_pair check ((settled_at is null) = (settled_by is null)),
  constraint return_charges_settled_after check (settled_at is null or settled_at >= created_at)
);
create index return_charges_open on core.return_charges (account_id) where settled_at is null;

-- The row must be the parcel's own order, and the account the order's owner (an individual's order: a company order has no owner account,
-- so no charge can be written for it, R605 names the private customer). IS DISTINCT FROM: a NULL never passes (RV-23).
create function core.return_charges_consistent() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  if (select p.order_id from core.parcels p where p.id = new.parcel_id) is distinct from new.order_id then
    raise exception 'return charge: the parcel is not of this order' using errcode = 'check_violation', constraint = 'return_charges_parcel_order';
  end if;
  if (select o.owner_account_id from core.orders o where o.id = new.order_id) is distinct from new.account_id then
    raise exception 'return charge: the account is not the owner of the order' using errcode = 'check_violation', constraint = 'return_charges_owner';
  end if;
  return new;
end $$;
create trigger return_charges_consistent before insert or update of parcel_id, order_id, account_id on core.return_charges
  for each row execute function core.return_charges_consistent();

-- RV-21: the app reads its own rows only; it never writes them (no INSERT, UPDATE or DELETE). No staff read in this PR (no route uses it).
select core.protect('core.return_charges', 'select', false);
revoke select, insert, update, delete on core.return_charges from fastgo_app;
-- Not `settled_by` (a staff id): an answer to a customer never carries one.
grant select (id, parcel_id, order_id, account_id, amount_millimes, created_at, settled_at) on core.return_charges to fastgo_app;
create policy return_charges_select on core.return_charges for select to fastgo_app using (account_id = core.app_user_id());

-- The one reader of the balance (RV-15): invoker rights, so the caller's own rows only (RLS). The route, both reads of createOrder and
-- close_account (through amount_due) use it.
create function core.return_balance(p_account uuid) returns bigint
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(sum(c.amount_millimes), 0)::bigint from core.return_charges c where c.account_id = p_account and c.settled_at is null
$$;
-- What a person owes GOFAST. Today: the return balance only. Invoices (R601) add their open amounts here, and close_account reads this.
create function core.amount_due(p_account uuid) returns bigint
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select core.return_balance(p_account)
$$;
revoke execute on function core.return_balance(uuid) from public;
revoke execute on function core.amount_due(uuid) from public;
grant execute on function core.return_balance(uuid) to fastgo_app, fastgo_account_eraser;
grant execute on function core.amount_due(uuid) to fastgo_app, fastgo_account_eraser;

-- close_account (0016) reads the amount due as its owner: its own rows only, like every eraser policy (B2 of #23).
grant select (account_id, amount_millimes, settled_at) on core.return_charges to fastgo_account_eraser;
create policy eraser_select on core.return_charges for select to fastgo_account_eraser using (account_id = core.app_user_id());

-- ---- close_account: 0016, line for line, with the amount-due check at its placeholder ---------------------------------------------
-- Owned by fastgo_account_eraser (CREATE OR REPLACE is refused to the migrator): drop and create, rights given back below.
drop function core.close_account();
create function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- B1: the account row first, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor)
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  if core.amount_due(v_actor) > 0 then return 'amountDue'; end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;

  -- Q3: the person's own orders keep everything except the delivery instructions.
  update core.orders set delivery_instructions = '' where owner_account_id = v_actor and delivery_instructions <> '';

  -- S1: the saved rows that no order uses (also the ones "deleted" from the book, which only carry archived_at). A recipient used by an
  -- order, and an address used by an order (as its pickup address or as the address of its recipient), stay (Q1).
  update core.recipients r
     set name = null, phone_e164 = null, archived_at = coalesce(r.archived_at, v_at), erased_at = v_at
   where r.owner_account_id = v_actor and r.erased_at is null
     and not exists (select 1 from core.orders o where o.recipient_id = r.id);
  update core.addresses a
     set label = null, line = null, landmark = '', location = null, archived_at = coalesce(a.archived_at, v_at), erased_at = v_at
   where a.owner_account_id = v_actor and a.erased_at is null
     and not exists (select 1 from core.orders o where o.pickup_address_id = a.id)
     and not exists (select 1 from core.recipients r join core.orders o on o.recipient_id = r.id where r.address_id = a.id);

  update core.accounts
     set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
         status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
   where id = v_actor;
  return 'closed';
end $$;


revoke execute on function core.close_account() from public;
grant execute on function core.close_account() to fastgo_app;
grant create on schema core to fastgo_account_eraser;
alter function core.close_account() owner to fastgo_account_eraser;
revoke create on schema core from fastgo_account_eraser;
