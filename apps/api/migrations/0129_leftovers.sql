-- Leftovers of R208 (0126), BO-01 and LIV-06.
--
-- * R208: the freight collected is the floor of an order's price (0126), and the driver's cash entry (0054) can lower it. A higher weight price
--   that the freight covered was then asked only at the next parcel move: the order is now judged when the collected amount changes.
-- * BO-01, R208: the agents are told of a price that holds a delivery, refused or left unanswered (`weightPriceWaiting`): the kind,
--   `gestion.order_alert` (from 0097) and the worker's `core.run_weight_price_alerts`.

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
