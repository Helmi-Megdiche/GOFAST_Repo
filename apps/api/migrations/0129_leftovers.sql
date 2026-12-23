-- Leftovers of R208 (0126), BO-01 and LIV-06.
--
-- * R208: the freight collected is the floor of an order's price (0126), and the driver's cash entry (0054) can lower it. A higher weight price
--   that the freight covered was then asked only at the next parcel move: the order is now judged when the collected amount changes.
-- * BO-01, R208: the agents are told of a price that holds a delivery, refused or left unanswered (`weightPriceWaiting`): the kind,
--   `gestion.order_alert` (from 0097) and the worker's `core.run_weight_price_alerts`.
-- * LIV-06 (#480): `core.driver_mission_items` (from 0111, dropped and created: the result type changes) says what the mission did with each
--   parcel (`outcome`: delivered, failed, or null).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting'));

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the price floor moved -----------------------------------------------------------------------------------------------------------------
-- Only an order with a measured price (a row of parcel_weight_prices): refresh_weight_price writes nothing when its price and its question
-- already follow the floor. The caller (gestion.enter_mission_cash) holds the order lock, the first of the lock order.
create function core.cash_weight_price_moved() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.parcel_weight_prices x join core.parcels p on p.id = x.parcel_id where p.order_id = new.order_id) then
    perform core.refresh_weight_price(new.order_id, coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()), true);
  end if;
  return null;
end $$;
revoke execute on function core.cash_weight_price_moved() from public;
-- for the trigger below only
grant execute on function core.cash_weight_price_moved() to fastgo_migrator;

select set_config('role', 'none', true);

create trigger cash_weight_price_moved after update of collected_millimes on gestion.cash_entries
  for each row when (new.kind = 'freight' and new.order_id is not null and old.collected_millimes is distinct from new.collected_millimes)
  execute function core.cash_weight_price_moved();

select set_config('role', 'fastgo_order_writer', true);
revoke execute on function core.cash_weight_price_moved() from fastgo_migrator;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the alert of an order -----------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

create or replace function gestion.order_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  -- the executor is a definer with INSERT rights on the alerts: refuse anything but the four alerts of an order
  if (p_kind, p_rule, p_role) is distinct from ('missionRefusals', 'R303', 'logistics')
     and (p_kind, p_rule, p_role) is distinct from ('confirmationWaiting', 'R210', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('attemptsExhausted', 'R501', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('weightPriceWaiting', 'R208', 'agent') then
    raise exception 'order_alert: kind refused: %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
  values (p_kind, p_rule, p_role, 'order', p_order::text, p_details, p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- the worker job ------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- One pass at p_at (the worker's clock, RV-08). Returns {alerts, closed, skipped}.
-- Raise, R208: the open price of an order (core.weight_price_open) once it is refused, and once it stays `pending` p_silence_s after it was
-- asked; one alert per question and reason. The order is locked and the question read again (every write of a price holds that lock); a row
-- another transaction holds is left to the next pass. Each question is its own savepoint.
-- Close: an alert whose question is no longer the open one, or no longer in the state it was raised for.
create function core.run_weight_price_alerts(p_at timestamptz, p_silence_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  r record;
begin
  if p_at is null or p_silence_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select w.id, w.order_id, w.status from core.order_weight_prices w
            where w.status in ('pending', 'refused') and w.id = core.weight_price_open(w.order_id)
              and (w.status = 'refused' or w.asked_at <= p_at - make_interval(secs => p_silence_s))
              and not exists (select 1 from gestion.staff_alerts a
                               where a.dedupe_key = 'R208:' || w.id::text || case w.status when 'refused' then ':refused' else ':silent' end)
            order by w.asked_at, w.seq loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for share skip locked;
    continue when not found;
    -- answered or replaced since the list was read: the next pass judges it
    continue when not exists (select 1 from core.order_weight_prices w
                               where w.id = r.id and w.status = r.status and w.id = core.weight_price_open(r.order_id));
    if gestion.order_alert('weightPriceWaiting', 'R208', 'agent', r.order_id, '{}',
                           'R208:' || r.id || case r.status when 'refused' then ':refused' else ':silent' end, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this question only: tried again by the next pass
   end;
  end loop;

  update gestion.staff_alerts set handled_at = p_at
   where handled_at is null and kind = 'weightPriceWaiting' and entity = 'order'
     and entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -- as 0113: any other reference is left alone
     and not exists (
       select 1 from core.order_weight_prices w
        where w.id = core.weight_price_open(w.order_id)
          and dedupe_key = 'R208:' || w.id::text || case w.status when 'refused' then ':refused' else ':silent' end);
  get diagnostics v_closed = row_count;
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_weight_price_alerts(timestamptz, integer) from public;
grant execute on function core.run_weight_price_alerts(timestamptz, integer) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the parcels of a mission --------------------------------------------------------------------------------------------------------------
do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

drop function core.driver_mission_items(uuid[], integer, integer, timestamptz);
create function core.driver_mission_items(p_ids uuid[], p_limit integer, p_validity_s integer, p_at timestamptz)
  returns table (mission_id uuid, parcel_id uuid, barcode text, offline_salt bytea, offline_iterations integer, offline_fingerprint text,
                 max_attempts integer, valid_until timestamptz,
                validation_requested_at timestamptz, validation_validated_at timestamptz, outcome text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, p.id, coalesce(p.barcode, ''),
         case when k.ok then c.offline_salt end, case when k.ok then c.offline_iterations end, case when k.ok then c.offline_fingerprint end,
         case when k.ok then p_limit - c.failed_attempts end,
         case when k.ok then least(m.accepted_at + make_interval(secs => p_validity_s), c.expires_at) end,
         v.requested_at, v.validated_at,
         -- what THIS mission did with the parcel: a verified proof (code, or signature and photo) hands it over; a failure it recorded
         case when m.kind <> 'delivery' then null
              when exists (select 1 from core.proof_attempts a where a.mission_id = m.id and a.parcel_id = p.id and a.verdict = 'verified')
                then 'delivered'
              when exists (select 1 from core.mission_failures f where f.mission_id = m.id and f.parcel_id = p.id) then 'failed' end
    from core.missions m
    join core.parcels p on p.order_id = m.order_id
         and p.status not in ('canceled') and (m.kind = 'pickup' or p.status not in ('to_collect', 'taken', 'at_depot'))
         and (m.kind <> 'delivery' or core.delivery_leg_parcel(m.order_id, p.id, m.id, m.status, m.accepted_at))
    left join core.delivery_codes c on c.parcel_id = p.id
    left join core.agent_validations v on v.parcel_id = p.id and v.mission_id = m.id
    cross join lateral (
      select (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and p.status = 'in_transit'
              and c.offline_salt is not null and c.failed_attempts < p_limit and c.expires_at > p_at
              and m.accepted_at + make_interval(secs => p_validity_s) > p_at
              and not exists (select 1 from core.proof_attempts a where a.parcel_id = p.id and a.mission_id = m.id and a.verdict = 'rejected' and a.reason = 'codeInvalid')) as ok) k
   where m.id = any (p_ids) and m.driver_id = core.app_user_id() and m.status in ('accepted', 'arrived', 'finished')
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
   order by m.id, p.position, p.id
$$;
revoke execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) from public;
grant execute on function core.driver_mission_items(uuid[], integer, integer, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
