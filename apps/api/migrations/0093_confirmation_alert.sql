-- BOR4 (R210, T40): an alert when an order waits too long for its confirmation, sooner for Express. Numbered 0093: main's highest is 0092.
--
-- * The two delays are settings (ADM3, request and approval), in minutes. Helmi, 22 Dec 2026: 15 for Express, 60 for every other service. Not
--   nullable: R210 requires the alert.
-- * Express is always strictly sooner: a CHECK on core.pricing_settings, a trigger that refuses the request that would break it (22023), and
--   one that refuses an approval that has become wrong since the request (55000 `outdated`).
-- * The worker runs `core.run_confirmation_alerts`: one `confirmationWaiting` alert per order for the agents (R209: "Un agent traite le
--   reste").

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values -------------------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column confirm_alert_express_minutes integer not null default 15,
  add column confirm_alert_standard_minutes integer not null default 60,
  add constraint pricing_settings_confirm_alert_express check (confirm_alert_express_minutes between 1 and 10080),
  add constraint pricing_settings_confirm_alert_standard check (confirm_alert_standard_minutes between 1 and 10080),
  add constraint pricing_settings_confirm_alert_order check (confirm_alert_express_minutes < confirm_alert_standard_minutes);

-- ---- they change by request and approval (0086) ---------------------------------------------------------------------------------------
-- 0092's rule and CHECK with the two delays.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('mission_offer_seconds',       'seconds',  true,  1,  86400),
      ('mission_refusals_alert',      'count',    true,  1,  1000),
      ('driver_presence_seconds',     'seconds',  false, 1,  86400),
      ('proof_distance_alert_m',      'meters',   true,  1,  100000),
      ('driver_alerts_escalate_count', 'count',   true,  1,  1000),
      ('driver_alerts_window_hours',  'hours',    true,  1,  8760),
      ('promise_express_hours',       'hours',    false, 1,  720),
      ('promise_standard_days',       'days',     false, 1,  30),
      ('confirm_alert_express_minutes',  'minutes', false, 1,  10080),
      ('confirm_alert_standard_minutes', 'minutes', false, 1,  10080),
      ('night_surcharge_millimes',    'millimes', false, 1,  100000000),
      ('night_ceiling_millimes',      'millimes', false, 1,  100000000),
      ('night_start_hour',            'hour',     false, 0,  23),
      ('night_end_hour',              'hour',     false, 0,  23),
      ('rain_surcharge_millimes',     'millimes', false, 1,  100000000),
      ('rain_ceiling_millimes',       'millimes', false, 1,  100000000),
      ('demand_surcharge_millimes',   'millimes', false, 1,  100000000),
      ('demand_ceiling_millimes',     'millimes', false, 1,  100000000),
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;

alter table gestion.setting_changes drop constraint setting_changes_setting;
alter table gestion.setting_changes add constraint setting_changes_setting check (setting in (
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'auto_confirm_max_millimes',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (confirm_alert_express_minutes, confirm_alert_standard_minutes),
      update (confirm_alert_express_minutes, confirm_alert_standard_minutes) on core.pricing_settings to fastgo_invoice_writer;

-- The request: a value that does not keep Express strictly sooner than the other delay in force is refused.
create function gestion.setting_changes_confirm_order() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  v_express bigint;
  v_standard bigint;
begin
  select s.confirm_alert_express_minutes, s.confirm_alert_standard_minutes into v_express, v_standard from core.pricing_settings s;
  if new.setting = 'confirm_alert_express_minutes' then v_express := new.value_after; else v_standard := new.value_after; end if;
  if v_express >= v_standard then
    raise exception 'R210: Express is alerted sooner than the other services'
      using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  return new;
end $$;
revoke execute on function gestion.setting_changes_confirm_order() from public;
create trigger setting_changes_confirm_order before insert on gestion.setting_changes
  for each row when (new.setting in ('confirm_alert_express_minutes', 'confirm_alert_standard_minutes'))
  execute function gestion.setting_changes_confirm_order();

-- The approval: the other delay may have changed since the request. Before the CHECK, so the answer is `outdated`.
create function core.pricing_settings_confirm_order() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.confirm_alert_express_minutes >= new.confirm_alert_standard_minutes then
    raise exception 'R210: the other delay has changed since the request'
      using errcode = 'object_not_in_prerequisite_state', hint = 'outdated';
  end if;
  return new;
end $$;
revoke execute on function core.pricing_settings_confirm_order() from public;
create trigger pricing_settings_confirm_order before update of confirm_alert_express_minutes, confirm_alert_standard_minutes
  on core.pricing_settings for each row execute function core.pricing_settings_confirm_order();

-- ---- the alert kind -------------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting'));

-- The alert of an order (0048) takes the pairs of its two kinds. Replaced by its owner.
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);
create or replace function gestion.order_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  -- the executor is a definer with INSERT rights on the alerts: refuse anything but the two alerts of an order
  if (p_kind, p_rule, p_role) is distinct from ('missionRefusals', 'R303', 'logistics')
     and (p_kind, p_rule, p_role) is distinct from ('confirmationWaiting', 'R210', 'agent') then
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

-- ---- the worker job -------------------------------------------------------------------------------------------------------------------
-- One pass at p_at (the worker's clock, RV-08). Returns {alerts, skipped}. Every order `received` created its service's delay ago or more
-- gets one alert, once for ever (the dedupe key). The order is locked and read again, so a confirmation that wins the race raises nothing;
-- an order another transaction holds is left to the next pass. Each order is its own savepoint.
grant select (confirm_alert_express_minutes, confirm_alert_standard_minutes) on core.pricing_settings to fastgo_order_writer;

create function core.run_confirmation_alerts(p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_express integer;
  v_standard integer;
  v_service text;
  v_created timestamptz;
  v_alerts integer := 0;
  v_skipped integer := 0;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select s.confirm_alert_express_minutes, s.confirm_alert_standard_minutes into v_express, v_standard from core.pricing_settings s;

  for r in select o.id from core.orders o
            where o.status = 'received'
              and o.created_at <= p_at - make_interval(mins => case when o.service = 'express' then v_express else v_standard end)
            order by o.created_at, o.id loop
   begin
    select o.service, o.created_at into v_service, v_created from core.orders o
     where o.id = r.id and o.status = 'received' for share skip locked;
    continue when not found;
    if gestion.order_alert('confirmationWaiting', 'R210', 'agent', r.id,
                           jsonb_build_object('service', v_service, 'waited_minutes', floor(extract(epoch from p_at - v_created) / 60)::integer),
                           'R210:' || r.id, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only: tried again by the next pass
   end;
  end loop;
  return jsonb_build_object('alerts', v_alerts, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_confirmation_alerts(timestamptz) from public;
grant execute on function core.run_confirmation_alerts(timestamptz) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.run_confirmation_alerts(timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
