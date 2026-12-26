-- LIV-01, AL20: a driver changes the PIN of their phone, and the number drivers call becomes a setting.
--
-- * `core.driver_devices.pin_changed_at`: the last change on this phone (null: still the PIN of the enrolment).
-- * `driver_manager_phone` (unit `phone`, the E.164 digits as an integer, null until asked): changed like every setting (0086).
-- * `core.change_driver_pin`: the driver is the request's actor, never a parameter. It writes only if the stored hash is still the one the
--   API verified, ends every session of the account (`sessions_valid_from`) and leaves one audit line with no hash.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') or not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_driver_writer and fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the columns ------------------------------------------------------------------------------------------------------------------------
alter table core.driver_devices
  add column pin_changed_at timestamptz,
  -- RV-23: null says the PIN was never changed.
  add constraint driver_devices_pin_changed_after check (pin_changed_at is null or pin_changed_at >= enrolled_at);
grant select (pin_changed_at) on core.driver_devices to fastgo_public_reader;
grant select (pin_hash), update (pin_hash, pin_changed_at) on core.driver_devices to fastgo_driver_writer;

alter table core.pricing_settings
  add column driver_manager_phone bigint,
  add constraint pricing_settings_driver_manager_phone check (driver_manager_phone is null or driver_manager_phone between 21600000000 and 21699999999);
grant select (driver_manager_phone), update (driver_manager_phone) on core.pricing_settings to fastgo_invoice_writer;
grant select (driver_manager_phone) on core.pricing_settings to fastgo_public_reader;

-- A driver's session changes no account as this role (0033, 0106), and still does not. One exception: the change of a PIN moves their
-- own `sessions_valid_from`. core.change_driver_pin opens this policy for its own update and closes it again.
create policy driver_writer_pin_change on core.accounts for update to fastgo_driver_writer
  using (id = core.app_user_id() and role = 'driver' and status = 'active')
  with check (id = core.app_user_id() and role = 'driver' and status = 'active'
              and current_setting('fastgo.pin_change', true) = 'on');

-- ---- the setting ------------------------------------------------------------------------------------------------------------------------
-- 0194, line for line, with the new setting.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('cash_answer_hours',           'hours',    false, 1,  720),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('auto_confirm_refusals_count', 'count',    true,  1,  1000),
      ('auto_confirm_refusals_days',  'days',     false, 1,  365),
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
      ('cancel_fee_millimes',         'millimes', false, 0,  100000000),
      ('retry_fee_millimes',          'millimes', false, 0,  100000000),
      ('return_fee_millimes',         'millimes', false, 0,  100000000),
      ('travel_fee_millimes',         'millimes', false, 0,  100000000),
      ('auto_dispatch_lead_minutes',  'minutes',  true,  0,  1440),
      ('document_order_months',       'months',   true,  1,  1200),
      ('document_customer_months',    'months',   true,  1,  1200),
      ('document_contract_months',    'months',   true,  1,  1200),
      ('document_driver_months',      'months',   true,  1,  1200),
      ('document_vehicle_months',     'months',   true,  1,  1200),
      ('document_staff_months',       'months',   true,  1,  1200),
      ('cutoff_express_time',            'time',         true,  0,  1439),
      ('cutoff_standard_time',           'time',         true,  0,  1439),
      ('cutoff_scheduled_time',          'time',         true,  0,  1439),
      ('parcel_document_max_weight_g',   'grams',        true,  100,  999900),
      ('parcel_small_max_weight_g',      'grams',        true,  100,  999900),
      ('parcel_medium_max_weight_g',     'grams',        true,  100,  999900),
      ('parcel_large_max_weight_g',      'grams',        true,  100,  999900),
      ('parcel_document_max_side_cm',    'centimeters',  true,  1,  1000),
      ('parcel_small_max_side_cm',       'centimeters',  true,  1,  1000),
      ('parcel_medium_max_side_cm',      'centimeters',  true,  1,  1000),
      ('parcel_large_max_side_cm',       'centimeters',  true,  1,  1000),
      ('forbidden_objects',              'texts',        true,  1,  1000),
      ('claims_per_hour',             'count',    false, 1,  1000),
      ('delivery_attempts_max',       'count',    false, 1,  10),
      ('recipient_answer_hours',      'hours',    false, 1,  720),
      ('depot_keeping_hours',         'hours',    false, 24, 720),
      ('code_value_threshold_millimes', 'millimes', true, 0, 9007199254740991),
      ('quote_validity_minutes', 'minutes', false, 5, 60),
      ('weight_tolerance_flat_g', 'grams', false, 0, 5000),
      ('weight_tolerance_flat_up_to_g', 'grams', false, 0, 999900),
      ('weight_tolerance_percent', 'percent', false, 0, 100),
      ('claim_report_delay_hours', 'hours', false, 24, 720),
      ('claim_flat_cap_millimes', 'millimes', false, 0, 100000000),
      ('claim_reopen_days', 'days', false, 1, 365),
      ('claim_answer_hours', 'hours', false, 1, 720),
      ('driver_manager_phone',        'phone',    true,  21600000000, 21699999999),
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
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'cash_answer_hours', 'auto_confirm_max_millimes',
  'auto_confirm_refusals_count', 'auto_confirm_refusals_days',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes', 'auto_dispatch_lead_minutes',
  'document_order_months', 'document_customer_months', 'document_contract_months', 'document_driver_months', 'document_vehicle_months',
  'document_staff_months',
  'cutoff_express_time', 'cutoff_standard_time', 'cutoff_scheduled_time',
  'parcel_document_max_weight_g', 'parcel_small_max_weight_g', 'parcel_medium_max_weight_g', 'parcel_large_max_weight_g',
  'parcel_document_max_side_cm', 'parcel_small_max_side_cm', 'parcel_medium_max_side_cm', 'parcel_large_max_side_cm', 'forbidden_objects', 'claims_per_hour',
  'delivery_attempts_max', 'recipient_answer_hours', 'depot_keeping_hours', 'code_value_threshold_millimes',
  'quote_validity_minutes', 'weight_tolerance_flat_g', 'weight_tolerance_flat_up_to_g', 'weight_tolerance_percent', 'claim_report_delay_hours', 'claim_flat_cap_millimes', 'claim_reopen_days', 'claim_answer_hours', 'driver_manager_phone',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

-- ---- the driver's reads (fastgo_public_reader, as 0022) ---------------------------------------------------------------------------------
grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);

drop function core.driver_me(uuid);
-- 0022's, plus the number to call and the last PIN change of the driver's phone in use (one per driver, 0022).
create function core.driver_me(p_driver uuid)
  returns table (first_name text, on_duty boolean, manager_phone text, pin_changed_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select a.first_name, coalesce(u.on_duty, false), '+' || s.driver_manager_phone::text, d.pin_changed_at
    from core.accounts a
    left join core.driver_duty u on u.driver_id = a.id
    left join core.driver_devices d on d.driver_id = a.id and d.removed_at is null
    left join core.pricing_settings s on true
   where a.id = p_driver and p_driver = core.app_user_id() and a.role = 'driver'
$$;
revoke execute on function core.driver_me(uuid) from public;
grant execute on function core.driver_me(uuid) to fastgo_app;

-- The hash the API verifies before a change: the caller's own phone in use, of an active driver. Anything else is no row.
create function core.driver_pin_hash(p_device uuid) returns text
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select d.pin_hash
    from core.driver_devices d join core.accounts a on a.id = d.driver_id
   where d.id = p_device and d.driver_id = core.app_user_id() and d.removed_at is null and a.role = 'driver' and a.status = 'active'
$$;
revoke execute on function core.driver_pin_hash(uuid) from public;
grant execute on function core.driver_pin_hash(uuid) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;

-- ---- the change (fastgo_driver_writer) --------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The account row is locked first, then the phone's: the order of core.close_driver (0185). core.remove_driver_device holds the phone and
-- only takes a key share on the account (its audit line), which `no key update` lets pass. Returns `sessions_valid_from` before and after,
-- as the sessions keep it (epoch text).
create function core.change_driver_pin(p_device uuid, p_old_hash text, p_new_hash text, p_at timestamptz,
                                       out o_valid_before text, out o_valid_after text)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_driver uuid := core.app_user_id();
  v_from timestamptz;
  v_hash text;
begin
  if p_device is null or p_old_hash is null or p_new_hash is null or p_at is null then
    raise exception 'device, hashes and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select a.sessions_valid_from into v_from from core.accounts a
   where a.id = v_driver and a.role = 'driver' and a.status = 'active' for no key update;
  if not found then raise exception 'driver not found' using errcode = 'no_data_found'; end if;
  select d.pin_hash into v_hash from core.driver_devices d
   where d.id = p_device and d.driver_id = v_driver and d.removed_at is null for no key update;
  if not found then raise exception 'device not found' using errcode = 'no_data_found'; end if;
  -- Another change went through since the API read the hash it verified.
  if v_hash is distinct from p_old_hash then raise exception 'the PIN changed meanwhile' using errcode = '55000', hint = 'busy'; end if;
  update core.driver_devices set pin_hash = p_new_hash, pin_changed_at = greatest(p_at, enrolled_at) where id = p_device;
  o_valid_before := extract(epoch from v_from)::text;
  perform set_config('fastgo.pin_change', 'on', true);
  update core.accounts a set sessions_valid_from = greatest(p_at, a.sessions_valid_from + interval '1 millisecond')
   where a.id = v_driver
  returning extract(epoch from a.sessions_valid_from)::text into o_valid_after;
  perform set_config('fastgo.pin_change', '', true);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_driver, 'driver', 'driver.pin.changed', 'driver_device', p_device::text, jsonb_build_object('driver_id', v_driver));
end $$;
revoke execute on function core.change_driver_pin(uuid, text, text, timestamptz) from public;
grant execute on function core.change_driver_pin(uuid, text, text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
