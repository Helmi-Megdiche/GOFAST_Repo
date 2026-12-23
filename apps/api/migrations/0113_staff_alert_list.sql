-- RA7 (BO-01, R210, R303, R403, R404, R407): the alerts of staff are kept as a list, marked handled by a person or closed by the server.
-- Every alert is already stored in gestion.staff_alerts (0035).
--
-- * `handled_at`, `handled_by`: a handled alert with nobody behind it was closed by the server. The app keeps SELECT only (RV-21): writes go
--   through definers.
-- * `core.staff_alert_page` and `core.set_staff_alert_handled`: the two routes. A role reads its own alerts only, in ONE place:
--   `core.own_staff_alerts`. Definers, so that the accountant and Direction get the order number and the names too.
-- * PROVISIONAL (the cahier is silent): a role reads its own alerts only; an alert is handled by a click or once its subject is settled; a
--   handled alert is never erased.
-- * `alert.updated` on the live outbox whenever `handled_at` changes.
-- * `core.run_staff_alerts`, the worker's pass: raises `proofMissing` (R407) and closes the alerts whose subject is settled.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table gestion.staff_alerts
  add column handled_at timestamptz,
  add column handled_by uuid references core.accounts (id),
  add constraint staff_alerts_handled check (handled_by is null or handled_at is not null);
create index staff_alerts_open on gestion.staff_alerts (recipient_role, created_at desc, id desc) where handled_at is null;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing'));

-- ---- the rights of the two owners ---------------------------------------------------------------------------------------------------------
grant select (id, kind, rule, recipient_role, driver_id, entity, entity_id, dedupe_key, created_at, handled_at, handled_by),
      update (handled_at, handled_by) on gestion.staff_alerts to fastgo_order_writer;
create policy order_writer_select on gestion.staff_alerts for select to fastgo_order_writer using (true);
create policy order_writer_update on gestion.staff_alerts for update to fastgo_order_writer using (true) with check (true);
grant select (id, kind, entity, entity_id, handled_at), update (handled_at) on gestion.staff_alerts to fastgo_cash_writer;
create policy cash_writer_select on gestion.staff_alerts for select to fastgo_cash_writer using (true);
create policy cash_writer_update on gestion.staff_alerts for update to fastgo_cash_writer using (true) with check (true);

-- The one place that says which alerts a caller reads (the rule of the policy staff_alerts_select of 0035). Invoker rights, inlined.
create function core.own_staff_alerts()
  returns table (id uuid, kind text, rule text, recipient_role text, driver_id uuid, entity text, entity_id text, created_at timestamptz,
                 handled_at timestamptz, handled_by uuid)
  language sql stable as $$
  select a.id, a.kind, a.rule, a.recipient_role, a.driver_id, a.entity, a.entity_id, a.created_at, a.handled_at, a.handled_by
    from gestion.staff_alerts a where a.recipient_role = core.app_role()
$$;
revoke execute on function core.own_staff_alerts() from public;
grant execute on function core.own_staff_alerts() to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the two routes -----------------------------------------------------------------------------------------------------------------------
-- The contract's StaffAlert, for the caller's alerts among p_ids, newest first, in one statement. Internal: the callers check the role.
-- The order is resolved as in core.live_alert_enqueue (0064): an entity id that is not a uuid must not fail.
create function core.staff_alert_items(p_ids uuid[]) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'kind', a.kind, 'rule', a.rule, 'recipient_role', a.recipient_role,
           'driver', case when d.id is not null then jsonb_build_object('id', d.id, 'name', coalesce(d.full_name, '')) end,
           'order_id', o.id, 'tracking_number', o.tracking_number,
           'created_at', to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'state', case when a.handled_at is null then 'open' else 'handled' end,
           'handled_at', to_char(a.handled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'handled_by', case when h.id is not null then jsonb_build_object('id', h.id, 'name', coalesce(h.full_name, '')) end)
           order by a.created_at desc, a.id desc), '[]')
    from (select m.*, case when m.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then m.entity_id::uuid end as ref
            from core.own_staff_alerts() m where m.id = any (p_ids)) a
    left join core.parcels p on a.entity = 'parcel' and p.id = a.ref
    left join core.orders o on o.id = case a.entity when 'order' then a.ref when 'parcel' then p.order_id end
    left join core.accounts d on d.id = a.driver_id
    left join core.accounts h on h.id = a.handled_by
$$;
revoke execute on function core.staff_alert_items(uuid[]) from public;

-- `GET /v1/alerts`. NULL: the cursor is no alert of the caller's role.
create function core.staff_alert_page(p_state text, p_kind text, p_after uuid, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_at timestamptz;
  v_ids uuid[];
begin
  perform core.dispatch_actor(array[core.app_role()]); -- the stored account: active, and of the role the session says (RV-19)
  if p_after is not null then
    select a.created_at into v_at from core.own_staff_alerts() a where a.id = p_after;
    if not found then return null; end if;
  end if;
  v_ids := array(select a.id from core.own_staff_alerts() a
                  where (p_state is null or (a.handled_at is null) = (p_state = 'open'))
                    and (p_kind is null or a.kind = p_kind)
                    and (p_after is null or (a.created_at, a.id) < (v_at, p_after))
                  order by a.created_at desc, a.id desc limit p_limit + 1);
  return jsonb_build_object(
    'items', core.staff_alert_items(v_ids[1:p_limit]),
    'next', case when cardinality(v_ids) > p_limit then v_ids[p_limit] end,
    'open_count', (select count(*) from core.own_staff_alerts() a where a.handled_at is null));
end $$;
revoke execute on function core.staff_alert_page(text, text, uuid, integer) from public;
grant execute on function core.staff_alert_page(text, text, uuid, integer) to fastgo_app;

-- `PATCH /v1/alerts/{id}`. The row is locked: of two people at once the second reads what the first wrote. The same state writes nothing.
create function core.set_staff_alert_handled(p_id uuid, p_handled boolean, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v record;
begin
  if p_id is null or p_handled is null or p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.accounts a where a.id = v_actor and a.role = core.app_role() and a.status = 'active' for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.handled_at, a.handled_by into v from gestion.staff_alerts a
   where a.id = p_id and a.id in (select m.id from core.own_staff_alerts() m) for update;
  if not found then raise exception 'alert not found' using errcode = 'no_data_found'; end if;
  if p_handled and v.handled_at is null then
    update gestion.staff_alerts set handled_at = p_at, handled_by = v_actor where id = p_id;
  elsif not p_handled and v.handled_at is not null then
    if v.handled_by is null then
      raise exception 'the server closed this alert' using errcode = '55000', hint = 'settled';
    end if;
    update gestion.staff_alerts set handled_at = null, handled_by = null where id = p_id;
  end if;
  return core.staff_alert_items(array[p_id]) -> 0;
end $$;
revoke execute on function core.set_staff_alert_handled(uuid, boolean, timestamptz) from public;
grant execute on function core.set_staff_alert_handled(uuid, boolean, timestamptz) to fastgo_app;

select set_config('role', 'none', true);

-- ---- alert.updated ------------------------------------------------------------------------------------------------------------------------
create function core.live_alert_update_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object(
      'name', 'alert.updated',
      'data', jsonb_build_object('alert_id', new.id, 'state', case when new.handled_at is null then 'open' else 'handled' end,
        'recipient_role', new.recipient_role),
      'audience', jsonb_build_object('roles', jsonb_build_array(new.recipient_role))));
  return null;
end $$;
revoke execute on function core.live_alert_update_enqueue() from public;
create trigger staff_alerts_live_update after update of handled_at on gestion.staff_alerts
  for each row when (old.handled_at is distinct from new.handled_at) execute function core.live_alert_update_enqueue();
alter function core.live_alert_update_enqueue() owner to fastgo_order_writer;

-- ---- the cash writer's part of the pass ---------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- The alert of a delivery mission (it names the driver, which gestion.order_alert cannot): only the triple listed here.
create function gestion.mission_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_driver uuid, p_details jsonb, p_key text,
                                      p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  if (p_kind, p_rule, p_role) is distinct from ('proofMissing', 'R407', 'agent') then
    raise exception 'mission_alert: kind refused: %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
  values (p_kind, p_rule, p_role, p_driver, 'order', p_order::text, p_details, p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;
revoke execute on function gestion.mission_alert(text, text, text, uuid, uuid, jsonb, text, timestamptz) from public;
grant execute on function gestion.mission_alert(text, text, text, uuid, uuid, jsonb, text, timestamptz) to fastgo_order_writer;

-- The alerts of a cash session that is settled (R304, R701, R703, R704): the cash tables are this role's. `cashCollectionGap` is NOT here: the
-- count is compared with what the driver says he collected, so a session closes with no gap while the customer paid less. Only a click.
create function gestion.close_cash_alerts(p_at timestamptz) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  update gestion.staff_alerts a set handled_at = p_at
   where a.handled_at is null and a.entity = 'cash_session'
     and exists (
       select 1 from gestion.cash_sessions s
        where s.id = case when a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then a.entity_id::uuid end
          and case
                when a.kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted') then s.status not in ('open', 'declared')
                when a.kind = 'cashGap' then s.status in ('escalated', 'closed')
                when a.kind = 'cashEscalated' then s.status = 'closed'
                else false
              end);
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
revoke execute on function gestion.close_cash_alerts(timestamptz) from public;
grant execute on function gestion.close_cash_alerts(timestamptz) to fastgo_order_writer;
select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- the worker job -----------------------------------------------------------------------------------------------------------------------
select set_config('role', 'fastgo_order_writer', true);

-- One pass at p_at (the worker's clock, RV-08). Returns {alerts, closed, skipped}.
-- Raise, R407: a live delivery mission with a parcel still `in_transit`, arrived p_missing_after_s ago or accepted p_window_s ago (after that
-- the phone cannot check a code offline any more). Once per mission. The order and the mission are locked and read again, so a proof that wins
-- the race raises nothing; a row another transaction holds is left to the next pass. Each mission is its own savepoint.
-- Close: the open alerts whose subject is settled, by the table of conditions below (cash: gestion.close_cash_alerts). A kind that is not
-- listed closes only by a click. A reference that is not a uuid matches nothing.
create function core.run_staff_alerts(p_at timestamptz, p_missing_after_s integer, p_window_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_parcels integer;
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  r record;
begin
  if p_at is null or p_missing_after_s is null or p_window_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select m.id, m.order_id, m.driver_id from core.missions m
            where m.kind = 'delivery' and m.status in ('accepted', 'arrived') and m.end_reason is null
              and ((m.status = 'arrived' and m.arrived_at <= p_at - make_interval(secs => p_missing_after_s))
                   or m.accepted_at <= p_at - make_interval(secs => p_window_s))
              and exists (select 1 from core.parcels p where p.order_id = m.order_id and p.status = 'in_transit')
              and not exists (select 1 from gestion.staff_alerts a where a.dedupe_key = 'R407:' || m.id::text)
            order by m.accepted_at, m.id loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for share skip locked;
    continue when not found;
    perform 1 from core.missions m
      where m.id = r.id and m.status in ('accepted', 'arrived') and m.end_reason is null for share skip locked;
    continue when not found;
    select count(*)::integer into v_parcels from core.parcels p where p.order_id = r.order_id and p.status = 'in_transit';
    continue when v_parcels = 0;
    if gestion.mission_alert('proofMissing', 'R407', 'agent', r.order_id, r.driver_id, jsonb_build_object('parcels', v_parcels),
                             'R407:' || r.id, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this mission only: tried again by the next pass
   end;
  end loop;

  update gestion.staff_alerts set handled_at = p_at
   where handled_at is null and id in (
     select x.id
       from (select a.id, a.kind, a.entity, a.dedupe_key, a.created_at,
                    case when a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then a.entity_id::uuid end as ref
               from gestion.staff_alerts a where a.handled_at is null) x
      where case x.kind
        when 'confirmationWaiting' then x.entity = 'order' and exists (
          select 1 from core.orders o where o.id = x.ref and o.status <> 'received')
        when 'missionRefusals' then x.entity = 'order' and (
          exists (select 1 from core.orders o where o.id = x.ref
                   and o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
          -- A pickup's alert is written once per order (its key, 0097), so an acceptance is not the end: a failed pickup can be refused again.
          -- A delivery's is written once per series, which an acceptance ends.
          or (x.dedupe_key = 'R303:' || x.ref::text
              and exists (select 1 from core.orders o where o.id = x.ref and o.status in ('picked_up', 'in_transit')))
          or (x.dedupe_key like 'R303:%:delivery:%'
              and exists (select 1 from core.missions m where m.order_id = x.ref and m.kind = 'delivery' and m.accepted_at > x.created_at)))
        when 'agentValidationRequested' then x.entity = 'parcel' and x.ref is not null and not exists (
          select 1 from core.agent_validations v
           where v.parcel_id = x.ref and v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id))
        -- R501 (0097): raised when a parcel fails for the last time; settled once none waits there (`returning`, `lost`, ...)
        when 'attemptsExhausted' then x.entity = 'order' and exists (
          select 1 from core.orders o where o.id = x.ref
             and (o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')
                  or not exists (select 1 from core.parcels p where p.order_id = o.id and p.attempts >= core.delivery_attempts_max()
                                   and p.status in ('delivery_failed', 'at_depot'))))
        when 'proofMissing' then x.entity = 'order' and x.ref is not null and not exists (
          select 1 from core.missions m
           where m.order_id = x.ref and 'R407:' || m.id::text = x.dedupe_key and m.status in ('accepted', 'arrived') and m.end_reason is null
             and exists (select 1 from core.parcels p where p.order_id = m.order_id and p.status = 'in_transit'))
        else false
      end);
  get diagnostics v_closed = row_count;
  v_closed := v_closed + gestion.close_cash_alerts(p_at);
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_staff_alerts(timestamptz, integer, integer) from public;
grant execute on function core.run_staff_alerts(timestamptz, integer, integer) to fastgo_worker;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
