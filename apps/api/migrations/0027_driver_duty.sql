-- GH-205 DA2 (LIV-02): the driver goes on duty and off duty. Plan 7703125664 (supervisor: plan OK with changes), plan-da2-posted.md.
-- Numbered 0027 (0023–0026 are reserved by open branches); renumbered at the merge if needed.
--
-- * `core.driver_duty` exists since 0022 (on duty always has its `since`, the CHECK). The app only reads it (RV-21); the write is the
--   definer `core.set_driver_duty`, owned by the NOLOGIN `fastgo_driver_writer` (DA1), executable by the app only.
-- * The driver is the caller: `core.app_user_id()`, never a parameter (supervisor change 1). A call cannot act for another driver.
-- * `since` is "when `on_duty` took its current value" (the contract's DutyState), so it moves on both directions and stays on a replay.
-- * Off duty is refused while one of the driver's missions is `accepted` or `arrived` (a `proposed` one does not block): the error is
--   55000, the API answers 409 STATE_CONFLICT `on_duty` / `activeMission` (team decision under #189).
-- * Removing the phone (DR20) puts the driver off duty in the same transaction (supervisor answer 1): `remove_driver_device` is replaced
--   here, with everything it did before. An `accepted` mission stays as it is, for dispatch to take back (DR08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what the writer may read and write -----------------------------------------------------------------------------------------
-- Missions: two columns, and only the caller's OWN rows (review round 1 of DA3, S3: a policy that said only `status in (accepted, arrived)`
-- let the writer read every driver's active missions; DA3 reads more columns of the same rows, under this one policy). It reads no order,
-- address or time.
grant select (driver_id, status) on core.missions to fastgo_driver_writer;
create policy driver_writer_select_mine on core.missions for select to fastgo_driver_writer
  using (driver_id = core.app_user_id());

-- Duty: a new driver gets a row (insert of the id alone: off duty, no start), the value and its start move by update.
grant select (driver_id, on_duty, since) on core.driver_duty to fastgo_driver_writer;
grant insert (driver_id) on core.driver_duty to fastgo_driver_writer;
grant update (on_duty, since) on core.driver_duty to fastgo_driver_writer;
create policy driver_writer_select on core.driver_duty for select to fastgo_driver_writer using (true);
create policy driver_writer_insert on core.driver_duty for insert to fastgo_driver_writer with check (not on_duty and since is null);
create policy driver_writer_update on core.driver_duty for update to fastgo_driver_writer using (true) with check (true);

-- ---- the definers, created and replaced by their owner --------------------------------------------------------------------------
-- The migrator cannot replace a function it does not own, and `fastgo_driver_writer` has no CREATE on the schema outside this
-- migration: the right is lent for these statements and taken back. The role switch is local to the migration's transaction
-- (set_config(..., true)), never a bare SET.
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- LIV-02. Returns the state after the call: on_duty, and since (NULL for a driver who never set it).
create function core.set_driver_duty(p_on boolean, p_at timestamptz)
  returns table (on_duty boolean, since timestamptz)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  -- The caller from the request (the actor the API set for this transaction), never a parameter: nobody acts for another driver.
  v_actor uuid := core.app_user_id();
  v_on boolean;
  v_since timestamptz;
begin
  if p_on is null or p_at is null then raise exception 'p_on and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  -- RV-19: the stored account decides, not the session's fields.
  if not exists (select 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- Known gap, for DR19 (closing a driver): this account check takes no lock, and no route closes a driver today. When one does, it must
  -- also put the driver off duty (and lock the account row first, as assert_order_actor does in 0028).

  -- Going on needs a phone (review round 1, S1). Lock order is the phone FIRST, then the duty row, here and in remove_driver_device (it
  -- locks the device row FOR UPDATE before it writes the duty row): so a removal that commits first leaves no active phone and the
  -- call is refused (42501, 403), and one that comes after waits for this transaction and then puts the driver off duty. Without this
  -- a PUT on could pass its session check, the removal commit (its duty update matches no row while off), and then write on_duty = true
  -- for a driver with no phone. Off duty needs no phone (removing the phone already put the driver off).
  if p_on then
    perform 1 from core.driver_devices dv where dv.driver_id = v_actor and dv.removed_at is null for share;
    if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  end if;

  -- The duty row, locked. No row yet is "off, never set": going off writes nothing; going on creates it (a concurrent first call waits
  -- on the insert, then takes the lock below).
  select d.on_duty, d.since into v_on, v_since from core.driver_duty d where d.driver_id = v_actor for update;
  if not found then
    if not p_on then return query select false, null::timestamptz; return; end if;
    insert into core.driver_duty (driver_id) values (v_actor) on conflict (driver_id) do nothing;
    select d.on_duty, d.since into v_on, v_since from core.driver_duty d where d.driver_id = v_actor for update;
  end if;

  -- Replay by state: the value the driver already has changes nothing and keeps `since`.
  if v_on = p_on then return query select v_on, v_since; return; end if;

  if not p_on then
    -- Lock order (supervisor change 2): the duty row is locked ABOVE, and the missions are read here, in a statement of their own that
    -- starts after the lock. This is plpgsql in READ COMMITTED and the function is VOLATILE, so this statement takes a new snapshot: it
    -- sees an accept that committed while this call waited for the lock. (The accept, DA3, locks its mission first, then takes this duty
    -- row FOR SHARE: it waits for this transaction, and nobody waits in a cycle.) A `proposed` mission does not block.
    if exists (select 1 from core.missions m where m.driver_id = v_actor and m.status in ('accepted', 'arrived')) then
      raise exception 'the driver has an active mission' using errcode = '55000', hint = 'activeMission';
    end if;
  end if;

  -- RV-25: a call that waited for the lock with an older clock never moves `since` back.
  update core.driver_duty d set on_duty = p_on, since = greatest(p_at, coalesce(d.since, p_at)) where d.driver_id = v_actor;
  return query select p_on, greatest(p_at, coalesce(v_since, p_at));
end $$;

-- DELETE /v1/devices/{id} (DR20). As in 0022, plus: the phone's driver goes off duty in the same transaction (a driver with no phone is
-- not available). The mission an off-duty driver still holds is not touched: dispatch takes it back (DR08, regles.md, Attribuée).
create or replace function core.remove_driver_device(p_id uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_owner uuid;
  v_removed timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found or v_role not in ('driver', 'logistics', 'admin') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  select d.driver_id, d.removed_at into v_owner, v_removed from core.driver_devices d where d.id = p_id for update;
  if not found or (v_role = 'driver' and v_owner <> v_actor) then
    raise exception 'device not found' using errcode = 'no_data_found';
  end if;
  if v_removed is not null then return 'alreadyRemoved'; end if;
  update core.driver_devices set removed_at = greatest(p_at, enrolled_at) where id = p_id;
  -- Off duty, in the same transaction. Only a driver who is on duty is written (no row is made, `since` of an off driver stays).
  update core.driver_duty d set on_duty = false, since = greatest(p_at, coalesce(d.since, p_at))
   where d.driver_id = v_owner and d.on_duty;
  -- DR20: who removed which phone of which driver, staff or the driver (p.54 "révocation à distance").
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'driver.device.removed', 'driver_device', p_id::text, jsonb_build_object('driver_id', v_owner));
  return 'removed';
end $$;

revoke execute on function core.set_driver_duty(boolean, timestamptz) from public;
grant execute on function core.set_driver_duty(boolean, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
