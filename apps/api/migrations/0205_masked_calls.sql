-- SUI-08 (YA4; mockups AC13 "Appeler le livreur", AL06 and AL09 "Appeler"): a masked call between the customer and the driver. The platform
-- rings the caller, then the other person, and joins them; both see the platform's number. This table says who asked, when and how it ended.
--
-- The cahier says "appel masqué" and nothing else. PROVISIONAL, the protective choice each time:
-- * Customer to driver: the owner of the order, while the delivery mission is `accepted` or `arrived` (the window of the chat, 0157).
--   Driver to the person at the stop: the driver's own mission, pickup or delivery, `accepted` or `arrived`. Never on an ended order.
-- * A suspended customer or company (0101) places no call: `callClosed`. The driver still calls the sender and the recipient.
-- * A side asks `p_max` (5) calls per mission; one that certainly did not start (`failed`) does not count.
-- * No phone is kept: the definers that start a call read the two numbers and give them to the API for that one call to the provider.
-- * Kept `p_days` (30), then deleted by the worker; an account that closes takes its rows with it (R105), as its chat messages.
-- * `request_key` is a fingerprint of the Idempotency-Key, never the key: the same key finds its row, so nobody is rung twice.
-- * No app login reads or writes the table: only the definers below, owned by `fastgo_order_writer`. Each checks its caller itself.
-- * Locks as core.store_chat_message: the account FOR SHARE, the order FOR KEY SHARE, the mission FOR NO KEY UPDATE, then the insert.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.masked_calls (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references core.orders (id),
  mission_id uuid not null references core.missions (id),
  caller text not null check (caller in ('customer', 'driver')),
  author_id uuid not null references core.accounts (id),
  requested_at timestamptz not null,
  state text not null default 'requested' check (state in ('requested', 'started', 'failed', 'unknown')),
  request_key text not null
);
create index masked_calls_mission on core.masked_calls (mission_id, caller);
create index masked_calls_author on core.masked_calls (author_id);
create index masked_calls_requested on core.masked_calls (requested_at);

alter table core.masked_calls enable row level security;
alter table core.masked_calls force row level security;
revoke all on core.masked_calls from public;
grant select, insert, update (state), delete on core.masked_calls to fastgo_order_writer;
create policy order_writer_select on core.masked_calls for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.masked_calls for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.masked_calls for update to fastgo_order_writer using (true) with check (true);
create policy order_writer_delete on core.masked_calls for delete to fastgo_order_writer using (true);

grant select (suspended_at) on core.accounts to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- internal -----------------------------------------------------------------------------------------------------------------------------
create function core.call_window_open(p_mission uuid) returns boolean
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.missions m join core.orders o on o.id = m.order_id and o.ended_at is null
                  where m.id = p_mission and m.status in ('accepted', 'arrived') and m.end_reason is null)
$$;

-- `{"refused": "callClosed" | "callLimit" | "noPhone"}`, or `{"prior", "id", "requested_at"}` for a key that already has a call that may
-- have started, or `{"id", "requested_at", "from", "to"}` for a new one. The caller of this function has checked who asks.
create function core.store_masked_call(p_order uuid, p_mission uuid, p_caller text, p_key text, p_at timestamptz, p_max integer,
                                       p_from text, p_to text) returns jsonb
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_prior core.masked_calls;
begin
  if p_mission is null then return jsonb_build_object('refused', 'callClosed'); end if;
  perform 1 from core.orders o where o.id = p_order for key share;
  perform 1 from core.missions m where m.id = p_mission for no key update;
  if not core.call_window_open(p_mission) then return jsonb_build_object('refused', 'callClosed'); end if;
  select * into v_prior from core.masked_calls c
   where c.mission_id = p_mission and c.author_id = core.app_user_id() and c.request_key = p_key and c.state <> 'failed'
   order by c.requested_at desc limit 1;
  if found then
    return jsonb_build_object('prior', v_prior.state, 'id', v_prior.id,
                              'requested_at', to_char(v_prior.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  end if;
  if (select count(*) from core.masked_calls c where c.mission_id = p_mission and c.caller = p_caller and c.state <> 'failed') >= p_max then
    return jsonb_build_object('refused', 'callLimit');
  end if;
  if p_from is null or p_to is null then return jsonb_build_object('refused', 'noPhone'); end if;
  insert into core.masked_calls (order_id, mission_id, caller, author_id, requested_at, request_key)
    values (p_order, p_mission, p_caller, core.app_user_id(), p_at, p_key) returning id into v_id;
  return jsonb_build_object('id', v_id, 'requested_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                            'from', p_from, 'to', p_to);
end $$;

-- ---- the two starts: the only functions that give a number out --------------------------------------------------------------------------
create function core.start_order_call(p_order uuid, p_key text, p_on boolean, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_mission uuid;
  v_from text;
  v_to text;
begin
  if p_order is null or p_key is null or p_on is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  -- another account's order is "not found", as in core.check_chat_owner (0157)
  perform 1 from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  if not p_on
     or exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.suspended_at is not null)
     or exists (select 1 from core.companies c where c.id = core.app_company_id() and c.suspended_at is not null) then
    return jsonb_build_object('refused', 'callClosed');
  end if;
  -- missions_one_active_delivery (0037): one row at most
  select m.id, d.phone_e164 into v_mission, v_to
    from core.missions m join core.accounts d on d.id = m.driver_id
   where m.order_id = p_order and m.kind = 'delivery' and m.status in ('accepted', 'arrived') and m.end_reason is null;
  -- the caller's own verified number, else the sender's of this order
  select coalesce((select a.phone_e164 from core.accounts a where a.id = core.app_user_id() and a.phone_verified_at is not null),
                  o.sender_phone) into v_from
    from core.orders o where o.id = p_order;
  return core.store_masked_call(p_order, v_mission, 'customer', p_key, p_at, p_max, v_from, v_to);
end $$;

create function core.start_mission_call(p_mission uuid, p_key text, p_on boolean, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_from text;
  v_to text;
begin
  if p_mission is null or p_key is null or p_on is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  select a.phone_e164 into v_from from core.accounts a
   where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active' for share;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  -- the driver's own mission; the person at its stop: the sender on a pickup, the recipient on a delivery
  select m.order_id, case m.kind when 'pickup' then o.sender_phone else r.phone_e164 end into v_order, v_to
    from core.missions m
    join core.orders o on o.id = m.order_id
    left join core.recipients r on r.id = o.recipient_id
   where m.id = p_mission and m.driver_id = core.app_user_id();
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  if not p_on then return jsonb_build_object('refused', 'callClosed'); end if;
  return core.store_masked_call(v_order, p_mission, 'driver', p_key, p_at, p_max, v_from, v_to);
end $$;

-- What the provider answered, on the caller's own row, once.
create function core.set_masked_call_state(p_id uuid, p_state text) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_id is null or p_state is null or p_state not in ('started', 'failed', 'unknown') then
    raise exception 'p_id and a final p_state are required' using errcode = 'invalid_parameter_value';
  end if;
  update core.masked_calls c set state = p_state where c.id = p_id and c.author_id = core.app_user_id() and c.state = 'requested';
end $$;

-- `Mission.can_call`: which of these missions of the calling driver are in the window. No number is read.
create function core.callable_missions(p_ids uuid[]) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id from core.missions m
   where m.id = any (p_ids) and m.driver_id = core.app_user_id() and core.call_window_open(m.id)
$$;

-- ---- the worker, R105 ---------------------------------------------------------------------------------------------------------------------
create function core.purge_masked_calls(p_at timestamptz, p_days integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_done integer;
begin
  if p_at is null or p_days is null or p_days < 1 then
    raise exception 'p_at and p_days (1 or more) are required' using errcode = 'invalid_parameter_value';
  end if;
  delete from core.masked_calls c where c.requested_at <= p_at - make_interval(days => p_days);
  get diagnostics v_done = row_count;
  return v_done;
end $$;

create function core.erase_masked_calls() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.masked_calls c where c.author_id = new.id;
  return null;
end $$;

revoke execute on function core.call_window_open(uuid),
  core.store_masked_call(uuid, uuid, text, text, timestamptz, integer, text, text),
  core.start_order_call(uuid, text, boolean, timestamptz, integer), core.start_mission_call(uuid, text, boolean, timestamptz, integer),
  core.set_masked_call_state(uuid, text), core.callable_missions(uuid[]), core.purge_masked_calls(timestamptz, integer),
  core.erase_masked_calls() from public;
grant execute on function core.start_order_call(uuid, text, boolean, timestamptz, integer),
  core.start_mission_call(uuid, text, boolean, timestamptz, integer), core.set_masked_call_state(uuid, text),
  core.callable_missions(uuid[]) to fastgo_app;
grant execute on function core.purge_masked_calls(timestamptz, integer) to fastgo_worker;
-- The migrator creates the trigger; a trigger function needs no right of the login that writes.
grant execute on function core.erase_masked_calls() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger accounts_erase_masked_calls after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status is distinct from 'closed') execute function core.erase_masked_calls();
