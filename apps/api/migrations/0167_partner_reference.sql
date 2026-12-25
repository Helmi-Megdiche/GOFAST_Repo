-- QA5 (PRO-07, R208): the shop's own order number on a partner order, and the webhook that says the price after weighing changed.
--
-- * `core.orders.shop_reference`: written at creation by the partner API only. Not unique (an order canceled at GOFAST is sent again with the
--   same number). It holds no personal data: the webhooks carry it.
-- * `core.webhook_deliveries` gets `type`: `order.status_changed` (the statuses, as before) or `order.weight_price_changed` (no status: the
--   shop reads the order), and `reference`, so the body is rebuilt from the row alone.
-- * The price event is written by a TRIGGER on `core.order_weight_prices`, whoever writes the row (asked, answered, withdrawn, lowered), for
--   the live webhooks of the order's company: one insert-select that takes no lock, as in 0156, so a weighing neither fails nor waits.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- NULL passes a CHECK: an order without one
alter table core.orders add column shop_reference text check (char_length(shop_reference) between 1 and 100);
create index orders_shop_reference on core.orders (owner_company_id, shop_reference) where shop_reference is not null;
grant insert (shop_reference) on core.orders to fastgo_app;
grant select (shop_reference) on core.orders to fastgo_readonly, fastgo_order_writer;

alter table core.webhook_deliveries
  add column type text not null default 'order.status_changed',
  add column reference text,
  alter column status drop not null,
  add constraint webhook_deliveries_type check (type in ('order.status_changed', 'order.weight_price_changed')),
  -- the statuses are those of `order.status_changed` only
  add constraint webhook_deliveries_status check ((type = 'order.status_changed') = (status is not null)),
  add constraint webhook_deliveries_previous check (type = 'order.status_changed' or previous_status is null);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- As 0156, with the reference.
create or replace function core.webhook_enqueue_status() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, reference, status, previous_status, occurred_at, next_attempt_at)
    select w.id, o.id, o.tracking_number, o.shop_reference, new.to_status, new.from_status, new.occurred_at, now()
      from core.orders o join core.webhooks w on w.company_id = o.owner_company_id and w.mode = 'live'
     where o.id = new.order_id;
  return null;
end $$;

create or replace function core.webhook_enqueue_test() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, reference, status, previous_status, occurred_at, next_attempt_at)
    select w.id, new.id, new.answer ->> 'tracking_number', new.answer ->> 'reference', 'received', null, new.created_at, now()
      from core.webhooks w
     where w.company_id = new.company_id and w.mode = 'test';
  return null;
end $$;

select set_config('role', 'none', true);

create function core.webhook_enqueue_weight_price() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, type, tracking_number, reference, occurred_at, next_attempt_at)
    select w.id, o.id, 'order.weight_price_changed', o.tracking_number, o.shop_reference,
           -- a withdrawn price has no time of its own: the clock of the change (RV-08), as `parcel_weight_price_moved`
           case when tg_op = 'INSERT' then new.asked_at
                when new.status in ('accepted', 'refused') then new.answered_at
                else coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()) end,
           now()
      from core.orders o join core.webhooks w on w.company_id = o.owner_company_id and w.mode = 'live'
     where o.id = new.order_id;
  return null;
end $$;
revoke execute on function core.webhook_enqueue_weight_price() from public;
create trigger order_weight_prices_webhooks_asked after insert on core.order_weight_prices
  for each row execute function core.webhook_enqueue_weight_price();
create trigger order_weight_prices_webhooks_changed after update of status on core.order_weight_prices
  for each row when (old.status is distinct from new.status) execute function core.webhook_enqueue_weight_price();
alter function core.webhook_enqueue_weight_price() owner to fastgo_order_writer;

revoke create on schema core from fastgo_order_writer;
