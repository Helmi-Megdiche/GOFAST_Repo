-- APP-04: the Android app's devices join the browsers of 0135. A device has its Firebase installation id in `endpoint` and no keys: an id
-- cannot hold a '/', a browser's address does, so the two never meet. Same cap, same triggers, same forgetting.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.push_subscriptions add column kind text not null default 'browser';
alter table core.push_subscriptions alter column p256dh drop not null;
alter table core.push_subscriptions alter column auth drop not null;
-- every branch is made of IS tests, so it is never NULL (which a CHECK would let pass)
alter table core.push_subscriptions add constraint push_subscriptions_kind check (
  (kind = 'browser' and p256dh is not null and auth is not null) or (kind = 'app' and p256dh is null and auth is null));

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- As core.save_push_subscription: the same account lock and cap, and a device another account held moves here.
create function core.save_push_device(p_token text, p_at timestamptz, p_max integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
begin
  if p_token is null or p_at is null or p_max is null or p_max < 1 then
    raise exception 'token, time and cap are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'individual' for no key update;
  if not found then
    raise exception 'forbidden: not allowed to receive notifications' using errcode = 'insufficient_privilege';
  end if;
  insert into core.push_subscriptions (account_id, kind, endpoint, created_at, refreshed_at)
    values (v_actor, 'app', p_token, p_at, p_at)
    on conflict (endpoint) do update set account_id = excluded.account_id, refreshed_at = excluded.refreshed_at
      where core.push_subscriptions.kind = 'app';
  delete from core.push_subscriptions s
   where s.account_id = v_actor
     and s.id not in (select k.id from core.push_subscriptions k where k.account_id = v_actor
                       order by (k.endpoint = p_token) desc, k.refreshed_at desc, k.id limit p_max);
end $$;

-- 0135's, with the kind: the worker picks the sender by it.
create or replace function core.push_payload(p_order uuid, p_subscription uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('kind', s.kind, 'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth, 'locale', a.locale,
                            'tracking_number', o.tracking_number, 'status', o.status)
    from core.push_subscriptions s
    join core.accounts a on a.id = s.account_id
    join core.orders o on o.id = p_order and o.owner_account_id = a.id and o.owner_company_id is null
   where s.id = p_subscription and a.status = 'active' and a.role = 'individual' and s.refreshed_at >= a.sessions_valid_from
$$;

revoke execute on function core.save_push_device(text, timestamptz, integer) from public;
grant execute on function core.save_push_device(text, timestamptz, integer) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
