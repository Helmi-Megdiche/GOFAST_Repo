-- ZB7 (mockup A03 "Note interne", "Visible par l'équipe seulement"): the internal notes of the staff on an order.
--
-- The cahier names no note. PROVISIONAL, the protective choice each time:
-- * Who: the staff who open an order (DR03: operations, agent, logistics, customer_service, admin) read and add. Nobody else: not the
--   sender, the recipient, the driver, a partner or a webhook. No other read of the database names the table.
-- * A note is signed and dated, and is never changed or removed: no right to UPDATE it exists. A correction is a new note.
-- * Any state of the order, over or canceled too. At most `p_max` (100) notes per order.
-- * An account that closes takes with it the notes of its own orders (R105), the scope of the delivery instructions (0174). The orders of a
--   company stay with their notes. No note is added to such an order afterwards ("accountClosed"): no right could remove it.
-- * No audit event, live event or outbox row, on purpose: the internal notes of a claim write none either, and the note keeps who and when.
-- * No app login reads or writes the table: only the definers below, owned by `fastgo_order_writer`. Each checks its caller itself.
-- * Locks: the order's owner account FOR SHARE (a note added while that account closes waits, then finds it closed), then one advisory lock
--   per order, so the count is exact, then the key share lock of the foreign key on the order. Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.order_notes (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  order_id uuid not null references core.orders (id),
  author_id uuid not null references core.accounts (id),
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null
);
create index order_notes_order on core.order_notes (order_id, seq);

alter table core.order_notes enable row level security;
alter table core.order_notes force row level security;
revoke all on core.order_notes from public;
grant select, insert, delete on core.order_notes to fastgo_order_writer;
create policy order_writer_select on core.order_notes for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.order_notes for insert to fastgo_order_writer with check (true);
create policy order_writer_delete on core.order_notes for delete to fastgo_order_writer using (true);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- RV-19: the STORED role of an active staff account, never what the session says. The five of DR03, written in each definer.
create function core.order_note_list(p_order uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_order is null then raise exception 'p_order is required' using errcode = 'null_value_not_allowed'; end if;
  perform 1 from core.accounts a
   where a.id = core.app_user_id() and a.status = 'active' and a.role in ('operations', 'agent', 'logistics', 'customer_service', 'admin');
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  perform 1 from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
        'id', n.id, 'text', n.body, 'author_name', a.full_name,
        'created_at', to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by n.seq desc), '[]'::jsonb)
      from core.order_notes n join core.accounts a on a.id = n.author_id
     where n.order_id = p_order);
end $$;

-- `{"id", "created_at"}`, or `{"refused": "accountClosed" | "tooManyNotes"}`.
create function core.add_order_note(p_order uuid, p_body text, p_at timestamptz, p_max integer) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_owner uuid;
  v_owner_status text;
  v_id uuid;
begin
  if p_order is null or p_body is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a
   where a.id = core.app_user_id() and a.status = 'active' and a.role in ('operations', 'agent', 'logistics', 'customer_service', 'admin');
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select o.owner_account_id into v_owner from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  -- The status as it stands once the lock is held (null for a company's order).
  select a.status into v_owner_status from core.accounts a where a.id = v_owner for share;
  if v_owner_status = 'closed' then return jsonb_build_object('refused', 'accountClosed'); end if;
  perform pg_advisory_xact_lock(hashtextextended('orderNotes:' || p_order::text, 0));
  if (select count(*) from core.order_notes n where n.order_id = p_order) >= p_max then
    return jsonb_build_object('refused', 'tooManyNotes');
  end if;
  insert into core.order_notes (order_id, author_id, body, created_at)
    values (p_order, core.app_user_id(), p_body, p_at) returning id into v_id;
  return jsonb_build_object('id', v_id, 'created_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end $$;

-- ---- R105 ---------------------------------------------------------------------------------------------------------------------------------
create function core.erase_order_notes() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.order_notes n using core.orders o where o.id = n.order_id and o.owner_account_id = new.id;
  return null;
end $$;

revoke execute on function core.order_note_list(uuid), core.add_order_note(uuid, text, timestamptz, integer),
  core.erase_order_notes() from public;
grant execute on function core.order_note_list(uuid), core.add_order_note(uuid, text, timestamptz, integer) to fastgo_app;
-- The migrator creates the trigger; a trigger function needs no right of the login that writes.
grant execute on function core.erase_order_notes() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger accounts_erase_order_notes after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status is distinct from 'closed') execute function core.erase_order_notes();
