-- CLX6 FE-13 IP02 (#177): web push for the installed web app. The browsers of a private customer, and one outbox row per browser at three
-- moments of the customer's own order. The SMS do not change: a notification never replaces one.
--
-- * `core.push_subscriptions` holds secrets (the endpoint and its keys let anyone who has them, with the server's key, notify that browser):
--   no login and no staff role reads it. Only the definers below, owned by fastgo_order_writer, reach it (RV-21).
-- * The rows are written by a TRIGGER on `core.status_events` (AFTER INSERT), in the transaction of the change, as the recipient's SMS (0058):
--     push.departure : a DELIVERY mission becomes `accepted`.
--     push.arrived   : a DELIVERY mission becomes `arrived`.
--     push.delivered : the first order event `delivered` or `partially_delivered`.
--   The payload holds ids and `at`, the instant the news is from; the worker drops a row too old to show. For a departure and an arrival `at` is
--   the earlier of `occurred_at` and `received_at` (an action made offline and sent hours later is old news); for a delivery, `received_at` (it is
--   still true whenever it arrives).
-- * Only the order of a private account (`owner_account_id`, no company): a company's orders notify nobody.
-- PROVISIONAL (cahier silent; team choices): ten browsers per account, one hour of life for departure and arrival and 24 h for delivery
-- (apps/api/src/provisional.ts), and a password reset (`sessions_valid_from`) ends the notifications of every browser not registered since.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references core.accounts (id),
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now(),
  refreshed_at timestamptz not null
);
create index push_subscriptions_account on core.push_subscriptions (account_id);
alter table core.push_subscriptions enable row level security;
alter table core.push_subscriptions force row level security;
grant select, insert, update, delete on core.push_subscriptions to fastgo_order_writer;
create policy order_writer_all on core.push_subscriptions to fastgo_order_writer using (true) with check (true);
-- id, role, status (0011, 0012) and locale (0082) are granted already.
grant select (sessions_valid_from) on core.accounts to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;

-- ---- the triggers: created by the migrator, then given to the writer, as 0058 does -------------------------------------------------------
create function core.push_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_topic text;
  v_at timestamptz;
begin
  if new.subject_type = 'mission' and new.to_status in ('accepted', 'arrived') then
    if not exists (select 1 from core.missions m where m.id = new.subject_id and m.kind = 'delivery') then return null; end if;
    v_topic := case new.to_status when 'accepted' then 'push.departure' else 'push.arrived' end;
    v_at := least(new.occurred_at, new.received_at);
  elsif new.subject_type = 'order' and new.to_status in ('delivered', 'partially_delivered') then
    if exists (select 1 from core.status_events e
                where e.order_id = new.order_id and e.subject_type = 'order' and e.to_status in ('delivered', 'partially_delivered')
                  and e.id <> new.id) then
      return null;
    end if;
    v_topic := 'push.delivered';
    v_at := new.received_at;
  else
    return null;
  end if;
  insert into core.outbox (topic, payload)
    select v_topic, jsonb_build_object('order_id', o.id, 'subscription_id', s.id, 'at', v_at)
      from core.orders o join core.push_subscriptions s on s.account_id = o.owner_account_id
     where o.id = new.order_id and o.owner_company_id is null;
  return null;
end $$;
revoke execute on function core.push_enqueue() from public;
create trigger status_events_push after insert on core.status_events
  for each row when (new.to_status in ('accepted', 'arrived', 'delivered', 'partially_delivered'))
  execute function core.push_enqueue();
alter function core.push_enqueue() owner to fastgo_order_writer;

-- R105: a closed account keeps no browser, whichever definer (or person) closed it.
create function core.push_forget_closed() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.push_subscriptions s where s.account_id = new.id;
  return null;
end $$;
revoke execute on function core.push_forget_closed() from public;
create trigger accounts_push_forget after update of status on core.accounts
  for each row when (new.status = 'closed') execute function core.push_forget_closed();
alter function core.push_forget_closed() owner to fastgo_order_writer;

select set_config('role', 'fastgo_order_writer', true);

-- ---- the app ----------------------------------------------------------------------------------------------------------------------------
-- The signed-in private customer registers a browser. An endpoint another account held moves here (a shared phone). The account row is locked,
-- so two calls at once keep the cap, and a close waits or is seen.
create function core.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text, p_at timestamptz, p_max integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
begin
  if p_endpoint is null or p_p256dh is null or p_auth is null or p_at is null or p_max is null or p_max < 1 then
    raise exception 'endpoint, keys, time and cap are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'individual' for no key update;
  if not found then
    raise exception 'forbidden: not allowed to receive notifications' using errcode = 'insufficient_privilege';
  end if;
  insert into core.push_subscriptions (account_id, endpoint, p256dh, auth, created_at, refreshed_at)
    values (v_actor, p_endpoint, p_p256dh, p_auth, p_at, p_at)
    on conflict (endpoint) do update
      set account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth, refreshed_at = excluded.refreshed_at;
  delete from core.push_subscriptions s
   where s.account_id = v_actor
     and s.id not in (select k.id from core.push_subscriptions k where k.account_id = v_actor
                       order by (k.endpoint = p_endpoint) desc, k.refreshed_at desc, k.id limit p_max);
end $$;

create function core.delete_push_subscription(p_endpoint text) returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  delete from core.push_subscriptions s where s.endpoint = p_endpoint and s.account_id = core.app_user_id()
$$;

-- ---- the worker -------------------------------------------------------------------------------------------------------------------------
-- What the send needs, read when it leaves. Null (nothing to send) when the browser is gone, the account is not active, the order is not its own
-- (the browser moved to another account) or the browser was registered before the sessions were ended (a password reset).
create function core.push_payload(p_order uuid, p_subscription uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth, 'locale', a.locale,
                            'tracking_number', o.tracking_number, 'status', o.status)
    from core.push_subscriptions s
    join core.accounts a on a.id = s.account_id
    join core.orders o on o.id = p_order and o.owner_account_id = a.id and o.owner_company_id is null
   where s.id = p_subscription and a.status = 'active' and a.role = 'individual' and s.refreshed_at >= a.sessions_valid_from
$$;

create function core.drop_push_subscription(p_subscription uuid) returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  delete from core.push_subscriptions s where s.id = p_subscription
$$;

revoke execute on function core.save_push_subscription(text, text, text, timestamptz, integer) from public;
revoke execute on function core.delete_push_subscription(text) from public;
revoke execute on function core.push_payload(uuid, uuid) from public;
revoke execute on function core.drop_push_subscription(uuid) from public;
grant execute on function core.save_push_subscription(text, text, text, timestamptz, integer) to fastgo_app;
grant execute on function core.delete_push_subscription(text) to fastgo_app;
grant execute on function core.push_payload(uuid, uuid) to fastgo_worker;
grant execute on function core.drop_push_subscription(uuid) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
