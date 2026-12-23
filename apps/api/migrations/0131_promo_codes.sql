-- XA2 (CMD-10, R204, R205, R206; 0129 and 0130 belong to other lanes): the promo codes, with approval. PROVISIONAL: the cahier only names them.
--
-- * A code (`core.promo_codes`) is born `draft`, cannot be used, and management approves it, never the person who prepared it. It can be stopped,
--   for good. Content never changes, nothing is deleted.
-- * A use is an order with the code whose status is not `canceled`: nothing is written when an order is canceled.
-- * `core.promo_code_for` is the one rule of "can this customer use this code" at the quote. The order insert checks the limits, the contract and
--   the stop again under the row lock of the code; the dates are those of the quote (R205).
-- * The discount is a line of the quote and of the order (R204). The invoice line of the transport stays net of it and says how much it was
--   (`gestion.invoice_lines.discount_millimes`), so no total, export or TTN payload changes.
-- RV-21: the app reads under RLS and writes nothing; the writers are definers owned by fastgo_invoice_writer (as 0083).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.promo_codes (
  id uuid primary key default gen_random_uuid(),
  code text not null,
  kind text not null,
  percent integer,
  amount_millimes bigint,
  max_discount_millimes bigint,
  starts_on date not null,
  ends_on date not null,
  max_uses integer not null,
  max_uses_per_customer integer not null,
  status text not null default 'draft',
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  stopped_by uuid references core.accounts (id),
  stopped_at timestamptz,
  constraint promo_codes_code check (code ~ '^[A-Z0-9][A-Z0-9-]{2,18}[A-Z0-9]$'),
  -- NULL passes a CHECK: every nullable column is tested with IS NULL on purpose (RV-23). 2^53 - 1 is the largest amount the API holds.
  constraint promo_codes_terms check (
    (kind = 'percent' and percent is not null and percent between 1 and 100 and amount_millimes is null
      and max_discount_millimes is not null and max_discount_millimes between 1 and 9007199254740991)
    or (kind = 'amount' and amount_millimes is not null and amount_millimes between 1 and 9007199254740991
      and percent is null and max_discount_millimes is null)),
  constraint promo_codes_dates check (ends_on >= starts_on),
  constraint promo_codes_limits check (max_uses between 1 and 1000000 and max_uses_per_customer between 1 and max_uses),
  constraint promo_codes_status check (status in ('draft', 'approved', 'stopped')),
  constraint promo_codes_approval check ((approved_at is null) = (approved_by is null)
    and (status <> 'draft' or approved_by is null) and (status <> 'approved' or approved_by is not null)),
  constraint promo_codes_stop check ((stopped_at is not null) = (status = 'stopped') and (stopped_at is null) = (stopped_by is null)),
  -- CC4 in the table itself: approved by someone else than the author.
  constraint promo_codes_other_approver check (approved_by is null or approved_by <> created_by)
);
create unique index promo_codes_live_code on core.promo_codes (code) where status <> 'stopped';
create index promo_codes_created on core.promo_codes (created_at desc, id desc);

create function core.promo_codes_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'CMD-10: a promo code is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.approved_by is not null or new.approved_at is not null or new.stopped_by is not null or new.stopped_at is not null then
      raise exception 'CMD-10: a promo code is born draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.code, new.kind, new.percent, new.amount_millimes, new.max_discount_millimes, new.starts_on, new.ends_on, new.max_uses,
      new.max_uses_per_customer, new.created_by, new.created_at)
     is distinct from
     (old.id, old.code, old.kind, old.percent, old.amount_millimes, old.max_discount_millimes, old.starts_on, old.ends_on, old.max_uses,
      old.max_uses_per_customer, old.created_by, old.created_at)
     or not ((old.status = 'draft' and new.status = 'approved')
             or (old.status in ('draft', 'approved') and new.status = 'stopped'
                 and new.approved_by is not distinct from old.approved_by and new.approved_at is not distinct from old.approved_at)) then
    raise exception 'CMD-10: a promo code only goes from draft to approved, then to stopped' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger promo_codes_guard before insert or update or delete on core.promo_codes
  for each row execute function core.promo_codes_guard();
create trigger promo_codes_no_truncate before truncate on core.promo_codes
  for each statement execute function core.promo_codes_guard();

-- ---- the quote and the order keep their code ------------------------------------------------------------------------------------------
alter table core.quotes add column promo_code_id uuid references core.promo_codes (id);
alter table core.orders add column promo_code_id uuid references core.promo_codes (id);
create index orders_promo_code on core.orders (promo_code_id) where promo_code_id is not null;

-- As 0083, plus the promo code: written at the creation, it never changes.
create or replace function core.orders_freeze() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.tracking_number is distinct from old.tracking_number
     or new.owner_account_id is distinct from old.owner_account_id
     or new.owner_company_id is distinct from old.owner_company_id
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at
     or new.price_list_id is distinct from old.price_list_id
     or new.promo_code_id is distinct from old.promo_code_id
     or (new.idempotency_scope is distinct from old.idempotency_scope
         and not (new.idempotency_scope is null and current_user = 'fastgo_worker')) then
    raise exception 'tracking_number, owner, created_by, price_list_id, promo_code_id and idempotency_scope of an order never change'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ---- the rules ------------------------------------------------------------------------------------------------------------------------

-- What audit and the API's read call the content of a code (R805).
create function core.promo_code_content(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core as $$
  select jsonb_build_object('code', c.code, 'kind', c.kind, 'percent', c.percent, 'amount_millimes', c.amount_millimes,
                            'max_discount_millimes', c.max_discount_millimes, 'starts_on', c.starts_on, 'ends_on', c.ends_on,
                            'max_uses', c.max_uses, 'max_uses_per_customer', c.max_uses_per_customer, 'status', c.status)
    from core.promo_codes c where c.id = p_id
$$;

-- The checks that hold at the quote AND at the order: approved and not stopped, no contract (a company with an approved contract has negotiated
-- prices), the limit of all customers and the limit of this one (the owner company of an order, else its owner account). Not the dates: the quote
-- holds them (R205). Internal: the definers below and the order trigger.
create function core.promo_code_open(p_id uuid, p_account uuid, p_company uuid) returns boolean
  language sql stable set search_path = pg_catalog, core as $$
  select exists (
    select 1 from core.promo_codes c
     where c.id = p_id and c.status = 'approved'
       and not (p_company is not null and exists (select 1 from core.contracts k where k.company_id = p_company and k.status = 'approved'))
       and (select count(*) from core.orders o where o.promo_code_id = c.id and o.status <> 'canceled') < c.max_uses
       and (select count(*) from core.orders o
             where o.promo_code_id = c.id and o.status <> 'canceled'
               -- RV-23: with neither a company nor an account (a guest quote), no order is this customer's.
               and case when p_company is not null then o.owner_company_id is not distinct from p_company
                        else p_account is not null and o.owner_company_id is null and o.owner_account_id is not distinct from p_account end
           ) < c.max_uses_per_customer)
$$;

-- A signed-in caller asks about itself; the staff who price for customers (BO-04) about anyone; no actor (the public quote) about anyone.
create function core.promo_caller_may_ask(p_account uuid, p_company uuid) returns boolean
  language sql stable set search_path = pg_catalog, core as $$
  select core.app_role() is null or core.app_role() in ('agent', 'operations', 'admin')
      or ((p_account is null or p_account is not distinct from core.app_user_id())
          and (p_company is null or p_company is not distinct from core.app_company_id()))
$$;

-- The code a quote may price with, or no row. It never says why (one refusal for every cause).
create function core.promo_code_for(p_code text, p_account uuid, p_company uuid, p_at timestamptz)
  returns table (id uuid, code text, kind text, percent integer, amount_millimes bigint, max_discount_millimes bigint)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if not coalesce(core.promo_caller_may_ask(p_account, p_company), false) then
    raise exception 'forbidden: not the codes of this customer' using errcode = 'insufficient_privilege';
  end if;
  return query
    select c.id, c.code, c.kind, c.percent, c.amount_millimes, c.max_discount_millimes from core.promo_codes c
     where c.code = p_code and c.status = 'approved'
       and (p_at at time zone 'Africa/Tunis')::date between c.starts_on and c.ends_on
       and core.promo_code_open(c.id, p_account, p_company);
end $$;

-- Before the phone proof of an order is spent (RV-22): is the code of its quote still open for this customer? A guest is known by the phone,
-- and only a call with no actor may name one. The insert asks again under the lock.
create function core.promo_code_still_open(p_id uuid, p_account uuid, p_company uuid, p_phone text) returns boolean
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_account uuid := p_account;
begin
  if not coalesce(core.promo_caller_may_ask(p_account, p_company), false) or (p_phone is not null and core.app_role() is not null) then
    raise exception 'forbidden: not the codes of this customer' using errcode = 'insufficient_privilege';
  end if;
  if p_phone is not null then select a.id into v_account from core.accounts a where a.phone_e164 = p_phone; end if;
  return core.promo_code_open(p_id, v_account, p_company);
end $$;

-- The text and the terms of the code of a quote or an order, whatever its state (R205: held). By id only.
create function core.promo_terms(p_id uuid)
  returns table (code text, kind text, percent integer, amount_millimes bigint, max_discount_millimes bigint)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select c.code, c.kind, c.percent, c.amount_millimes, c.max_discount_millimes from core.promo_codes c where c.id = p_id
$$;

-- The uses and the discount given, over every order (the RLS of orders shows a reader only some of them).
create function core.promo_code_usage(p_ids uuid[]) returns table (id uuid, uses integer, discounted_millimes bigint)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform core.contract_actor('management', 'operations', 'accountant', 'admin');
  return query
    select o.promo_code_id, count(*)::integer,
           coalesce(sum((select -coalesce(sum((l ->> 'millimes')::bigint), 0) from jsonb_array_elements(coalesce(o.lines, '[]'::jsonb)) l
                          where l ->> 'kind' = 'discount')), 0)::bigint
      from core.orders o where o.promo_code_id = any (p_ids) and o.status <> 'canceled'
     group by o.promo_code_id;
end $$;

-- The last check of an order with a code. The row lock makes two orders on the last use wait for each other; each statement after it sees the
-- orders already committed. Errors the API maps: PM001 + hint promoInvalid.
create function core.orders_promo() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_quoted uuid;
begin
  perform 1 from core.promo_codes c where c.id = new.promo_code_id for update;
  select q.promo_code_id into v_quoted from core.quotes q where q.id = new.quote_id;
  -- R202: the same call sent twice at once. The first one made the order while this one waited for the lock: let the unique key of the scope
  -- refuse this row, so the API answers that order again and never says that the code is used up.
  if new.idempotency_scope is not null and exists (select 1 from core.orders o where o.idempotency_scope = new.idempotency_scope) then
    return new;
  end if;
  -- RV-23: a missing quote or a quote with no code gives NULL, which is distinct from the code of the order.
  if v_quoted is distinct from new.promo_code_id
     or not core.promo_code_open(new.promo_code_id, new.owner_account_id, new.owner_company_id) then
    raise exception 'CMD-10: the promo code cannot be used for this order' using errcode = 'PM001', hint = 'promoInvalid';
  end if;
  return new;
end $$;
create trigger orders_promo before insert on core.orders
  for each row when (new.promo_code_id is not null) execute function core.orders_promo();

-- ---- the steps ------------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/promo-codes/promo-codes.repo.ts): P0002 unknown, 42501 wrong role, CN001 + hint preparedBySelf
-- (SAME_ACTOR), 55000 + hint notDraft / alreadyStopped, 22023 + hint codeTaken / pastDate / invalid (detail: the field).

create function core.create_promo_code(p_code text, p_kind text, p_percent integer, p_amount bigint, p_max_discount bigint, p_starts date,
                                       p_ends date, p_max_uses integer, p_per_customer integer, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_id uuid;
  v_today date;
begin
  if p_at is null or p_starts is null or p_ends is null then
    raise exception 'p_at, p_starts and p_ends are required' using errcode = 'null_value_not_allowed';
  end if;
  v_actor := core.contract_actor('operations', 'admin');
  v_today := (p_at at time zone 'Africa/Tunis')::date;
  if p_starts < v_today then raise exception 'the start day is in the past' using errcode = '22023', hint = 'pastDate', detail = 'starts_on'; end if;
  if p_ends < v_today then raise exception 'the end day is in the past' using errcode = '22023', hint = 'pastDate', detail = 'ends_on'; end if;
  if p_ends < p_starts then raise exception 'the code ends before it starts' using errcode = '22023', hint = 'invalid', detail = 'ends_on'; end if;
  if p_per_customer > p_max_uses then
    raise exception 'more uses for one customer than for all' using errcode = '22023', hint = 'invalid', detail = 'max_uses_per_customer';
  end if;
  begin
    insert into core.promo_codes (code, kind, percent, amount_millimes, max_discount_millimes, starts_on, ends_on, max_uses,
                                  max_uses_per_customer, created_by, created_at)
      values (p_code, p_kind, p_percent, p_amount, p_max_discount, p_starts, p_ends, p_max_uses, p_per_customer, v_actor, p_at)
      returning id into v_id;
  exception when unique_violation then
    raise exception 'the code is already in use' using errcode = '22023', hint = 'codeTaken', detail = 'code';
  end;
  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'promoCodePrepared', 'promoCode', v_id::text,
            jsonb_build_object('before', null, 'after', core.promo_code_content(v_id)));
  return v_id;
end $$;

create function core.approve_promo_code(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_author uuid;
  v_status text;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select c.created_by into v_author from core.promo_codes c where c.id = p_id;
  if not found then raise exception 'promo code not found' using errcode = 'no_data_found'; end if;
  -- CC4: before the state and before anything is written.
  if v_author = v_actor then raise exception 'the person who prepared it cannot approve' using errcode = 'CN001', hint = 'preparedBySelf'; end if;
  select c.status into v_status from core.promo_codes c where c.id = p_id for update;
  if v_status <> 'draft' then raise exception 'the promo code is not a draft' using errcode = '55000', hint = 'notDraft'; end if;
  v_before := core.promo_code_content(p_id);
  update core.promo_codes set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'promoCodeApproved', 'promoCode', p_id::text,
            jsonb_build_object('before', v_before, 'after', core.promo_code_content(p_id)));
  return p_id;
end $$;

create function core.stop_promo_code(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_status text;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin', 'management');
  select c.status into v_status from core.promo_codes c where c.id = p_id for update;
  if not found then raise exception 'promo code not found' using errcode = 'no_data_found'; end if;
  if v_status = 'stopped' then raise exception 'the promo code is already stopped' using errcode = '55000', hint = 'alreadyStopped'; end if;
  v_before := core.promo_code_content(p_id);
  update core.promo_codes set status = 'stopped', stopped_by = v_actor, stopped_at = p_at where id = p_id;
  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'promoCodeStopped', 'promoCode', p_id::text,
            jsonb_build_object('before', v_before, 'after', core.promo_code_content(p_id)));
  return p_id;
end $$;

-- ---- the invoice line ------------------------------------------------------------------------------------------------------------------
-- The transport line stays net of the discount; this column says how much was taken off it. Filled here, not by `issue_invoice`, which other
-- work changes: any writer of a freight line gets it. Null: no discount. (A monthly line is a company on contract, which takes no code.)
alter table gestion.invoice_lines add column discount_millimes bigint,
  add constraint invoice_lines_discount check (discount_millimes is null or (discount_millimes > 0 and kind = 'freight'));

-- Invoker's rights: the writers of invoice lines read `orders.lines`.
create function gestion.invoice_lines_discount() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  new.discount_millimes := null;
  if new.kind = 'freight' then
    select nullif(-coalesce(sum((l ->> 'millimes')::bigint), 0), 0) into new.discount_millimes
      from core.orders o cross join lateral jsonb_array_elements(coalesce(o.lines, '[]'::jsonb)) l
     where o.id = new.order_id and l ->> 'kind' = 'discount';
  end if;
  return new;
end $$;
create trigger invoice_lines_discount before insert on gestion.invoice_lines
  for each row execute function gestion.invoice_lines_discount();

-- ---- RV-21: the app reads under RLS, writes nothing ------------------------------------------------------------------------------------
select core.protect('core.promo_codes', 'select', false);
create policy promo_codes_select on core.promo_codes for select to fastgo_app
  using ((select core.actor_has('management', 'operations', 'accountant', 'admin')));

grant select, insert on core.promo_codes to fastgo_invoice_writer;
grant update (status, approved_by, approved_at, stopped_by, stopped_at) on core.promo_codes to fastgo_invoice_writer;
create policy promo_writer_all on core.promo_codes for all to fastgo_invoice_writer using (true) with check (true);
grant select (id, promo_code_id) on core.quotes to fastgo_invoice_writer;
create policy promo_writer_select on core.quotes for select to fastgo_invoice_writer using (true);
grant select (promo_code_id, idempotency_scope) on core.orders to fastgo_invoice_writer;
-- The app writes the code with the order; the quote insert is a table grant since 0008.
grant insert (promo_code_id) on core.orders to fastgo_app;
grant select (promo_code_id) on core.orders to fastgo_readonly;
grant select (promo_code_id) on core.quotes to fastgo_readonly;

revoke execute on function core.promo_code_content(uuid) from public;
revoke execute on function core.promo_code_open(uuid, uuid, uuid) from public;
revoke execute on function core.promo_caller_may_ask(uuid, uuid) from public;
revoke execute on function core.promo_code_for(text, uuid, uuid, timestamptz) from public;
revoke execute on function core.promo_code_still_open(uuid, uuid, uuid, text) from public;
revoke execute on function core.promo_terms(uuid) from public;
revoke execute on function core.promo_code_usage(uuid[]) from public;
revoke execute on function core.orders_promo() from public;
revoke execute on function core.create_promo_code(text, text, integer, bigint, bigint, date, date, integer, integer, timestamptz) from public;
revoke execute on function core.approve_promo_code(uuid, timestamptz) from public;
revoke execute on function core.stop_promo_code(uuid, timestamptz) from public;
revoke execute on function gestion.invoice_lines_discount() from public;
grant execute on function core.promo_code_content(uuid) to fastgo_invoice_writer;
grant execute on function core.promo_code_open(uuid, uuid, uuid) to fastgo_invoice_writer;
grant execute on function core.promo_caller_may_ask(uuid, uuid) to fastgo_invoice_writer;
grant execute on function core.promo_code_for(text, uuid, uuid, timestamptz) to fastgo_app;
grant execute on function core.promo_code_still_open(uuid, uuid, uuid, text) to fastgo_app;
grant execute on function core.promo_terms(uuid) to fastgo_app;
grant execute on function core.promo_code_usage(uuid[]) to fastgo_app;
grant execute on function core.create_promo_code(text, text, integer, bigint, bigint, date, date, integer, integer, timestamptz) to fastgo_app;
grant execute on function core.approve_promo_code(uuid, timestamptz) to fastgo_app;
grant execute on function core.stop_promo_code(uuid, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer;
alter function core.promo_code_for(text, uuid, uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.promo_code_still_open(uuid, uuid, uuid, text) owner to fastgo_invoice_writer;
alter function core.promo_terms(uuid) owner to fastgo_invoice_writer;
alter function core.promo_code_usage(uuid[]) owner to fastgo_invoice_writer;
alter function core.orders_promo() owner to fastgo_invoice_writer;
alter function core.create_promo_code(text, text, integer, bigint, bigint, date, date, integer, integer, timestamptz) owner to fastgo_invoice_writer;
alter function core.approve_promo_code(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.stop_promo_code(uuid, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;
