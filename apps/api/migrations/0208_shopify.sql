-- XC8 (PRO-08): the Shopify app.
--
-- * `core.shopify_shops`: one shop, the API key that connects it (never the key itself) and what the merchant chose.
-- * `core.shopify_orders`: what is known of each order of a shop. `request` holds the delivery being made (personal data): it is erased once
--   answered, and kept in `unknown` only while it can still be sent again unchanged.
-- * No Shopify token is stored.
-- * RLS: the app login reaches the rows of one shop only, the one of the request (`app.shopify_shop`, `Db.withShop`); unset or empty, no row
--   (RV-23). The worker login: what its passes read and write.
-- * `core.shopify_actor`: who the orders of a shop are made as, with the conditions of `core.partner_key_actor`, read at every use.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.shopify_shops (
  shop text primary key,
  key_id uuid references core.api_keys (id),
  -- Whose key it is, live or test: a new key of the same company after a revoked one goes on with the same connection.
  company_id uuid references core.companies (id),
  mode text,
  settings jsonb,
  connected_at timestamptz,
  looked_at timestamptz,
  next_look_at timestamptz,
  created_at timestamptz not null,
  constraint shopify_shops_shop check (shop ~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$'),
  constraint shopify_shops_connected check ((key_id is null) = (connected_at is null) and (key_id is null) = (company_id is null) and (key_id is null) = (mode is null))
);
create index shopify_shops_look on core.shopify_shops (next_look_at) where connected_at is not null;

create table core.shopify_orders (
  id uuid primary key default gen_random_uuid(),
  shop text not null references core.shopify_shops (shop) on delete cascade,
  shopify_id bigint not null,
  name text not null default '',
  state text not null,
  reason text,
  city text,
  asked boolean not null default false,
  request jsonb,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null,
  order_id uuid, -- no foreign key: a test order is not in core.orders
  mode text,
  tracking_number text,
  sent_at timestamptz,
  canceled_in_shop boolean not null default false,
  data_requested_at timestamptz,
  pushed_status text,
  push_attempts integer not null default 0,
  push_next_at timestamptz,
  push_error text,
  created_at timestamptz not null,
  changed_at timestamptz not null,
  constraint shopify_orders_order unique (shop, shopify_id),
  constraint shopify_orders_state check (state in ('queued', 'waiting', 'sent', 'refused', 'skipped')),
  constraint shopify_orders_reason check ((state in ('queued', 'sent')) = (reason is null)),
  constraint shopify_orders_mode check (mode in ('live', 'test')),
  constraint shopify_orders_sent check (state <> 'sent' or (order_id is not null and mode is not null and tracking_number is not null and sent_at is not null and request is null))
);
create index shopify_orders_queued on core.shopify_orders (next_attempt_at) where state = 'queued';
create index shopify_orders_requests on core.shopify_orders (state) where request is not null;
create index shopify_orders_list on core.shopify_orders (shop, changed_at desc, id desc);
-- The statuses no order leaves (packages/domain, states.ts): told once, the row is not looked at again.
create index shopify_orders_followed on core.shopify_orders (order_id) where state = 'sent' and mode = 'live'
  and (pushed_status is null or pushed_status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'));

alter table core.shopify_shops enable row level security;
alter table core.shopify_shops force row level security;
revoke all on core.shopify_shops from public;
alter table core.shopify_orders enable row level security;
alter table core.shopify_orders force row level security;
revoke all on core.shopify_orders from public;

-- The app: the shop of the request only.
grant select, insert, delete, update (key_id, company_id, mode, settings, connected_at, looked_at, next_look_at) on core.shopify_shops to fastgo_app;
create policy app_shop on core.shopify_shops for all to fastgo_app
  using (shop = nullif(current_setting('app.shopify_shop', true), ''))
  with check (shop = nullif(current_setting('app.shopify_shop', true), ''));
grant select, insert, update (state, reason, name, city, asked, request, attempts, next_attempt_at, order_id, mode, tracking_number, sent_at,
  canceled_in_shop, data_requested_at, pushed_status, push_attempts, push_next_at, push_error, changed_at) on core.shopify_orders to fastgo_app;
create policy app_shop on core.shopify_orders for all to fastgo_app
  using (shop = nullif(current_setting('app.shopify_shop', true), ''))
  with check (shop = nullif(current_setting('app.shopify_shop', true), ''));

-- The worker: its three passes (send, hourly look, statuses back).
grant select, update (looked_at, next_look_at) on core.shopify_shops to fastgo_worker;
create policy worker_shops_select on core.shopify_shops for select to fastgo_worker using (true);
create policy worker_shops_update on core.shopify_shops for update to fastgo_worker using (true) with check (true);
grant select, insert, update (state, reason, name, request, attempts, next_attempt_at, order_id, mode, tracking_number, sent_at,
  pushed_status, push_attempts, push_next_at, push_error, changed_at) on core.shopify_orders to fastgo_worker;
create policy worker_orders_select on core.shopify_orders for select to fastgo_worker using (true);
create policy worker_orders_insert on core.shopify_orders for insert to fastgo_worker with check (true);
create policy worker_orders_update on core.shopify_orders for update to fastgo_worker using (true) with check (true);
-- What to tell Shopify (the policy of the worker on core.orders is 0004's).
grant select (status) on core.orders to fastgo_worker;

-- The definer.
grant select (shop, key_id) on core.shopify_shops to fastgo_account_writer;
create policy account_writer_shops on core.shopify_shops for select to fastgo_account_writer using (true);

grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- Only for the shop of the request. No row unless its key is not revoked and the person who made it is still an active merchant and a
-- current member of that company: the conditions of `core.partner_key_actor`.
create function core.shopify_actor(p_shop text, p_at timestamptz)
  returns table (key_id uuid, company_id uuid, company_name text, account_id uuid, mode text, last4 text)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_key record;
begin
  if p_shop is null or p_at is null then raise exception 'p_shop and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  select k.id, k.company_id, c.legal_name, k.created_by, k.mode, k.last4, k.last_used_at into v_key
    from core.shopify_shops s
    join core.api_keys k on k.id = s.key_id
    join core.companies c on c.id = k.company_id
    join core.accounts a on a.id = k.created_by
    join core.company_members m on m.company_id = k.company_id and m.account_id = k.created_by
   where s.shop = p_shop and p_shop = nullif(current_setting('app.shopify_shop', true), '')
     and k.revoked_at is null and a.status = 'active' and a.role = 'merchant' and m.removed_at is null;
  if not found then return; end if;
  if v_key.last_used_at is null or v_key.last_used_at <= p_at - interval '1 minute' then
    update core.api_keys k set last_used_at = p_at where k.id = v_key.id;
  end if;
  return query select v_key.id, v_key.company_id, v_key.legal_name, v_key.created_by, v_key.mode, v_key.last4;
end $$;

revoke execute on function core.shopify_actor(text, timestamptz) from public;
grant execute on function core.shopify_actor(text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;
