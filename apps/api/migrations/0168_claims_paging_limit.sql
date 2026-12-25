-- R803, GH-239: the claims a customer may open in a rolling hour, as a platform setting, asked by admin and approved by management (0086).
--
-- * 20 at first, PROVISIONAL (not in the cahier): the value the code had. Never null, 1 to 1000. The window stays one hour, in the code.

alter table core.pricing_settings
  add column claims_per_hour integer not null default 20,
  add constraint pricing_settings_claims_per_hour check (claims_per_hour between 1 and 1000);

grant select (claims_per_hour), update (claims_per_hour) on core.pricing_settings to fastgo_invoice_writer;

-- ---- the rules --------------------------------------------------------------------------------------------------------------------------
-- 0162, line for line, with the new setting.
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
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));
