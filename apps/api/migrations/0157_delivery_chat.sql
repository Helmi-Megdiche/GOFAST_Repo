-- ESP-07 (XC4, level 2; mockups AC13, C03): the chat between the customer who ordered and the driver, during a delivery.
--
-- The cahier says "chat" and nothing else. PROVISIONAL, the protective choice each time:
-- * Who: the owner of the order (the account, or the company of a merchant) and the driver of the delivery mission. Not the recipient's link,
--   not the staff, not the public tracking (R405).
-- * When: as SUI-06 (0151), while the delivery mission is `accepted` (the departure) or `arrived`. Nobody writes before or after.
-- * A message belongs to ONE mission: a second driver never reads what the first one exchanged. The driver reads nothing once the mission ends.
-- * Kept `p_days` (30) after it was sent, then deleted by the worker; the reads give nothing older. An account that closes takes its messages with it (R105).
-- * Neither side is given a phone, a full name or an account id; the live event carries ids only.
-- * No app login reads or writes the table: only the definers below, owned by `fastgo_order_writer`. Each checks its caller itself.
-- * Locks: the author's account FOR SHARE (a message sent while the account closes waits, then finds it closed), then the insert. Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.delivery_messages (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  order_id uuid not null references core.orders (id),
  mission_id uuid not null references core.missions (id),
  sender text not null check (sender in ('customer', 'driver')),
  author_id uuid not null references core.accounts (id),
  body text not null check (char_length(body) between 1 and 500),
  sent_at timestamptz not null,
  -- when the other side first showed it
  read_at timestamptz
);
create index delivery_messages_order on core.delivery_messages (order_id, seq);
create index delivery_messages_mission on core.delivery_messages (mission_id, seq);
create index delivery_messages_author on core.delivery_messages (author_id);
create index delivery_messages_sent on core.delivery_messages (sent_at);

alter table core.delivery_messages enable row level security;
alter table core.delivery_messages force row level security;
revoke all on core.delivery_messages from public;
grant select, insert, update (read_at), delete on core.delivery_messages to fastgo_order_writer;
create policy order_writer_select on core.delivery_messages for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.delivery_messages for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.delivery_messages for update to fastgo_order_writer using (true) with check (true);
create policy order_writer_delete on core.delivery_messages for delete to fastgo_order_writer using (true);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the rules, internal ------------------------------------------------------------------------------------------------------------------
-- The delivery mission whose chat is open, if any (missions_one_active_delivery, 0037: one row at most).
create function core.open_chat_mission(p_order uuid) returns uuid
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select m.id from core.missions m join core.orders o on o.id = m.order_id and o.ended_at is null
   where m.order_id = p_order and m.kind = 'delivery' and m.status in ('accepted', 'arrived') and m.end_reason is null
$$;

-- Another account's order, staff and drivers included, is "not found" (P0002), as in core.order_rating (0145).
create function core.check_chat_owner(p_order uuid) returns void
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
begin
  perform 1 from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;

-- The order of a delivery mission of the caller, in any state; "not found" for anything else.
create function core.chat_order_of_driver(p_mission uuid) returns uuid
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select m.order_id into v_order from core.missions m
   where m.id = p_mission and m.driver_id = core.app_user_id() and m.kind = 'delivery';
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  return v_order;
end $$;

-- `{"id", "sent_at"}`, or `{"refused": "chatClosed" | "chatFull"}`.
create function core.store_chat_message(p_order uuid, p_mission uuid, p_sender text, p_text text, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
begin
  if p_mission is null then return jsonb_build_object('refused', 'chatClosed'); end if;
  -- the order first, as the writes that end a mission do. One send at a time on a mission, so the count below is exact; a mission that
  -- ended while this waited is closed.
  perform 1 from core.orders o where o.id = p_order for key share;
  perform 1 from core.missions m where m.id = p_mission for no key update;
  if core.open_chat_mission(p_order) is distinct from p_mission then return jsonb_build_object('refused', 'chatClosed'); end if;
  if (select count(*) from core.delivery_messages d where d.mission_id = p_mission and d.sender = p_sender) >= p_max then
    return jsonb_build_object('refused', 'chatFull');
  end if;
  insert into core.delivery_messages (order_id, mission_id, sender, author_id, body, sent_at)
    values (p_order, p_mission, p_sender, core.app_user_id(), p_text, p_at) returning id into v_id;
  return jsonb_build_object('id', v_id, 'sent_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end $$;

-- ---- the customer -------------------------------------------------------------------------------------------------------------------------
create function core.order_chat(p_order uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_open uuid;
  v_latest uuid;
begin
  if p_order is null or p_at is null or p_days is null then
    raise exception 'p_order, p_at and p_days are required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.check_chat_owner(p_order);
  v_open := core.open_chat_mission(p_order);
  v_latest := coalesce(v_open, (select d.mission_id from core.delivery_messages d where d.order_id = p_order order by d.seq desc limit 1));
  return (
    select jsonb_build_object(
        'state', case when v_open is null then 'closed' else 'open' end,
        'driver_first_name', (select a.first_name from core.missions m join core.accounts a on a.id = m.driver_id where m.id = v_open),
        'unread', count(*) filter (where d.sender = 'driver' and d.read_at is null),
        'messages', coalesce(jsonb_agg(jsonb_build_object(
            'id', d.id, 'from', d.sender, 'text', d.body, 'sent_at', to_char(d.sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'earlier', d.mission_id <> v_latest) order by d.seq), '[]'::jsonb))
      from core.delivery_messages d
     where d.order_id = p_order and d.sent_at > p_at - make_interval(days => p_days));
end $$;

create function core.send_order_message(p_order uuid, p_text text, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_order is null or p_text is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  perform core.check_chat_owner(p_order);
  return core.store_chat_message(p_order, core.open_chat_mission(p_order), 'customer', p_text, p_at, p_max);
end $$;

create function core.read_order_chat(p_order uuid, p_up_to uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_order is null or p_up_to is null or p_at is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.check_chat_owner(p_order);
  update core.delivery_messages d set read_at = p_at
   where d.order_id = p_order and d.sender = 'driver' and d.read_at is null
     and d.seq <= (select u.seq from core.delivery_messages u where u.id = p_up_to and u.order_id = p_order);
end $$;

-- ---- the driver ---------------------------------------------------------------------------------------------------------------------------
create function core.mission_chat(p_mission uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_mission is null or p_at is null or p_days is null then
    raise exception 'p_mission, p_at and p_days are required' using errcode = 'null_value_not_allowed';
  end if;
  if core.open_chat_mission(core.chat_order_of_driver(p_mission)) is distinct from p_mission then
    return jsonb_build_object('state', 'closed', 'unread', 0, 'messages', '[]'::jsonb);
  end if;
  return (
    select jsonb_build_object(
        'state', 'open',
        'unread', count(*) filter (where d.sender = 'customer' and d.read_at is null),
        'messages', coalesce(jsonb_agg(jsonb_build_object(
            'id', d.id, 'from', d.sender, 'text', d.body, 'sent_at', to_char(d.sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            order by d.seq), '[]'::jsonb))
      from core.delivery_messages d
     where d.mission_id = p_mission and d.sent_at > p_at - make_interval(days => p_days));
end $$;

create function core.send_mission_message(p_mission uuid, p_text text, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  if p_mission is null or p_text is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' for share;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  v_order := core.chat_order_of_driver(p_mission);
  -- the open one must be this mission: an older mission of the same order never writes into the new one's chat
  return core.store_chat_message(v_order, (select x.id from (select core.open_chat_mission(v_order) as id) x where x.id = p_mission),
                                 'driver', p_text, p_at, p_max);
end $$;

create function core.read_mission_chat(p_mission uuid, p_up_to uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_mission is null or p_up_to is null or p_at is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  if core.open_chat_mission(core.chat_order_of_driver(p_mission)) is distinct from p_mission then return; end if;
  update core.delivery_messages d set read_at = p_at
   where d.mission_id = p_mission and d.sender = 'customer' and d.read_at is null
     and d.seq <= (select u.seq from core.delivery_messages u where u.id = p_up_to and u.mission_id = p_mission);
end $$;

-- ---- the worker ---------------------------------------------------------------------------------------------------------------------------
create function core.purge_delivery_messages(p_at timestamptz, p_days integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_done integer;
begin
  if p_at is null or p_days is null or p_days < 1 then
    raise exception 'p_at and p_days (1 or more) are required' using errcode = 'invalid_parameter_value';
  end if;
  delete from core.delivery_messages d where d.sent_at <= p_at - make_interval(days => p_days);
  get diagnostics v_done = row_count;
  return v_done;
end $$;

-- ---- triggers: R105 and the live channel --------------------------------------------------------------------------------------------------
create function core.erase_chat_messages() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.delivery_messages d where d.author_id = new.id;
  return null;
end $$;

-- `order.message` and `driver.message` (packages/contract/live.md): which side wrote, never the text.
create function core.delivery_message_live() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.outbox (topic, payload)
    select 'live', jsonb_build_object('name', 'order.message', 'data', jsonb_build_object('order_id', new.order_id, 'from', new.sender),
                                      'audience', jsonb_build_object('accounts', jsonb_build_array(coalesce(o.owner_company_id, o.owner_account_id))))
      from core.orders o where o.id = new.order_id
    union all
    select 'live', jsonb_build_object('name', 'driver.message', 'data', jsonb_build_object('mission_id', new.mission_id, 'from', new.sender),
                                      'audience', jsonb_build_object('accounts', jsonb_build_array(m.driver_id)))
      from core.missions m where m.id = new.mission_id;
  return null;
end $$;

revoke execute on function core.open_chat_mission(uuid), core.check_chat_owner(uuid), core.chat_order_of_driver(uuid),
  core.store_chat_message(uuid, uuid, text, text, timestamptz, integer), core.order_chat(uuid, timestamptz, integer),
  core.send_order_message(uuid, text, timestamptz, integer), core.read_order_chat(uuid, uuid, timestamptz),
  core.mission_chat(uuid, timestamptz, integer), core.send_mission_message(uuid, text, timestamptz, integer),
  core.read_mission_chat(uuid, uuid, timestamptz), core.purge_delivery_messages(timestamptz, integer),
  core.erase_chat_messages(), core.delivery_message_live() from public;
grant execute on function core.order_chat(uuid, timestamptz, integer), core.send_order_message(uuid, text, timestamptz, integer),
  core.read_order_chat(uuid, uuid, timestamptz), core.mission_chat(uuid, timestamptz, integer),
  core.send_mission_message(uuid, text, timestamptz, integer), core.read_mission_chat(uuid, uuid, timestamptz) to fastgo_app;
grant execute on function core.purge_delivery_messages(timestamptz, integer) to fastgo_worker;
-- The migrator creates the triggers; a trigger function needs no right of the login that writes.
grant execute on function core.erase_chat_messages(), core.delivery_message_live() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger accounts_erase_chat_messages after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status is distinct from 'closed') execute function core.erase_chat_messages();
create trigger delivery_messages_live after insert on core.delivery_messages
  for each row execute function core.delivery_message_live();
