-- LIVE3 (numbered 0061: 0060 is LIVE2's) LIV-03 R303 R305 T42 (#295 item 1): the driver's missions on the live channel /v1/live, and `callOnly` read from that channel.
--
-- * `driver.mission` (packages/contract/schemas/live.yaml): a TRIGGER on `core.missions` writes one `live` outbox row each time a mission is
--   created or changes state (offered, accepted, refused, expired, arrived, finished, staff removing the driver included), in the transaction of
--   the change, for the driver of the mission only (audience = his account id). One place sees every writer: the dispatcher's offer, the R303
--   re-offer of the worker, the driver's own answers, staff. The app reads its missions again by REST on the event (live.md: the event says only
--   what changed); the countdown is the mission's `expires_at`, as before.
-- * `callOnly` (R305, BO-07), PROVISIONAL team reading (cahier silent; contract: "no device session able to receive an offer"): the driver's
--   phone has not had the live channel open within `driver_presence_seconds`. Until now it was "no phone, or a phone never seen", which always
--   came with `notAvailable` (#295 item 1), so the `via: phone` carve-out never applied. The `ws` process stamps `live_seen_at` when the socket
--   opens and at each heartbeat (`core.touch_driver_live`, at most every 20 s), as the REST resolver stamps `last_seen_at`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer and fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- presence on the live channel ---------------------------------------------------------------------------------------------------------
alter table core.driver_devices add column live_seen_at timestamptz;
alter table core.driver_devices add constraint driver_devices_live_after check (live_seen_at is null or live_seen_at >= enrolled_at);
grant select (live_seen_at), update (live_seen_at) on core.driver_devices to fastgo_driver_writer;
grant select (live_seen_at) on core.driver_devices to fastgo_order_writer;

create function core.touch_driver_live(p_device uuid, p_driver uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  update core.driver_devices set live_seen_at = greatest(p_at, enrolled_at)
   where id = p_device and driver_id = p_driver and removed_at is null
     and (live_seen_at is null or live_seen_at < p_at - interval '20 seconds')
$$;
revoke execute on function core.touch_driver_live(uuid, uuid, timestamptz) from public;
grant execute on function core.touch_driver_live(uuid, uuid, timestamptz) to fastgo_app;

-- driver_block_reasons of 0046, with `callOnly` read from the live channel. Everything else is 0046's text. The migrator cannot replace a
-- function it does not own: the role is lent for this statement (as 0046).
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
create or replace function core.driver_block_reasons(p_driver uuid, p_order uuid, p_at timestamptz) returns text[]
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_reasons text[] := '{}';
  v_on boolean;
  v_position timestamptz;
  v_window integer;
  v_zone uuid;
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_insurance date;
  v_inspection date;
  v_has_device boolean := false;
  v_seen timestamptz;
  v_live timestamptz;
  v_platform text;
  v_request_recent boolean;
  v_position_recent boolean;
begin
  select d.on_duty, d.position_at into v_on, v_position from core.driver_duty d where d.driver_id = p_driver;
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- The phone most recently seen (a never seen phone ranks last).
  select true, dv.last_seen_at, dv.platform, dv.live_seen_at into v_has_device, v_seen, v_platform, v_live
    from core.driver_devices dv where dv.driver_id = p_driver and dv.removed_at is null
   order by dv.last_seen_at desc nulls last, dv.id limit 1;
  v_has_device := coalesce(v_has_device, false);
  v_request_recent := v_seen is not null and v_seen >= p_at - make_interval(secs => v_window);
  v_position_recent := v_position is not null and v_position >= p_at - make_interval(secs => v_window);
  if not coalesce(v_on, false) then
    v_reasons := array_append(v_reasons, 'offDuty');
  elsif not (v_request_recent or v_position_recent) then
    v_reasons := array_append(v_reasons, 'notAvailable');
  end if;
  if p_order is null then
    if not exists (select 1 from core.driver_zones z where z.driver_id = p_driver) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  else
    select coalesce(o.departure_zone_id, a.zone_id) into v_zone
      from core.orders o left join core.addresses a on a.id = o.pickup_address_id where o.id = p_order;
    if v_zone is null or not exists (select 1 from core.driver_zones z where z.driver_id = p_driver and z.zone_id = v_zone) then
      v_reasons := array_append(v_reasons, 'zoneNotCovered');
    end if;
  end if;
  select p.insurance_until, p.inspection_until into v_insurance, v_inspection from core.driver_profiles p where p.driver_id = p_driver;
  if v_insurance is null or v_insurance < v_today then v_reasons := array_append(v_reasons, 'insuranceExpired'); end if;
  if v_inspection is null or v_inspection < v_today then v_reasons := array_append(v_reasons, 'inspectionExpired'); end if;
  if coalesce(v_on, false) and v_platform = 'ios' and not v_position_recent then
    v_reasons := array_append(v_reasons, 'positionLost');
  end if;
  -- LIVE3 (provisional): no phone, or a phone whose live channel was not open within the window, cannot receive an offer in the app.
  if not v_has_device or v_live is null or v_live < p_at - make_interval(secs => v_window) then
    v_reasons := array_append(v_reasons, 'callOnly');
  end if;
  return v_reasons;
end $$;
select set_config('role', 'none', true);

-- ---- driver.mission --------------------------------------------------------------------------------------------------------------------------
-- Created by the migrator (it needs the right to run the function to create the trigger), then given to the writer, as 0058 does. The writer
-- may insert into core.outbox since 0057.
create function core.mission_live_driver() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.driver_id is null then return null; end if;
  insert into core.outbox (topic, payload) values ('live', jsonb_build_object(
    'name', 'driver.mission',
    'data', jsonb_build_object(
      'mission_id', new.id,
      'kind', new.kind,
      'status', new.status,
      'expires_at', case when new.expires_at is null then null
                         else to_char(new.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end),
    'audience', jsonb_build_object('accounts', jsonb_build_array(new.driver_id))));
  return null;
end $$;
revoke execute on function core.mission_live_driver() from public;
create trigger missions_live_driver after insert or update of status on core.missions
  for each row execute function core.mission_live_driver();

grant create on schema core to fastgo_order_writer;
alter function core.mission_live_driver() owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
grant create on schema core to fastgo_driver_writer;
alter function core.touch_driver_live(uuid, uuid, timestamptz) owner to fastgo_driver_writer;
revoke create on schema core from fastgo_driver_writer;
-- Granted by the new owner: a grant the migrator gave itself as owner would vanish with the ownership (0022).
select set_config('role', 'fastgo_driver_writer', true);
grant execute on function core.touch_driver_live(uuid, uuid, timestamptz) to fastgo_app;
select set_config('role', 'none', true);
