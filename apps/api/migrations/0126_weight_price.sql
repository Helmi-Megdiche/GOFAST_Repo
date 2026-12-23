-- R208 BO-08 RA9: above the weight tolerance, a MERCHANT accepts the new price before the delivery; the order and its invoice follow.
-- A private customer (no company) is only told, as 0099 built it. The API computes the price (apps/api/src/dispatch); here the store, the hold
-- of the delivery, the answer, and the net under the order lock. Time is `p_at` (RV-08).
--
-- Replaced functions, each from its latest body, changed only for this:
-- * `delivery_ready_parcels` (0097): nothing while a price is open. Every delivery mission offer goes through it.
-- * `parcel_next_step` (0099): one more input, the open price (dropped and created again). `parcel_facts` (0099) passes it.
-- * `parcel_tab_members` (0111): the tab `price_answer`. `parcel_detail` (0111): the key `weight_price`.
-- * `sms_weight_payload` (0099): the key `total`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the prices ----------------------------------------------------------------------------------------------------------------------------
create table core.order_weight_prices (
  id uuid primary key default gen_random_uuid(),
  -- the order of the rows of one order (two asked at one instant still sort)
  seq bigint generated always as identity,
  order_id uuid not null references core.orders (id),
  status text not null check (status in ('pending', 'refused', 'accepted', 'superseded', 'lowered')),
  -- the order's price before the first reweigh, copied from row to row
  base_total_millimes bigint not null check (base_total_millimes >= 0),
  base_lines jsonb not null check (jsonb_typeof(base_lines) = 'array'),
  base_null_lines text[] not null,
  previous_total_millimes bigint not null check (previous_total_millimes >= 0),
  total_millimes bigint not null check (total_millimes >= 0),
  lines jsonb not null check (jsonb_typeof(lines) = 'array'),
  null_lines text[] not null,
  -- the parcels the merchant is asked about (none when the price was only lowered)
  parcel_ids uuid[] not null,
  asked_at timestamptz not null,
  answered_at timestamptz,
  answered_by uuid references core.accounts (id),
  constraint order_weight_prices_parcels check (status = 'lowered' or cardinality(parcel_ids) > 0),
  constraint order_weight_prices_total check (total_millimes = core.lines_total(lines) and base_total_millimes = core.lines_total(base_lines)),
  constraint order_weight_prices_answer check ((answered_at is null) = (answered_by is null)),
  -- RV-23: `is null` and `is not null` are never NULL themselves
  constraint order_weight_prices_answered check (status in ('superseded', 'lowered') or (status = 'pending') = (answered_at is null))
);
create unique index order_weight_prices_open on core.order_weight_prices (order_id) where status in ('pending', 'refused');
create index order_weight_prices_order on core.order_weight_prices (order_id, seq);

-- What the measured weight of a parcel adds to its price, and how much of it the merchant accepted. Internal: no login reads it.
create table core.parcel_weight_prices (
  parcel_id uuid primary key references core.parcels (id),
  extra_millimes bigint not null check (extra_millimes >= 0),
  accepted_millimes bigint not null default 0 check (accepted_millimes >= 0)
);
alter table core.parcel_weight_prices enable row level security;
alter table core.parcel_weight_prices force row level security;
revoke all on core.parcel_weight_prices from public;
grant select, insert, update (extra_millimes, accepted_millimes) on core.parcel_weight_prices to fastgo_order_writer;
create policy order_writer_all on core.parcel_weight_prices to fastgo_order_writer using (true) with check (true);
-- a total never moves under the freight already collected
grant select (order_id, kind, collected_millimes) on gestion.cash_entries to fastgo_order_writer;
create policy order_writer_select on gestion.cash_entries for select to fastgo_order_writer using (true);

alter table core.order_weight_prices enable row level security;
alter table core.order_weight_prices force row level security;
revoke all on core.order_weight_prices from public;
grant select on core.order_weight_prices to fastgo_app;
-- the customer and staff read it, never a driver; the orders policy decides which orders
create policy order_weight_prices_select on core.order_weight_prices for select to fastgo_app
  using (core.app_role() is distinct from 'driver' and exists (select 1 from core.orders o where o.id = order_id));
-- written by the definers of fastgo_order_writer only (RV-21)
grant select, insert, update (status, answered_at, answered_by) on core.order_weight_prices to fastgo_order_writer;
create policy order_writer_select on core.order_weight_prices for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.order_weight_prices for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.order_weight_prices for update to fastgo_order_writer using (true) with check (true);
grant select (null_lines, owner_company_id), update (total_millimes, lines, null_lines) on core.orders to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- what is open --------------------------------------------------------------------------------------------------------------------------
-- The row that holds the delivery: asked or refused, the order still on its way, and a heavy parcel still to deliver. A refused price stops
-- holding the other parcels once the heavy ones are returning, returned or lost. Invoker rights: a definer sees every row, the app its own.
create function core.weight_price_open(p_order uuid) returns uuid
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select w.id from core.order_weight_prices w join core.orders o on o.id = w.order_id
   where w.order_id = p_order and w.status in ('pending', 'refused') and o.status in ('picked_up', 'in_transit')
     and exists (select 1 from core.parcels p where p.id = any (w.parcel_ids) and p.status in ('taken', 'at_depot', 'delivery_failed', 'in_transit'))
$$;
revoke execute on function core.weight_price_open(uuid) from public;
grant execute on function core.weight_price_open(uuid) to fastgo_app;

-- The contract's WeightPrice of an order, or null: the open price, else the accepted one the order still has.
create function core.weight_price_of(p_order uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('status', w.status, 'previous_total_millimes', w.previous_total_millimes, 'total_millimes', w.total_millimes,
                            'asked_at', w.asked_at, 'answered_at', w.answered_at)
    from core.order_weight_prices w join core.orders o on o.id = w.order_id
   where w.order_id = p_order
     and (w.id = core.weight_price_open(p_order) or (w.status = 'accepted' and w.total_millimes = o.total_millimes))
   order by (w.status in ('pending', 'refused')) desc, w.seq desc
   limit 1
$$;
revoke execute on function core.weight_price_of(uuid) from public;
grant execute on function core.weight_price_of(uuid) to fastgo_app;

-- ---- the hold ------------------------------------------------------------------------------------------------------------------------------
create or replace function core.delivery_ready_parcels(p_order uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id from core.orders o join core.parcels p on p.order_id = o.id
   where o.id = p_order and o.status in ('picked_up', 'in_transit') and core.weight_price_open(p_order) is null
     and (p.status = 'taken' or (p.status = 'at_depot' and p.attempts < core.delivery_attempts_max()))
$$;

-- ---- the prices of the weights -------------------------------------------------------------------------------------------------------------
-- What the order costs at a set of extras: the base with the weight line raised by their sum, every other line as it was.
create function core.weight_lines(p_base jsonb, p_extra bigint) returns jsonb
  language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p_extra = 0 then p_base else
    (select jsonb_agg(case when l ->> 'kind' = 'weight'
                           then l || jsonb_build_object('millimes', (l ->> 'millimes')::bigint + p_extra,
                                                        'unit_millimes', case when (l ->> 'count')::integer = 1 then (l ->> 'millimes')::bigint + p_extra end)
                           else l end order by i)
       from jsonb_array_elements(p_base) with ordinality t (l, i)) end
$$;
revoke execute on function core.weight_lines(jsonb, bigint) from public;

-- The one place where the price of an order follows its weights. Run after a weighing, and when a parcel stops or starts to be one that can
-- still leave (the trigger below). Two prices:
-- * what the merchant accepted, never above the weight of now: lower than the order's total, it applies at once and nobody is asked, but
--   never under the freight already collected: money taken is given back by a credit note (R803);
-- * that, plus the weights nobody accepted yet of the parcels that can still leave: it is asked, and holds the delivery.
-- A parcel that no longer leaves counts for what was accepted, so a refused weight never comes back through another parcel.
-- `p_offer`: withdraw an offer nobody answered. False from the trigger: the functions that move a parcel judge the offer themselves, after it.
create function core.refresh_weight_price(p_order uuid, p_at timestamptz, p_offer boolean) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  o record;
  w record;
  v_total bigint;
  v_base_total bigint;
  v_base_lines jsonb;
  v_base_nulls text[];
  v_accepted bigint;
  v_wanted bigint;
  v_lowered bigint;
  v_ids uuid[];
  v_lines jsonb;
begin
  select x.status, x.total_millimes, x.lines, x.null_lines into o from core.orders x where x.id = p_order for no key update;
  -- a parcel found after its order ended brings no price back
  if o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    update core.order_weight_prices set status = 'superseded' where order_id = p_order and status in ('pending', 'refused');
    return;
  end if;
  v_total := o.total_millimes;
  select x.base_total_millimes, x.base_lines, x.base_null_lines into w from core.order_weight_prices x where x.order_id = p_order order by x.seq desc limit 1;
  if found then
    v_base_total := w.base_total_millimes; v_base_lines := w.base_lines; v_base_nulls := w.base_null_lines;
  else
    v_base_total := v_total; v_base_lines := o.lines; v_base_nulls := o.null_lines;
  end if;

  update core.parcel_weight_prices x set accepted_millimes = x.extra_millimes
    from core.parcels p where p.id = x.parcel_id and p.order_id = p_order and x.accepted_millimes > x.extra_millimes
                          and p.status in ('taken', 'at_depot', 'delivery_failed', 'in_transit');
  select coalesce(sum(x.accepted_millimes), 0),
         coalesce(sum(case when h.held then greatest(x.extra_millimes, x.accepted_millimes) else x.accepted_millimes end), 0),
         coalesce(array_agg(x.parcel_id order by x.parcel_id) filter (where h.held and x.extra_millimes > x.accepted_millimes), '{}')
    into v_accepted, v_wanted, v_ids
    from core.parcel_weight_prices x join core.parcels p on p.id = x.parcel_id
   cross join lateral (select p.status in ('taken', 'at_depot', 'delivery_failed', 'in_transit') as held) h
   where p.order_id = p_order;

  v_lowered := greatest(v_base_total + v_accepted,
                        least(v_total, (select coalesce(sum(e.collected_millimes), 0) from gestion.cash_entries e
                                         where e.order_id = p_order and e.kind = 'freight')));
  if v_lowered < v_total then
    v_lines := core.weight_lines(v_base_lines, v_lowered - v_base_total);
    update core.orders set total_millimes = v_lowered, lines = v_lines, null_lines = core.null_line_kinds(v_lines) where id = p_order;
    insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
                                          total_millimes, lines, null_lines, parcel_ids, asked_at)
      values (p_order, 'lowered', v_base_total, v_base_lines, v_base_nulls, v_total, v_lowered, v_lines,
              core.null_line_kinds(v_lines), '{}', p_at);
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'weightPriceLowered', 'order', p_order::text,
              jsonb_build_object('before_millimes', v_total, 'after_millimes', v_lowered));
    v_total := v_lowered;
  end if;

  -- nothing to ask, or nothing above what the order already costs
  if cardinality(v_ids) = 0 or v_base_total + v_wanted <= v_total then
    update core.order_weight_prices set status = 'superseded' where order_id = p_order and status in ('pending', 'refused');
    return;
  end if;
  -- the same question stays as it is, an answer to it included
  perform 1 from core.order_weight_prices x
   where x.order_id = p_order and x.status in ('pending', 'refused') and x.total_millimes = v_base_total + v_wanted
     and x.previous_total_millimes = v_total and x.parcel_ids = v_ids;
  if found then return; end if;
  update core.order_weight_prices set status = 'superseded' where order_id = p_order and status in ('pending', 'refused');
  v_lines := core.weight_lines(v_base_lines, v_wanted);
  insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
                                        total_millimes, lines, null_lines, parcel_ids, asked_at)
    values (p_order, 'pending', v_base_total, v_base_lines, v_base_nulls, v_total, v_base_total + v_wanted, v_lines,
            core.null_line_kinds(v_lines), v_ids, p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'weightPriceAsked', 'order', p_order::text,
            jsonb_build_object('before_millimes', v_total, 'after_millimes', v_base_total + v_wanted));
  -- an offer nobody answered is withdrawn; a mission a driver accepted stays as it is
  if p_offer and exists (select 1 from core.missions m where m.order_id = p_order and m.kind = 'delivery' and m.status = 'proposed'
                                                          and m.end_reason is null) then
    perform core.close_empty_delivery(p_order, core.history_time(p_order, p_at), v_actor);
  end if;
end $$;
revoke execute on function core.refresh_weight_price(uuid, timestamptz, boolean) from public;

-- Called in the transaction of weigh_parcel, with what the measured weight adds to the declared one (the API prices it on the order's grid).
-- Not a way to set any price: staff only, a company order that is not over, an extra only for a parcel measured heavier than declared, and
-- nothing is charged before the merchant's answer.
create function core.price_parcel_weight(p_parcel uuid, p_extra bigint, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  o record;
  p record;
begin
  if p_parcel is null or p_extra is null or p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  select x.order_id into v_order from core.parcels x where x.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'incident');
  select x.status, x.owner_company_id, x.lines into o from core.orders x where x.id = v_order for no key update;
  if o.owner_company_id is null or o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')
     -- RV-23: null lines, no weight line or one with no amount: there is no price to raise
     or not exists (select 1 from jsonb_array_elements(coalesce(o.lines, '[]')) l where l ->> 'kind' = 'weight' and l ->> 'millimes' is not null) then
    raise exception 'no price to change on this order' using errcode = 'insufficient_privilege';
  end if;
  select x.weight_declared_g, x.weight_measured_g into p from core.parcels x where x.id = p_parcel;
  if p_extra < 0 or (p_extra > 0 and (p.weight_measured_g > p.weight_declared_g) is not true) then
    raise exception 'price refused' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.parcel_weight_prices (parcel_id, extra_millimes) values (p_parcel, p_extra)
    on conflict (parcel_id) do update set extra_millimes = excluded.extra_millimes;
  perform core.refresh_weight_price(v_order, p_at, true);
end $$;
revoke execute on function core.price_parcel_weight(uuid, bigint, timestamptz) from public;
grant execute on function core.price_parcel_weight(uuid, bigint, timestamptz) to fastgo_app;

-- A parcel that goes back or is lost leaves the question; one found again comes back into it. Whoever moves it: staff, the driver, the worker.
create function core.parcel_weight_price_moved() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.parcel_weight_prices x where x.parcel_id = new.id and x.extra_millimes > x.accepted_millimes) then
    perform core.refresh_weight_price(new.order_id, coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()), false);
  end if;
  return null;
end $$;
revoke execute on function core.parcel_weight_price_moved() from public;
-- for the trigger below only
grant execute on function core.parcel_weight_price_moved() to fastgo_migrator;

-- ---- the merchant's answer -----------------------------------------------------------------------------------------------------------------
-- R208: a member of the company of the order, judged from the stored account (RV-19). The same locks as lock_parcel (account, order, then the
-- rest), so an answer and a weighing wait for each other. No credit limit (R211): the answer frees a parcel GOFAST already holds.
create function core.answer_weight_price(p_order uuid, p_decision text, p_total bigint, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_total bigint;
  v_open uuid;
  w record;
begin
  if p_order is null or p_total is null or p_at is null or p_decision is null or p_decision not in ('accept', 'refuse') then
    raise exception 'answer refused' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = 'merchant' and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o join core.company_members m on m.company_id = o.owner_company_id
   where o.id = p_order and m.account_id = v_actor and m.removed_at is null;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  select o.total_millimes into v_total from core.orders o where o.id = p_order for no key update;
  v_open := core.weight_price_open(p_order);
  if v_open is null then
    -- the same acceptance again, while the order still has that price
    select x.id, x.status, x.total_millimes into w from core.order_weight_prices x where x.order_id = p_order order by x.seq desc limit 1;
    if found and w.status = 'accepted' and p_decision = 'accept' and w.total_millimes = p_total and v_total = p_total then
      return core.weight_price_of(p_order);
    end if;
    raise exception 'no price waits' using errcode = '55000', hint = 'notWaiting';
  end if;
  select x.id, x.status, x.total_millimes, x.lines, x.null_lines, x.asked_at, x.parcel_ids into w
    from core.order_weight_prices x where x.id = v_open for no key update;
  if w.total_millimes <> p_total then raise exception 'the price moved' using errcode = '55000', hint = 'quoteChanged'; end if;
  if p_decision = 'refuse' and w.status = 'refused' then return core.weight_price_of(p_order); end if;
  -- the driver on the delivery was told another amount to collect: as for a weighing, the price waits until they are back
  if p_decision = 'accept' and exists (select 1 from core.missions m where m.order_id = p_order and m.kind = 'delivery'
                                          and m.status in ('accepted', 'arrived') and m.end_reason is null) then
    raise exception 'a driver is on the delivery' using errcode = '55000', hint = 'deliveryRunning';
  end if;
  update core.order_weight_prices
     set status = case p_decision when 'accept' then 'accepted' else 'refused' end,
         answered_at = greatest(p_at, w.asked_at), answered_by = v_actor
   where id = w.id;
  if p_decision = 'accept' then
    update core.parcel_weight_prices x set accepted_millimes = x.extra_millimes
     where x.parcel_id = any (w.parcel_ids);
    update core.orders set total_millimes = w.total_millimes, lines = w.lines, null_lines = w.null_lines where id = p_order;
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'merchant', case p_decision when 'accept' then 'weightPriceAccepted' else 'weightPriceRefused' end, 'order', p_order::text,
            jsonb_build_object('before_millimes', v_total, 'after_millimes',
                               case p_decision when 'accept' then w.total_millimes else v_total end, 'asked_millimes', w.total_millimes));
  return core.weight_price_of(p_order);
end $$;
revoke execute on function core.answer_weight_price(uuid, text, bigint, timestamptz) from public;
grant execute on function core.answer_weight_price(uuid, text, bigint, timestamptz) to fastgo_app;

-- ---- what staff do next (as 0099, with the open price) -------------------------------------------------------------------------------------
drop function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer);
create function core.parcel_next_step(p_status text, p_attempts integer, p_loss_open boolean, p_failed_at timestamptz, p_slot_start timestamptz,
                                      p_order_status text, p_answer_hours integer, p_keep_hours integer, p_price text)
  returns table (action text, deadline_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select s.action,
         case s.action
           when 'awaitRecipient' then p_failed_at + make_interval(hours => p_answer_hours)
           when 'awaitMerchant' then p_failed_at + make_interval(hours => p_keep_hours)
           when 'decideReturn' then p_failed_at + make_interval(hours => p_keep_hours)
           when 'newAttempt' then coalesce(p_slot_start, case when p_status = 'at_depot' then p_failed_at + make_interval(hours => p_keep_hours) end)
         end
    from (select case
                   when p_loss_open then 'validateLoss'
                   when p_status = 'returning' then 'handBack'
                   -- R208 (RA9): a parcel that could leave waits for the merchant; refused, staff decide
                   when p_status = 'taken' and p_price is not null then case p_price when 'pending' then 'awaitMerchant' else 'decideReturn' end
                   when p_status not in ('delivery_failed', 'at_depot') then null
                   -- H4: a parcel found after its order ended has no new attempt
                   when (p_status = 'at_depot' and p_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
                        or p_attempts >= core.delivery_attempts_max() then 'decideReturn'
                   when p_status = 'delivery_failed' and p_slot_start is null then 'awaitRecipient'
                   when p_price is not null then case p_price when 'pending' then 'awaitMerchant' else 'decideReturn' end
                   else 'newAttempt'
                 end as action) s
$$;
revoke execute on function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer, text) from public;

create or replace function core.parcel_facts(p_ids uuid[], p_answer_hours integer, p_keep_hours integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, order_status text, status text, "position" integer,
                 attempts integer, sender_name text, failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, order_created_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id, p.barcode, p.order_id, o.tracking_number, o.status, p.status, p.position, p.attempts, o.sender_name,
         f.reason_code, f.reason_note, f.occurred_at, f.photo_id,
         -- SUI-03 (T12): the window is shown while the parcel is still `delivery_failed`
         case when p.status = 'delivery_failed' then c.start_at end,
         case when p.status = 'delivery_failed' then c.end_at end,
         case when p.status = 'delivery_failed' then c.chosen_at end,
         (select t.ref from core.tickets t where t.order_id = p.order_id and t.category in ('damage', 'loss') and t.status <> 'resolved'
           order by t.created_at, t.ref limit 1),
         n.action, n.deadline_at, o.created_at
    from core.parcels p
    join core.orders o on o.id = p.order_id
    left join lateral (select x.id, x.reason_code, x.reason_note, x.occurred_at, x.photo_id from core.mission_failures x
                        where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
    left join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
    cross join lateral core.parcel_next_step(
      p.status, p.attempts,
      exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null),
      f.occurred_at, case when p.status in ('delivery_failed', 'at_depot') then c.start_at end,
      o.status, p_answer_hours, p_keep_hours,
      -- R208 (RA9): the open price of the order; refused, staff decide about the parcels it was asked for, the others wait
      (select case when w.status = 'refused' and p.id = any (w.parcel_ids) then 'refused' else 'pending' end
         from core.order_weight_prices w where w.id = core.weight_price_open(p.order_id))) n
   where p.id = any (p_ids)
$$;

create or replace function core.parcel_tab_members() returns table (tab text, parcel_id uuid)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select 'undelivered', p.id from core.parcels p
   where p.status = 'delivery_failed'
      or (p.status = 'at_depot' and exists (select 1 from core.mission_failures x where x.parcel_id = p.id))
  union all
  select 'returning', p.id from core.parcels p where p.status = 'returning'
  union all
  select 'at_depot', p.id from core.parcels p where p.status = 'at_depot'
  union all
  select 'lost_damaged', p.id from core.parcels p
   where p.status = 'lost'
      or exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null)
      or exists (select 1 from core.tickets t where t.order_id = p.order_id and t.category = 'damage' and t.status <> 'resolved')
  union all
  select 'agent_validation', v.parcel_id from core.agent_validations v
   where v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id)
  union all
  -- R208 (RA9): the parcels GOFAST holds of an order whose price waits for the merchant or was refused
  select 'price_answer', p.id from core.order_weight_prices w join core.parcels p on p.order_id = w.order_id
   where w.status in ('pending', 'refused') and w.id = core.weight_price_open(w.order_id)
     and p.status in ('taken', 'at_depot', 'delivery_failed')
$$;

create or replace function core.parcel_detail(p_parcel uuid, p_answer_hours integer, p_keep_hours integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  select jsonb_build_object(
           'parcel_id', f.parcel_id, 'barcode', coalesce(f.barcode, ''), 'order_id', f.order_id, 'tracking_number', f.tracking_number,
           'order_status', f.order_status, 'status', f.status, 'position', coalesce(f.position, 1),
           'parcel_count', (select count(*) from core.parcels x where x.order_id = f.order_id),
           'attempts', f.attempts, 'failure_reason', f.failure_reason, 'failure_note', f.failure_note, 'failure_at', f.failure_at,
           'failure_photo', f.failure_photo, 'slot_start', f.recipient_slot_start, 'slot_end', f.recipient_slot_end,
           'slot_chosen_at', f.recipient_slot_chosen_at, 'sender_name', f.sender_name,
           'recipient_name', (select r.name from core.recipients r where r.id = o.recipient_id),
           'next_action', f.next_action, 'deadline_at', f.deadline_at, 'claim_ref', f.claim_ref,
           'weight_declared_g', p.weight_declared_g, 'weight_measured_g', p.weight_measured_g,
           'weight_price', core.weight_price_of(o.id),
           -- R504: as hand_back_parcel reads it
           'return_fee_millimes', coalesce(o.return_fee_millimes, (select s.return_fee_millimes from core.pricing_settings s)),
           'loss_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p.id
                                 order by (d.validated_by is null) desc, d.declared_at desc, d.id desc limit 1),
           'delivery_mission', (select jsonb_build_object('mission_id', m.id, 'status', m.status, 'driver_name',
                                         (select a.full_name from core.accounts a where a.id = m.driver_id and a.status <> 'closed'))
                                  from core.missions m
                                 where m.order_id = f.order_id and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived')
                                   and m.end_reason is null),
           -- LIV-07: the request of the latest try. A request of a mission the parcel left again on a later one is over.
           'agent_validation', (select core.agent_validation_json(v.id) from core.agent_validations v
                                  join core.missions vm on vm.id = v.mission_id
                                 where v.parcel_id = p.id
                                   and not exists (select 1 from core.status_events e
                                                    where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id
                                                      and e.to_status = 'in_transit' and e.occurred_at > vm.accepted_at)
                                 order by v.requested_at desc, v.id desc limit 1),
           'moves', coalesce((select jsonb_agg(jsonb_build_object(
                                 'from', e.from_status, 'to', e.to_status, 'at', e.occurred_at, 'actor_role', a.role,
                                 'actor_name', case when a.status <> 'closed' and a.role in
                                   ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'driver')
                                   then a.full_name end,
                                 'reason_code', e.reason_code, 'reason_note', e.reason_note) order by e.occurred_at, e.seq)
                                from core.status_events e left join core.accounts a on a.id = e.actor_id
                               where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id), '[]'::jsonb))
    into v
    from core.parcel_facts(array[p_parcel], p_answer_hours, p_keep_hours) f
    join core.parcels p on p.id = f.parcel_id
    join core.orders o on o.id = f.order_id;
  if v is null then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  return v;
end $$;

create or replace function core.sms_weight_payload(p_order uuid, p_parcel uuid, p_measured_g integer) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', o.sender_phone, 'parcel_number', coalesce(p.barcode, o.tracking_number),
           'locale', coalesce((select a.locale from core.accounts a where a.id = o.owner_account_id),
                              (select a.locale from core.accounts a where a.id = o.created_by), 'fr'),
           -- R208 (RA9): the new total, while it waits for the merchant
           'total', (select w.total_millimes from core.order_weight_prices w
                      where w.id = core.weight_price_open(o.id) and w.status = 'pending'))
    from core.orders o join core.parcels p on p.order_id = o.id and p.id = p_parcel
   where o.id = p_order and o.sender_phone is not null and p.weight_measured_g = p_measured_g
     and not exists (select 1 from core.accounts a where a.id = o.owner_account_id and a.status = 'closed')
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger parcel_weight_price_moved after update of status on core.parcels
  for each row when (old.status is distinct from new.status) execute function core.parcel_weight_price_moved();
set local role fastgo_order_writer;
revoke execute on function core.parcel_weight_price_moved() from fastgo_migrator;
reset role;
