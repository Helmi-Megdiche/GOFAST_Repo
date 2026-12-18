-- LIVE2 BO-05 BO-06 R303 R403 R404 R701 T42 T45: the back-office events of /v1/live (contract: packages/contract/schemas/live.yaml, live.md).
-- Numbered 0062: 0059 is the order edit, 0061 is LIVE3 (driver offers; a trigger on core.missions, none on these two tables).
--
-- * Two TRIGGERS write the events into `core.outbox` (topic `live`) in the transaction of the change, as LIVE1's `enqueueLive` does: every
--   writer emits them (the definers of the driver, staff and worker, any later one), and a change that rolls back emits nothing.
--     core.status_events (AFTER INSERT): `order.status`, `parcel.status`, `mission.status`. A replayed driver event inserts no row
--       (`on conflict do nothing`), so nothing is sent twice.
--     gestion.staff_alerts (AFTER INSERT): `alert.created`. An alert is stored once (`dedupe_key`), so it is sent once.
-- * Audiences (provisional, LIVE2: the rights of the matching REST read): orders and parcels to agent, operations, logistics,
--   customer_service and admin (DR03, DR09); missions to agent, operations, logistics and admin (DR07); an alert to its `recipient_role` only,
--   as the RLS read of the table (0035 `staff_alerts_select`).
-- * The data carries ids, states, the order number and the alert's kind and rule only: never a name, a phone, an address, an amount or the
--   alert's `details`.
-- * The functions belong to `fastgo_order_writer`, as 0058's trigger: it already reads the columns used here and may insert into the outbox.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;

create function core.live_status_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_name text;
  v_data jsonb;
  v_roles jsonb;
  v_kind text;
begin
  if new.subject_type = 'order' then
    v_name := 'order.status';
    v_data := jsonb_build_object('order_id', new.order_id,
      'tracking_number', (select o.tracking_number from core.orders o where o.id = new.order_id),
      'status', new.to_status, 'from_status', new.from_status);
    v_roles := '["agent", "operations", "logistics", "customer_service", "admin"]';
  elsif new.subject_type = 'parcel' then
    v_name := 'parcel.status';
    v_data := jsonb_build_object('parcel_id', new.subject_id, 'order_id', new.order_id, 'status', new.to_status, 'from_status', new.from_status);
    v_roles := '["agent", "operations", "logistics", "customer_service", "admin"]';
  else
    select m.kind into v_kind from core.missions m where m.id = new.subject_id;
    v_name := 'mission.status';
    v_data := jsonb_build_object('mission_id', new.subject_id, 'order_id', new.order_id, 'kind', v_kind, 'status', new.to_status,
      'from_status', new.from_status);
    v_roles := '["agent", "operations", "logistics", "admin"]';
  end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object('name', v_name, 'data', v_data, 'audience', jsonb_build_object('roles', v_roles)));
  return null;
end $$;
revoke execute on function core.live_status_enqueue() from public;
create trigger status_events_live after insert on core.status_events
  for each row execute function core.live_status_enqueue();
alter function core.live_status_enqueue() owner to fastgo_order_writer;

create function core.live_alert_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  -- The id is cast only when it reads as a uuid: the event must never make the alert's own insert fail.
  if new.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if new.entity = 'order' then
      v_order := new.entity_id::uuid;
    elsif new.entity = 'parcel' then
      select p.order_id into v_order from core.parcels p where p.id = new.entity_id::uuid;
    end if;
  end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object(
      'name', 'alert.created',
      'data', jsonb_build_object('alert_id', new.id, 'kind', new.kind, 'rule', new.rule, 'recipient_role', new.recipient_role,
        'driver_id', new.driver_id, 'order_id', v_order,
        'tracking_number', (select o.tracking_number from core.orders o where o.id = v_order),
        'created_at', to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
      'audience', jsonb_build_object('roles', jsonb_build_array(new.recipient_role))));
  return null;
end $$;
revoke execute on function core.live_alert_enqueue() from public;
create trigger staff_alerts_live after insert on gestion.staff_alerts
  for each row execute function core.live_alert_enqueue();
alter function core.live_alert_enqueue() owner to fastgo_order_writer;

revoke create on schema core from fastgo_order_writer;
