-- ZA4 (DR34, A33, R205, R208, R801, R802, R804): the price and claim values become settings, changed by request and approval (0086), and a
-- request can be refused or withdrawn.
--
-- * `quote_validity_minutes` (15 at first; it replaces the column `quote_validity_ms`), `weight_tolerance_flat_g` (500),
--   `weight_tolerance_flat_up_to_g` (5000), `weight_tolerance_percent` (10), `claim_report_delay_hours` (48), `claim_flat_cap_millimes`
--   (100000), `claim_reopen_days` (30), `claim_answer_hours` (48). The bounds are PROVISIONAL.
-- * What exists keeps its own values. A quote keeps its `expires_at`. The weight gap, the report delay and the flat cap are stamped on the
--   order at its creation; the reopening and answer times on the claim at its opening (a reopening does not stamp again). Nothing after that
--   reads the settings for them.
-- * Times of a claim count in hours (days * 24), so no time zone moves them.
-- * `refused` (management) and `withdrawn` (the admin who asked) are final and change no value.
--
-- Replaced functions, each from its latest body, changed only for this, each by its owner. The application writes none of the new columns.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_claim_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer, fastgo_order_writer and fastgo_claim_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values -------------------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column quote_validity_minutes integer not null default 15,
  add column weight_tolerance_flat_g integer not null default 500,
  add column weight_tolerance_flat_up_to_g integer not null default 5000,
  add column weight_tolerance_percent integer not null default 10,
  add column claim_report_delay_hours integer not null default 48,
  add column claim_flat_cap_millimes bigint not null default 100000,
  add column claim_reopen_days integer not null default 30,
  add column claim_answer_hours integer not null default 48;
update core.pricing_settings set quote_validity_minutes = quote_validity_ms / 60000;
alter table core.pricing_settings
  drop column quote_validity_ms,
  add constraint pricing_settings_quote_validity_minutes check (quote_validity_minutes between 5 and 1440),
  add constraint pricing_settings_weight_tolerance_flat_g check (weight_tolerance_flat_g between 0 and 5000),
  add constraint pricing_settings_weight_tolerance_flat_up_to_g check (weight_tolerance_flat_up_to_g between 0 and 999900),
  add constraint pricing_settings_weight_tolerance_percent check (weight_tolerance_percent between 0 and 100),
  add constraint pricing_settings_claim_report_delay_hours check (claim_report_delay_hours between 24 and 720),
  add constraint pricing_settings_claim_flat_cap_millimes check (claim_flat_cap_millimes between 0 and 100000000),
  add constraint pricing_settings_claim_reopen_days check (claim_reopen_days between 1 and 365),
  add constraint pricing_settings_claim_answer_hours check (claim_answer_hours between 1 and 720);

grant select (quote_validity_minutes, weight_tolerance_flat_g, weight_tolerance_flat_up_to_g, weight_tolerance_percent, claim_report_delay_hours, claim_flat_cap_millimes, claim_reopen_days, claim_answer_hours),
      update (quote_validity_minutes, weight_tolerance_flat_g, weight_tolerance_flat_up_to_g, weight_tolerance_percent, claim_report_delay_hours, claim_flat_cap_millimes, claim_reopen_days, claim_answer_hours)
  on core.pricing_settings to fastgo_invoice_writer;
-- the trigger that stamps a claim runs as the definer that inserts it
grant select (claim_reopen_days, claim_answer_hours) on core.pricing_settings to fastgo_claim_writer, fastgo_order_writer;

-- ---- they change by request and approval (0086) ---------------------------------------------------------------------------------------
-- 0192, line for line, with the new settings.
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
      ('quote_validity_minutes', 'minutes', false, 5, 1440),
      ('weight_tolerance_flat_g', 'grams', false, 0, 5000),
      ('weight_tolerance_flat_up_to_g', 'grams', false, 0, 999900),
      ('weight_tolerance_percent', 'percent', false, 0, 100),
      ('claim_report_delay_hours', 'hours', false, 24, 720),
      ('claim_flat_cap_millimes', 'millimes', false, 0, 100000000),
      ('claim_reopen_days', 'days', false, 1, 365),
      ('claim_answer_hours', 'hours', false, 1, 720),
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
  'quote_validity_minutes', 'weight_tolerance_flat_g', 'weight_tolerance_flat_up_to_g', 'weight_tolerance_percent', 'claim_report_delay_hours', 'claim_flat_cap_millimes', 'claim_reopen_days', 'claim_answer_hours',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

-- ---- refused and withdrawn -------------------------------------------------------------------------------------------------------------
alter table gestion.setting_changes
  add column closed_by uuid references core.accounts (id),
  add column closed_at timestamptz,
  drop constraint setting_changes_status,
  add constraint setting_changes_status check (status in ('pending', 'approved', 'refused', 'withdrawn')),
  -- RV-23: every nullable column is tested with IS NULL on purpose.
  add constraint setting_changes_closing check ((closed_by is not null) = (status in ('refused', 'withdrawn'))
    and (closed_at is not null) = (status in ('refused', 'withdrawn'))),
  add constraint setting_changes_own_withdrawal check (status <> 'withdrawn' or closed_by is not distinct from requested_by);
grant update (closed_by, closed_at) on gestion.setting_changes to fastgo_invoice_writer;

create or replace function gestion.setting_changes_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'DR34: a setting change is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'pending' or new.approved_by is not null or new.approved_at is not null
       or new.closed_by is not null or new.closed_at is not null then
      raise exception 'DR34: a setting change is born pending' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.setting, new.contract_id, new.value_before, new.value_after, new.texts_before, new.texts_after, new.requested_by, new.requested_at)
     is distinct from
     (old.id, old.setting, old.contract_id, old.value_before, old.value_after, old.texts_before, old.texts_after, old.requested_by, old.requested_at)
     or old.status <> 'pending' or new.status not in ('approved', 'refused', 'withdrawn') then
    raise exception 'DR34: a setting change only goes from pending to approved, refused or withdrawn' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- The locks of the approval (0162), so of an approval and a refusal at the same moment exactly one wins.
create function gestion.refuse_setting_change(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  c record;
  v_company uuid;
  v_status text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select s.setting, s.contract_id, s.value_before, s.value_after, s.texts_before, s.texts_after, s.requested_by
    into c from gestion.setting_changes s where s.id = p_id;
  if not found then raise exception 'setting change not found' using errcode = 'no_data_found'; end if;
  perform pg_advisory_xact_lock(hashtextextended('setting:' || c.setting || ':' || coalesce(c.contract_id::text, ''), 0));
  if c.contract_id is not null then
    -- The lock of core.approve_contract: a contract that ends and a new ceiling cannot cross.
    select x.company_id into v_company from core.contracts x where x.id = c.contract_id;
    perform pg_advisory_xact_lock(hashtextextended('contract:' || v_company::text, 0));
  end if;
  select s.status into v_status from gestion.setting_changes s where s.id = p_id for update;
  if v_status <> 'pending' then raise exception 'the change is not pending' using errcode = '55000', hint = 'notPending'; end if;
  update gestion.setting_changes set status = 'refused', closed_by = v_actor, closed_at = p_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'settingChangeRefused', 'setting', p_id::text,
            jsonb_build_object('setting', c.setting, 'contract_id', c.contract_id, 'company_id', v_company,
                               'before', case when c.setting = 'forbidden_objects' then c.texts_before else to_jsonb(c.value_before) end,
                               'after', case when c.setting = 'forbidden_objects' then c.texts_after else to_jsonb(c.value_after) end));
  return p_id;
end $$;
revoke execute on function gestion.refuse_setting_change(uuid, timestamptz) from public;
grant execute on function gestion.refuse_setting_change(uuid, timestamptz) to fastgo_app;

create function gestion.withdraw_setting_change(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  c record;
  v_company uuid;
  v_status text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('admin');
  select s.setting, s.contract_id, s.value_before, s.value_after, s.texts_before, s.texts_after, s.requested_by
    into c from gestion.setting_changes s where s.id = p_id;
  if not found then raise exception 'setting change not found' using errcode = 'no_data_found'; end if;
  if c.requested_by is distinct from v_actor then
    raise exception 'forbidden: only the person who asked withdraws' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('setting:' || c.setting || ':' || coalesce(c.contract_id::text, ''), 0));
  if c.contract_id is not null then
    -- The lock of core.approve_contract: a contract that ends and a new ceiling cannot cross.
    select x.company_id into v_company from core.contracts x where x.id = c.contract_id;
    perform pg_advisory_xact_lock(hashtextextended('contract:' || v_company::text, 0));
  end if;
  select s.status into v_status from gestion.setting_changes s where s.id = p_id for update;
  if v_status <> 'pending' then raise exception 'the change is not pending' using errcode = '55000', hint = 'notPending'; end if;
  update gestion.setting_changes set status = 'withdrawn', closed_by = v_actor, closed_at = p_at where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'admin', 'settingChangeWithdrawn', 'setting', p_id::text,
            jsonb_build_object('setting', c.setting, 'contract_id', c.contract_id, 'company_id', v_company,
                               'before', case when c.setting = 'forbidden_objects' then c.texts_before else to_jsonb(c.value_before) end,
                               'after', case when c.setting = 'forbidden_objects' then c.texts_after else to_jsonb(c.value_after) end));
  return p_id;
end $$;
revoke execute on function gestion.withdraw_setting_change(uuid, timestamptz) from public;
grant execute on function gestion.withdraw_setting_change(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- what an order keeps ---------------------------------------------------------------------------------------------------------------
-- The defaults fill the orders that exist (today's values), then go: the trigger writes every new one.
alter table core.orders
  add column weight_tolerance_flat_g integer not null default 500 constraint orders_weight_tolerance_flat_g check (weight_tolerance_flat_g >= 0),
  add column weight_tolerance_flat_up_to_g integer not null default 5000 constraint orders_weight_tolerance_flat_up_to_g check (weight_tolerance_flat_up_to_g >= 0),
  add column weight_tolerance_percent integer not null default 10 constraint orders_weight_tolerance_percent check (weight_tolerance_percent >= 0),
  add column claim_report_delay_hours integer not null default 48 constraint orders_claim_report_delay_hours check (claim_report_delay_hours >= 1),
  add column claim_flat_cap_millimes bigint not null default 100000 constraint orders_claim_flat_cap_millimes check (claim_flat_cap_millimes >= 0);
alter table core.orders
  alter column weight_tolerance_flat_g drop default,
  alter column weight_tolerance_flat_up_to_g drop default,
  alter column weight_tolerance_percent drop default,
  alter column claim_report_delay_hours drop default,
  alter column claim_flat_cap_millimes drop default;
grant select (weight_tolerance_flat_g, weight_tolerance_flat_up_to_g, weight_tolerance_percent, claim_report_delay_hours, claim_flat_cap_millimes)
  on core.orders to fastgo_readonly;
grant select (claim_report_delay_hours) on core.orders to fastgo_order_writer;
grant select (claim_flat_cap_millimes) on core.orders to fastgo_invoice_writer;

-- 0192's, with the values of ZA4.
create or replace function core.orders_fees() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  select s.delivery_attempts_max, s.recipient_answer_hours, s.depot_keeping_hours,
         s.weight_tolerance_flat_g, s.weight_tolerance_flat_up_to_g, s.weight_tolerance_percent, s.claim_report_delay_hours, s.claim_flat_cap_millimes
    into new.delivery_attempts_max, new.recipient_answer_hours, new.depot_keeping_hours,
         new.weight_tolerance_flat_g, new.weight_tolerance_flat_up_to_g, new.weight_tolerance_percent, new.claim_report_delay_hours, new.claim_flat_cap_millimes
    from core.pricing_settings s;
  if new.quote_id is null then
    select s.retry_fee_millimes, s.return_fee_millimes, s.travel_fee_millimes, s.code_value_threshold_millimes
      into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes, new.code_value_threshold_millimes
      from core.pricing_settings s;
  else
    select q.retry_fee_millimes, q.return_fee_millimes, q.travel_fee_millimes, q.code_value_threshold_millimes
      into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes, new.code_value_threshold_millimes
      from core.quotes q where q.id = new.quote_id;
    if not found then
      raise exception 'the order''s quote does not exist' using errcode = 'foreign_key_violation';
    end if;
  end if;
  return new;
end $$;

-- ---- what a claim keeps ----------------------------------------------------------------------------------------------------------------
alter table core.tickets
  add column claim_reopen_days integer not null default 30 constraint tickets_claim_reopen_days check (claim_reopen_days >= 1),
  add column claim_answer_hours integer not null default 48 constraint tickets_claim_answer_hours check (claim_answer_hours >= 1);
alter table core.tickets
  alter column claim_reopen_days drop default,
  alter column claim_answer_hours drop default;
grant select (claim_reopen_days, claim_answer_hours) on core.tickets to fastgo_app, fastgo_claim_writer, fastgo_order_writer;
grant select (claim_reopen_days) on core.tickets to fastgo_invoice_writer;

-- A claim and a contact request take the times in force when they are opened, whoever inserts them.
create function core.tickets_claim_terms() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  select s.claim_reopen_days, s.claim_answer_hours into new.claim_reopen_days, new.claim_answer_hours from core.pricing_settings s;
  return new;
end $$;
revoke execute on function core.tickets_claim_terms() from public;
create trigger tickets_claim_terms before insert on core.tickets for each row execute function core.tickets_claim_terms();

-- ---- the claims of customers (fastgo_claim_writer) --------------------------------------------------------------------------------------
grant create on schema core to fastgo_claim_writer;
select set_config('role', 'fastgo_claim_writer', true);
-- 0110's
create or replace function core.reply_claim(p_ref text, p_body text, p_at timestamptz, p_files uuid[] default null,
                                 out o_outcome text, out o_message uuid, out o_created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_first timestamptz;
  v_days integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_first_closed_at into v_ticket, v_status, v_first from core.claim_for_update(p_ref, v_role) c;
  if v_status = 'resolved' then
    select t.claim_reopen_days into v_days from core.tickets t where t.id = v_ticket;
    o_outcome := case when p_at >= v_first + make_interval(hours => v_days * 24) then 'archived' else 'resolved' end;
    return;
  end if;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at)
  values (v_ticket, core.app_user_id(), p_body, 'client', p_at)
  returning id, created_at into o_message, o_created_at;
  perform core.attach_claim_files(v_ticket, o_message, p_files, p_at);
  -- A second message before any answer does not push the deadline back.
  update core.tickets set status = 'open', updated_at = greatest(updated_at, p_at), waiting_since = coalesce(waiting_since, p_at)
   where id = v_ticket;
  o_outcome := 'replied';
end $$;

-- 0088's
create or replace function core.reopen_claim(p_ref text, p_at timestamptz, out o_outcome text, out o_previous_closed_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_closed timestamptz;
  v_first timestamptz;
  v_days integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_closed_at, c.o_first_closed_at into v_ticket, v_status, v_closed, v_first
    from core.claim_for_update(p_ref, v_role) c;
  if v_status <> 'resolved' then o_outcome := 'notClosed'; return; end if;
  select t.claim_reopen_days into v_days from core.tickets t where t.id = v_ticket;
  if p_at >= v_first + make_interval(hours => v_days * 24) then o_outcome := 'archived'; return; end if;
  update core.tickets set status = 'open', closed_at = null, updated_at = greatest(updated_at, p_at), waiting_since = p_at where id = v_ticket;
  o_previous_closed_at := v_closed;
  o_outcome := 'reopened';
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_claim_writer;

-- ---- the claims of staff and the worker (fastgo_order_writer) ----------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
-- 0088's: the lock also gives the reopening time
create or replace function core.claim_staff_lock(p_ref text) returns core.tickets
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_ticket core.tickets;
begin
  perform core.dispatch_actor(core.claim_handlers());
  select t.id, t.order_id, t.category, t.status, t.closed_at, t.first_closed_at, t.updated_at, t.priority, t.assignee_id, t.waiting_since, t.ref,
         t.claim_reopen_days
    into v_ticket.id, v_ticket.order_id, v_ticket.category, v_ticket.status, v_ticket.closed_at, v_ticket.first_closed_at, v_ticket.updated_at,
         v_ticket.priority, v_ticket.assignee_id, v_ticket.waiting_since, v_ticket.ref,
         v_ticket.claim_reopen_days
    from core.tickets t where t.ref = p_ref for update;
  if not found then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
  if v_ticket.assignee_id <> core.app_user_id()
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'agent') then
    raise exception 'forbidden: a colleague has this claim' using errcode = 'insufficient_privilege';
  end if;
  return v_ticket;
end $$;

-- 0110's
create or replace function core.reply_claim_staff(p_ref text, p_body text, p_internal boolean, p_awaits_client boolean, p_at timestamptz, p_files uuid[] default null,
                                       out o_outcome text, out o_message uuid, out o_created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_t core.tickets := core.claim_staff_lock(p_ref);
begin
  if v_t.status = 'resolved' and p_at >= v_t.first_closed_at + make_interval(hours => v_t.claim_reopen_days * 24) then o_outcome := 'archived'; return; end if;
  if not p_internal then
    if v_t.category = 'contact' then o_outcome := 'noClientChannel'; return; end if;
    if v_t.status = 'resolved' then o_outcome := 'resolved'; return; end if;
  end if;
  insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
    values (v_t.id, core.app_user_id(), p_body, p_internal, 'staff', p_at)
    returning id, created_at into o_message, o_created_at;
  perform core.attach_claim_files(v_t.id, o_message, p_files, p_at);
  if not p_internal then
    update core.tickets set status = case when p_awaits_client then 'to_complete' else 'open' end, waiting_since = null,
           updated_at = greatest(updated_at, p_at) where id = v_t.id;
  end if;
  o_outcome := 'replied';
end $$;

-- 0088's
create or replace function core.update_claim_staff(p_ref text, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_t core.tickets := core.claim_staff_lock(p_ref);
  v_assignee uuid := (p_changes ->> 'assignee_id')::uuid;
  v_old jsonb;
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_key text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor;
  if v_t.status = 'resolved' and p_at >= v_t.first_closed_at + make_interval(hours => v_t.claim_reopen_days * 24) then
    raise exception 'archived' using errcode = 'object_not_in_prerequisite_state', hint = 'archived';
  end if;
  v_old := jsonb_build_object('priority', v_t.priority, 'category', v_t.category, 'assignee_id', v_t.assignee_id,
    'state', case when v_t.status = 'resolved' then 'resolved' else 'open' end);
  for v_key in select jsonb_object_keys(p_changes) loop
    if p_changes -> v_key is distinct from v_old -> v_key then
      v_before := v_before || jsonb_build_object(v_key, v_old -> v_key);
      v_after := v_after || jsonb_build_object(v_key, p_changes -> v_key);
    end if;
  end loop;
  if v_after ? 'category' and (v_t.category = 'contact' or v_after ->> 'category' = 'contact') then
    raise exception 'contact category' using errcode = 'object_not_in_prerequisite_state', hint = 'contactCategory';
  end if;
  if v_after ? 'assignee_id' and v_assignee is not null then
    if v_role = 'agent' and v_assignee <> v_actor then
      raise exception 'forbidden: an agent takes a claim only for themself' using errcode = 'insufficient_privilege';
    end if;
    if not exists (select 1 from core.accounts a where a.id = v_assignee and a.status = 'active' and a.role = any (core.claim_handlers())) then
      raise exception 'assignee' using errcode = 'object_not_in_prerequisite_state', hint = 'assigneeInvalid';
    end if;
  end if;
  if v_after <> '{}'::jsonb then
    update core.tickets set
        priority = coalesce(v_after ->> 'priority', priority),
        category = coalesce(v_after ->> 'category', category),
        assignee_id = case when v_after ? 'assignee_id' then v_assignee else assignee_id end,
        status = case v_after ->> 'state' when 'resolved' then 'resolved' when 'open' then 'open' else status end,
        closed_at = case v_after ->> 'state' when 'resolved' then greatest(p_at, created_at, first_closed_at) when 'open' then null else closed_at end,
        waiting_since = case v_after ->> 'state' when 'open' then p_at else waiting_since end,
        updated_at = case when v_after ? 'state' or v_after ? 'category' then greatest(updated_at, p_at) else updated_at end
      where id = v_t.id;
    if v_after ->> 'state' = 'open' then v_before := v_before || jsonb_build_object('closed_at', v_t.closed_at); end if;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'claim.updated', 'ticket', p_ref, jsonb_build_object('before', v_before, 'after', v_after));
  end if;
  return core.claim_staff_view(p_ref, p_at);
end $$;

-- 0128's
create or replace function core.claim_staff_view(p_ref text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.claim_reader();
  v_handles boolean := v_role = any (core.claim_handlers());
  v_out jsonb;
begin
  select jsonb_build_object(
      'ref', t.ref, 'category', t.category,
      'claim_reopen_days', t.claim_reopen_days, 'claim_answer_hours', t.claim_answer_hours,
      'report_delay_hours', case when t.category <> 'contact' then o.claim_report_delay_hours end, 'priority', t.priority, 'status', t.status,
      'assignee', case when t.assignee_id is not null then jsonb_build_object('id', t.assignee_id, 'name', s.full_name) end,
      'waiting_since', t.waiting_since, 'first_closed_at', t.first_closed_at,
      'created_at', t.created_at, 'updated_at', t.updated_at,
      -- R801. `loss_validated_at` is not in the answer: the API reads it to compute `report_due_at`, then drops it.
      'found_on', t.found_on, 'found_time', to_char(t.found_time, 'HH24:MI'), 'late_reason', t.late_reason,
      'loss_validated_at', (select max(d.validated_at) from core.loss_declarations d where d.order_id = o.id),
      'can_act', v_handles
        and (v_role <> 'agent' or t.assignee_id is null or t.assignee_id = core.app_user_id())
        and (t.status <> 'resolved' or t.first_closed_at > p_at - make_interval(hours => t.claim_reopen_days * 24)),
      'customer', case when t.category <> 'contact' then jsonb_build_object(
          'name', core.claim_customer_name(t.id),
          'phone', case when v_handles then a.phone_e164 end,
          'locale', coalesce(a.locale, 'fr')) end,
      'order', case when o.id is not null then jsonb_build_object(
          'id', o.id, 'code', o.tracking_number, 'status', o.status, 'declared_value_millimes', o.declared_value_millimes,
          'delivered_at', (select max(e.occurred_at) from core.status_events e
                            where e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'delivered'),
          'driver_name', (select d.full_name from core.missions m join core.accounts d on d.id = m.driver_id
                           where m.order_id = o.id and m.status in ('accepted', 'arrived', 'finished')
                             and m.end_reason is distinct from 'withdrawn' and m.end_reason is distinct from 'driverRemoved'
                           order by m.created_at desc, m.id desc limit 1)) end,
      'contact', (select jsonb_build_object('request_type', c.request_type, 'name', c.name, 'phone', c.phone_e164, 'email', c.email,
                         'tracking_code', c.tracking_code,
                         -- GH-413: the form's own file is the one with no message (a note may carry files too).
                         'has_file', exists (select 1 from core.ticket_files f where f.ticket_id = t.id and f.message_id is null),
                         'file', (select jsonb_build_object('id', x.id, 'name', core.claim_file_name(t.ref, x.mime_type),
                                                            'content_type', x.mime_type, 'size_bytes', x.size_bytes,
                                                            'state', core.claim_file_state(x.scanned_at, x.refused_at))
                                    from core.ticket_files f join core.files x on x.id = f.file_id
                                   where f.ticket_id = t.id and f.message_id is null limit 1))
                    from core.ticket_contacts c where c.ticket_id = t.id),
      'messages', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', m.id, 'author', m.author_kind,
                         'author_name', case when m.author_kind = 'contact' then core.claim_customer_name(t.id) else w.full_name end,
                         'internal', m.is_internal, 'body', m.body, 'created_at', m.created_at,
                         'attachments', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.file_name,
                                                  'content_type', x.mime_type, 'size_bytes', x.size_bytes) order by f.position), '[]'::jsonb)
                                           from core.ticket_files f join core.files x on x.id = f.file_id
                                          where f.message_id = m.id)) order by m.created_at, m.id), '[]'::jsonb)
                     from core.ticket_messages m left join core.accounts w on w.id = m.author_id
                    where m.ticket_id = t.id)) into v_out
    from core.tickets t
    left join core.orders o on o.id = t.order_id
    left join core.accounts s on s.id = t.assignee_id
    left join core.accounts a on a.id = core.claim_customer(t.id)
   where t.ref = p_ref and (v_handles or t.category <> 'contact');
  if v_out is null then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
  return v_out;
end $$;

-- 0183's: the answer due and the archive are each claim's own
create or replace function core.claim_queue(p_view text, p_category text, p_priority text, p_due_before timestamptz, p_after jsonb, p_limit integer,
                                 p_at timestamptz, p_record uuid default null) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.claim_reader();
  v_actor uuid := core.app_user_id();
  v_contact boolean := v_role = any (core.claim_handlers());
  v_open boolean := p_view in ('open', 'mine', 'due_soon');
  v_items jsonb;
  v_counts jsonb;
begin
  select jsonb_build_object(
      'open', count(*) filter (where t.status <> 'resolved'),
      'mine', count(*) filter (where t.status <> 'resolved' and t.assignee_id = v_actor),
      'due_soon', count(*) filter (where t.waiting_since + make_interval(hours => t.claim_answer_hours) <= p_due_before),
      'resolved', count(*) filter (where t.status = 'resolved' and t.first_closed_at > p_at - make_interval(hours => t.claim_reopen_days * 24))) into v_counts
    from core.tickets t
   where (v_contact or t.category <> 'contact')
     and (t.status <> 'resolved' or t.first_closed_at > p_at - make_interval(hours => t.claim_reopen_days * 24))
     and (p_record is null or exists (select 1 from core.orders o
                                       where o.id = t.order_id and (o.owner_account_id = p_record or o.owner_company_id = p_record)));

  with found as (
    select t.id, t.ref, t.category, t.priority, t.status, t.order_id, t.assignee_id, t.waiting_since, t.closed_at, t.first_closed_at,
           t.claim_reopen_days, t.claim_answer_hours, t.created_at, t.updated_at, r.rank, r.at, substr(t.ref, 3)::bigint as n
      from core.tickets t
      cross join lateral (select
        case when v_open then case t.priority when 'critical' then 0 when 'high' then 1 else 2 end else 0 end as rank,
        case when v_open then coalesce(t.waiting_since + make_interval(hours => t.claim_answer_hours), 'infinity') else t.closed_at end as at) r
     where (v_contact or t.category <> 'contact')
       and (p_category is null or t.category = p_category)
       and (p_priority is null or t.priority = p_priority)
       and (p_record is null or exists (select 1 from core.orders o
                                         where o.id = t.order_id and (o.owner_account_id = p_record or o.owner_company_id = p_record)))
       and case p_view
             when 'open' then t.status <> 'resolved'
             when 'mine' then t.status <> 'resolved' and t.assignee_id = v_actor
             when 'due_soon' then t.waiting_since + make_interval(hours => t.claim_answer_hours) <= p_due_before
             when 'resolved' then t.status = 'resolved' and t.first_closed_at > p_at - make_interval(hours => t.claim_reopen_days * 24)
             when 'archived' then t.status = 'resolved' and t.first_closed_at <= p_at - make_interval(hours => t.claim_reopen_days * 24)
             else false end
       and (p_after is null or case when v_open
             then (r.rank, r.at, substr(t.ref, 3)::bigint) > ((p_after ->> 0)::int, (p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint)
             else (r.at, substr(t.ref, 3)::bigint) < ((p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint) end)
     order by r.rank, case when v_open then r.at end, case when not v_open then r.at end desc,
              case when v_open then substr(t.ref, 3)::bigint end, case when not v_open then substr(t.ref, 3)::bigint end desc
     limit p_limit + 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'ref', f.ref, 'category', f.category, 'priority', f.priority, 'status', f.status,
      'customer_name', core.claim_customer_name(f.id),
      'order_code', o.tracking_number, 'declared_value_millimes', o.declared_value_millimes,
      'assignee', case when f.assignee_id is not null then jsonb_build_object('id', f.assignee_id, 'name', s.full_name) end,
      'waiting_since', f.waiting_since, 'first_closed_at', f.first_closed_at,
      'claim_reopen_days', f.claim_reopen_days, 'claim_answer_hours', f.claim_answer_hours,
      'created_at', f.created_at, 'updated_at', f.updated_at,
      'key', jsonb_build_array(f.rank, f.at::text, f.n))
      order by f.rank, case when v_open then f.at end, case when not v_open then f.at end desc,
               case when v_open then f.n end, case when not v_open then f.n end desc), '[]'::jsonb) into v_items
    from found f
    left join core.orders o on o.id = f.order_id
    left join core.accounts s on s.id = f.assignee_id;
  return jsonb_build_object('items', v_items, 'counts', v_counts);
end $$;

-- 0128's, with the order's report delay
drop function core.claim_report_facts(text);
create function core.claim_report_facts(p_order_code text)
  returns table (o_ordered_at timestamptz, o_picked_up_at timestamptz, o_delivered_at timestamptz, o_loss_validated_at timestamptz, o_report_delay_hours integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  return query
    select o.created_at,
           (select min(e.occurred_at) from core.status_events e
             where e.order_id = o.id and ((e.subject_type = 'order' and e.to_status = 'picked_up')
                                       or (e.subject_type = 'parcel' and e.to_status = 'taken'))),
           (select max(e.occurred_at) from core.status_events e
             where e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'delivered'),
           (select max(d.validated_at) from core.loss_declarations d where d.order_id = o.id),
           o.claim_report_delay_hours
      from core.orders o
     where o.tracking_number = p_order_code
       and case
             when v_role = 'individual' then o.owner_account_id = v_actor
             when v_role = 'merchant' then o.owner_company_id = core.app_company_id() and exists (
               select 1 from core.company_members c
                where c.account_id = v_actor and c.company_id = o.owner_company_id and c.removed_at is null)
             else v_role = any (core.claim_handlers()) end;
end $$;
revoke execute on function core.claim_report_facts(text) from public;
grant execute on function core.claim_report_facts(text) to fastgo_app;

-- 0137's, with each claim's own hours
drop function core.run_claim_answer_alerts(timestamptz, integer);
create function core.run_claim_answer_alerts(p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  v_ref text;
  v_key text;
  r record;
begin
  if p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select t.id from core.tickets t
            where t.status = 'open' and t.category <> 'contact' and t.waiting_since <= p_at - make_interval(hours => t.claim_answer_hours)
              and not exists (select 1 from gestion.staff_alerts a
                               where a.dedupe_key = 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint)
            order by t.waiting_since, t.id loop
   begin
    -- the row as it is once locked: answered since the list was read, it matches no more
    select t.ref, 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint into v_ref, v_key
      from core.tickets t
     where t.id = r.id and t.category <> 'contact' and t.waiting_since <= p_at - make_interval(hours => t.claim_answer_hours)
       for share skip locked;
    continue when not found;
    if gestion.claim_alert(r.id, v_ref, v_key, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this claim only: tried again by the next pass
   end;
  end loop;

  update gestion.staff_alerts set handled_at = p_at
   where handled_at is null and kind = 'claimAnswerLate' and entity = 'ticket'
     and entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -- as 0113: any other reference is left alone
     and not exists (
       select 1 from core.tickets t
        where t.id = entity_id::uuid and t.category <> 'contact' and t.waiting_since is not null
          and dedupe_key = 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint);
  get diagnostics v_closed = row_count;
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_claim_answer_alerts(timestamptz) from public;
grant execute on function core.run_claim_answer_alerts(timestamptz) to fastgo_worker;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the compensation (fastgo_invoice_writer): the cap of the order -----------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);
drop function gestion.claim_credit(text, bigint);
drop function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint, text, timestamptz);
drop function gestion.claim_cap(uuid, bigint);

-- 0091's
create function gestion.claim_cap(p_order uuid, out o_cap bigint, out o_left bigint)
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select c.cap, greatest(c.cap - coalesce((select sum(n.total_millimes) from core.tickets t join gestion.credit_notes n on n.ticket_id = t.id
                                            where t.order_id = p_order), 0), 0)::bigint
    from (select coalesce(o.declared_value_millimes, o.claim_flat_cap_millimes) as cap from core.orders o where o.id = p_order) c
$$;

-- 0100's
create function gestion.propose_credit_note(p_invoice uuid, p_total bigint, p_reason text, p_at timestamptz,
                                            p_ticket text default null,
                                            p_scope text default null, p_scope_expires timestamptz default null) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_invoice bigint;
  v_taken bigint;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_ticket uuid;
  v_order uuid;
  v_status text;
  v_closed timestamptz;
  v_days integer;
  v_id uuid;
  k record;
begin
  if p_at is null or p_total is null or p_total < 1 then
    raise exception 'invalid credit note' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  v_actor := gestion.credit_note_actor('customer_service');
  select i.total_millimes into v_invoice from gestion.invoices i where i.id = p_invoice and core.staff_reads_finance();
  if not found then raise exception 'invoice not found' using errcode = 'no_data_found'; end if;
  if v_reason = '' then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('credit_note:' || p_invoice::text, 0));
  -- R202: the scope of the call, read under the invoice's lock and before any rule on the claim or the amount left: the same proposal again
  -- writes nothing, whatever became of the draft since.
  if p_scope is not null then
    if p_scope_expires is null then raise exception 'p_scope_expires is required' using errcode = 'invalid_parameter_value'; end if;
    select e.expires_at, c.id, c.invoice_id, c.total_millimes, c.reason, c.proposed_by,
           (select t.ref from core.tickets t where t.id = c.ticket_id) as ticket_ref into k
      from gestion.entry_keys e left join gestion.credit_notes c on c.id = e.credit_note_id where e.scope = p_scope;
    if found then
      if k.expires_at > p_at then
        if (k.invoice_id, k.total_millimes, k.reason, k.proposed_by) is distinct from (p_invoice, p_total, v_reason, v_actor)
           or k.ticket_ref is distinct from p_ticket then
          raise exception 'the key was used for another entry' using errcode = 'invalid_parameter_value', hint = 'keyReused';
        end if;
        return k.id;
      end if;
      delete from gestion.entry_keys e where e.scope = p_scope;
    end if;
  end if;
  if p_ticket is not null then
    select t.id, t.order_id, t.status, t.first_closed_at, t.claim_reopen_days
      into v_ticket, v_order, v_status, v_closed, v_days
      from core.tickets t where t.ref = p_ticket and t.category <> 'contact' and t.order_id is not null;
    if not found then
      raise exception 'unknown claim' using errcode = 'invalid_parameter_value', hint = 'ticketInvalid';
    end if;
    if v_status = 'resolved' and p_at >= v_closed + make_interval(hours => v_days * 24) then
      raise exception 'the claim is archived' using errcode = 'CN002', hint = 'archived';
    end if;
    if not exists (select 1 from gestion.invoice_lines l where l.invoice_id = p_invoice and l.order_id = v_order) then
      raise exception 'the invoice does not bill the order of the claim' using errcode = 'invalid_parameter_value', hint = 'invoiceNotOfOrder';
    end if;
  end if;
  -- Always the invoice first, then the order: two proposals from two claims, on two invoices, still see each other.
  if v_ticket is not null then
    perform pg_advisory_xact_lock(hashtextextended('claim_credit:' || v_order::text, 0));
  end if;
  select coalesce(sum(c.total_millimes), 0) into v_taken from gestion.credit_notes c where c.invoice_id = p_invoice;
  if p_total > v_invoice - v_taken then
    raise exception 'more than what is left on the invoice' using errcode = 'invalid_parameter_value', hint = 'exceedsInvoice';
  end if;
  if v_ticket is not null and p_total > (select c.o_left from gestion.claim_cap(v_order) c) then
    raise exception 'more than the claims of the order may get' using errcode = 'invalid_parameter_value', hint = 'exceedsClaimCap';
  end if;
  insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, ticket_id)
    values (p_invoice, p_total, v_reason, v_actor, p_at, v_ticket) returning id into v_id;
  if p_scope is not null then
    insert into gestion.entry_keys (scope, credit_note_id, expires_at) values (p_scope, v_id, p_scope_expires);
  end if;
  return v_id;
end $$;

-- 0091's
create function gestion.claim_credit(p_ref text) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_ticket uuid;
  v_order uuid;
begin
  -- RV-19: the stored role, the five readers of DR25.
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'customer_service', 'accountant', 'admin')) then
    return null;
  end if;
  select t.id, t.order_id into v_ticket, v_order from core.tickets t where t.ref = p_ref and t.category <> 'contact' and t.order_id is not null;
  if not found then return null; end if;
  return (select jsonb_build_object(
      'cap_millimes', c.o_cap,
      'left_millimes', c.o_left,
      'invoices', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'number', i.number,
                       'creditable_millimes', greatest(i.total_millimes - coalesce((select sum(n.total_millimes) from gestion.credit_notes n
                                                                                      where n.invoice_id = i.id), 0), 0))
                     order by i.issued_at, i.number), '[]'::jsonb)
                     from gestion.invoices i
                    where i.id in (select l.invoice_id from gestion.invoice_lines l where l.order_id = v_order)),
      'credit_notes', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'status', n.status, 'number', n.number, 'invoice_id', n.invoice_id,
                           'invoice_number', i.number, 'total_millimes', n.total_millimes, 'proposed_at', n.proposed_at)
                         order by n.proposed_at, n.id), '[]'::jsonb)
                         from gestion.credit_notes n join gestion.invoices i on i.id = n.invoice_id where n.ticket_id = v_ticket))
    from gestion.claim_cap(v_order) c);
end $$;

revoke execute on function gestion.claim_cap(uuid) from public;
revoke execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, text, timestamptz) from public;
revoke execute on function gestion.claim_credit(text) from public;
grant execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, text, timestamptz) to fastgo_app;
grant execute on function gestion.claim_credit(text) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
