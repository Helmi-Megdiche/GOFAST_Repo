-- FE-02, FE-03 (QA1): the cut-off times of the offers, the limits of the parcel types and the forbidden objects, as platform settings.
--
-- * Asked by admin, approved by management, like every setting (0086). All null at first: nothing is decided, and null is no limit.
-- * The cut-off time and the longest side are shown only. The weight limit refuses a quote and an order edit, in the API.
-- * `forbidden_objects` is a text in three languages: a change carries it in `texts_before` / `texts_after`, and no integer.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values in force ----------------------------------------------------------------------------------------------------------------
-- NULL passes a CHECK: every test below is written with IS NULL, and the text's under CASE and coalesce (RV-23).
alter table core.pricing_settings
  add column cutoff_express_time integer,
  add column cutoff_standard_time integer,
  add column cutoff_scheduled_time integer,
  add column parcel_document_max_weight_g integer,
  add column parcel_small_max_weight_g integer,
  add column parcel_medium_max_weight_g integer,
  add column parcel_large_max_weight_g integer,
  add column parcel_document_max_side_cm integer,
  add column parcel_small_max_side_cm integer,
  add column parcel_medium_max_side_cm integer,
  add column parcel_large_max_side_cm integer,
  add column forbidden_objects jsonb,
  add constraint pricing_settings_cutoff_express_time check (cutoff_express_time is null or cutoff_express_time between 0 and 1439),
  add constraint pricing_settings_cutoff_standard_time check (cutoff_standard_time is null or cutoff_standard_time between 0 and 1439),
  add constraint pricing_settings_cutoff_scheduled_time check (cutoff_scheduled_time is null or cutoff_scheduled_time between 0 and 1439),
  add constraint pricing_settings_parcel_document_max_weight_g check (parcel_document_max_weight_g is null or parcel_document_max_weight_g between 100 and 999900),
  add constraint pricing_settings_parcel_small_max_weight_g check (parcel_small_max_weight_g is null or parcel_small_max_weight_g between 100 and 999900),
  add constraint pricing_settings_parcel_medium_max_weight_g check (parcel_medium_max_weight_g is null or parcel_medium_max_weight_g between 100 and 999900),
  add constraint pricing_settings_parcel_large_max_weight_g check (parcel_large_max_weight_g is null or parcel_large_max_weight_g between 100 and 999900),
  add constraint pricing_settings_parcel_document_max_side_cm check (parcel_document_max_side_cm is null or parcel_document_max_side_cm between 1 and 1000),
  add constraint pricing_settings_parcel_small_max_side_cm check (parcel_small_max_side_cm is null or parcel_small_max_side_cm between 1 and 1000),
  add constraint pricing_settings_parcel_medium_max_side_cm check (parcel_medium_max_side_cm is null or parcel_medium_max_side_cm between 1 and 1000),
  add constraint pricing_settings_parcel_large_max_side_cm check (parcel_large_max_side_cm is null or parcel_large_max_side_cm between 1 and 1000),
  add constraint pricing_settings_forbidden_objects check (forbidden_objects is null or coalesce(
    case when jsonb_typeof(forbidden_objects) = 'object' then
      forbidden_objects - array['fr', 'ar', 'en'] = '{}'::jsonb
        and jsonb_typeof(forbidden_objects -> 'fr') is not distinct from 'string'
        and char_length(forbidden_objects ->> 'fr') between 1 and 1000 and forbidden_objects ->> 'fr' ~ '\S'
        and jsonb_typeof(forbidden_objects -> 'ar') is not distinct from 'string'
        and char_length(forbidden_objects ->> 'ar') between 1 and 1000 and forbidden_objects ->> 'ar' ~ '\S'
        and jsonb_typeof(forbidden_objects -> 'en') is not distinct from 'string'
        and char_length(forbidden_objects ->> 'en') between 1 and 1000 and forbidden_objects ->> 'en' ~ '\S'
    end, false));

grant select (cutoff_express_time, cutoff_standard_time, cutoff_scheduled_time,
              parcel_document_max_weight_g, parcel_small_max_weight_g, parcel_medium_max_weight_g, parcel_large_max_weight_g,
              parcel_document_max_side_cm, parcel_small_max_side_cm, parcel_medium_max_side_cm, parcel_large_max_side_cm,
              forbidden_objects),
      update (cutoff_express_time, cutoff_standard_time, cutoff_scheduled_time,
              parcel_document_max_weight_g, parcel_small_max_weight_g, parcel_medium_max_weight_g, parcel_large_max_weight_g,
              parcel_document_max_side_cm, parcel_small_max_side_cm, parcel_medium_max_side_cm, parcel_large_max_side_cm,
              forbidden_objects)
  on core.pricing_settings to fastgo_invoice_writer;

-- ---- the rules --------------------------------------------------------------------------------------------------------------------------
-- 0153, line for line, with the new settings. For the unit `texts` the bounds are the length of each text.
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
  'parcel_document_max_side_cm', 'parcel_small_max_side_cm', 'parcel_medium_max_side_cm', 'parcel_large_max_side_cm', 'forbidden_objects',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

alter table gestion.setting_changes
  add column texts_before jsonb,
  add column texts_after jsonb,
  add constraint setting_changes_texts check (case when setting = 'forbidden_objects'
    then value_before is null and value_after is null else texts_before is null and texts_after is null end);

-- 0086's guard: the texts of a change never change either.
create or replace function gestion.setting_changes_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'DR34: a setting change is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.approved_by is not null or new.approved_at is not null then
      raise exception 'DR34: a setting change is born pending' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.setting, new.contract_id, new.value_before, new.value_after, new.texts_before, new.texts_after, new.requested_by, new.requested_at)
     is distinct from
     (old.id, old.setting, old.contract_id, old.value_before, old.value_after, old.texts_before, old.texts_after, old.requested_by, old.requested_at)
     or old.status <> 'pending' or new.status <> 'approved' then
    raise exception 'DR34: a setting change only goes from pending to approved' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

-- ---- the steps of 0086, with the texts -------------------------------------------------------------------------------------------------
-- The owner of the two definers replaces them, with CREATE lent for these statements (as 0051).
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

drop function gestion.request_setting_change(text, uuid, bigint, timestamptz);
create function gestion.request_setting_change(p_setting text, p_contract uuid, p_value bigint, p_texts jsonb, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  r record;
  k record;
  v_company uuid;
  v_before bigint;
  v_texts_before jsonb;
  v_id uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('admin');
  select * into r from gestion.setting_rule(p_setting);
  if not found then
    raise exception 'unknown setting' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'setting';
  end if;
  if p_setting = 'credit_limit_millimes' and p_contract is null then
    raise exception 'the contract is required' using errcode = 'invalid_parameter_value', hint = 'required', detail = 'contract_id';
  end if;
  if p_setting <> 'credit_limit_millimes' and p_contract is not null then
    raise exception 'no contract for this setting' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'contract_id';
  end if;
  -- A text setting has no integer, and only a text setting has a text (null takes it away).
  if p_setting = 'forbidden_objects' and p_value is not null then
    raise exception 'a text setting has no value' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  if p_setting <> 'forbidden_objects' and p_texts is not null then
    raise exception 'no text for this setting' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'texts';
  end if;
  if (p_value is null and not r.nullable) or (p_value is not null and (p_value < r.minimum or p_value > r.maximum)) then
    raise exception 'value out of bounds' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  -- Every order form takes a weight in steps of 0.1 kg: a finer limit could not be typed, and one under 0.1 kg would refuse every parcel.
  if r.unit = 'grams' and p_value % 100 <> 0 then
    raise exception 'a weight limit goes by 100 g' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  if p_contract is not null then
    select c.status, c.company_id, c.credit_limit_millimes into k from core.contracts c where c.id = p_contract;
    if not found then raise exception 'contract not found' using errcode = 'no_data_found'; end if;
    if k.status <> 'approved' then raise exception 'the contract is not approved' using errcode = '55000', hint = 'notApproved'; end if;
    v_company := k.company_id;
    v_before := k.credit_limit_millimes;
  elsif p_setting = 'forbidden_objects' then
    select s.forbidden_objects into v_texts_before from core.pricing_settings s;
  else
    execute format('select %I::bigint from core.pricing_settings', p_setting) into v_before;
  end if;
  -- One of the two pairs is always NULL and NULL, so one test serves both.
  if v_before is not distinct from p_value and v_texts_before is not distinct from p_texts then
    raise exception 'the value is in force already' using errcode = 'invalid_parameter_value', hint = 'unchanged', detail = 'value';
  end if;
  insert into gestion.setting_changes (setting, contract_id, value_before, value_after, texts_before, texts_after, requested_by, requested_at)
    values (p_setting, p_contract, v_before, p_value, v_texts_before, p_texts, v_actor, p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'admin', 'settingChangeRequested', 'setting', v_id::text,
            jsonb_build_object('setting', p_setting, 'contract_id', p_contract, 'company_id', v_company,
                               'before', case when p_setting = 'forbidden_objects' then v_texts_before else to_jsonb(v_before) end,
                               'after', case when p_setting = 'forbidden_objects' then p_texts else to_jsonb(p_value) end));
  return v_id;
end $$;

revoke execute on function gestion.request_setting_change(text, uuid, bigint, jsonb, timestamptz) from public;
grant execute on function gestion.request_setting_change(text, uuid, bigint, jsonb, timestamptz) to fastgo_app;

create or replace function gestion.approve_setting_change(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  c record;
  k record;
  v_company uuid;
  v_status text;
  v_now bigint;
  v_texts_now jsonb;
  v_at timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select s.setting, s.contract_id, s.value_before, s.value_after, s.texts_before, s.texts_after, s.requested_by, s.requested_at
    into c from gestion.setting_changes s where s.id = p_id;
  if not found then raise exception 'setting change not found' using errcode = 'no_data_found'; end if;
  -- CC3: before the state and before anything is written.
  if c.requested_by = v_actor then
    raise exception 'the person who asked cannot approve' using errcode = 'CN001', hint = 'requestedBySelf';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('setting:' || c.setting || ':' || coalesce(c.contract_id::text, ''), 0));
  if c.contract_id is not null then
    -- The lock of core.approve_contract: a contract that ends and a new ceiling cannot cross.
    select x.company_id into v_company from core.contracts x where x.id = c.contract_id;
    perform pg_advisory_xact_lock(hashtextextended('contract:' || v_company::text, 0));
  end if;
  select s.status into v_status from gestion.setting_changes s where s.id = p_id for update;
  if v_status <> 'pending' then raise exception 'the change is not pending' using errcode = '55000', hint = 'notPending'; end if;
  if c.contract_id is not null then
    select x.status, x.credit_limit_millimes into k from core.contracts x where x.id = c.contract_id for update;
    if k.status <> 'approved' then raise exception 'the contract is not approved' using errcode = '55000', hint = 'notApproved'; end if;
    v_now := k.credit_limit_millimes;
  elsif c.setting = 'forbidden_objects' then
    select s.forbidden_objects into v_texts_now from core.pricing_settings s;
  else
    execute format('select %I::bigint from core.pricing_settings', c.setting) into v_now;
  end if;
  -- Overtaken for good: another change was approved since the request, even if the value has come back since.
  if v_now is distinct from c.value_before or v_texts_now is distinct from c.texts_before or exists (
       select 1 from gestion.setting_changes s where s.setting = c.setting and s.contract_id is not distinct from c.contract_id
          and s.status = 'approved' and s.approved_at > c.requested_at) then
    raise exception 'the value in force has changed since the request' using errcode = '55000', hint = 'outdated';
  end if;
  if c.contract_id is not null then
    update core.contracts set credit_limit_millimes = c.value_after where id = c.contract_id;
  elsif c.setting = 'forbidden_objects' then
    update core.pricing_settings set forbidden_objects = c.texts_after;
  else
    -- The setting is one of setting_rule's (it was checked at the request, and the CHECK of the table holds it).
    execute format('update core.pricing_settings set %I = $1', c.setting) using c.value_after;
  end if;
  -- Strictly after the change before it: the history of one setting has one order (core.promised_at reads it). `greatest` ignores a NULL.
  select greatest(p_at, max(s.approved_at) + interval '1 microsecond') into v_at from gestion.setting_changes s
   where s.setting = c.setting and s.contract_id is not distinct from c.contract_id and s.status = 'approved';
  update gestion.setting_changes set status = 'approved', approved_by = v_actor, approved_at = v_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'settingChangeApproved', 'setting', p_id::text,
            jsonb_build_object('setting', c.setting, 'contract_id', c.contract_id, 'company_id', v_company,
                               'before', case when c.setting = 'forbidden_objects' then c.texts_before else to_jsonb(c.value_before) end,
                               'after', case when c.setting = 'forbidden_objects' then c.texts_after else to_jsonb(c.value_after) end));
  return p_id;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
