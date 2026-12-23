-- RA6 (R209, BO-05, issue #106): the order of a late payer, or of a customer whose orders are refused, waits for an agent. Numbered 0112:
-- 0110 and 0111 are taken by other pull requests.
--
-- * Late payment is `core.customer_overdue` (0095), the one definition of "avec impayé": the company of the order, else its account.
-- * Refusals: the distinct orders of the same owner with a delivery refused by the recipient (`delivery_failed`, `recipientRefused`) in the
--   window that ends at p_at. A refusal at pickup does not count.
-- * The two settings change by request and approval (ADM3). PROVISIONAL: the cahier gives no number (issue #106).
-- * The API decides (packages/domain, `holdReasonsOf`); the definers only read the facts, check the caller and set the column.
--
-- Time comes from p_at only, the API's clock (RV-08). RV-23: NULLs are handled on purpose.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values -------------------------------------------------------------------------------------------------------------------------
-- PROVISIONAL (issue #106): 3 refused orders in 30 days. A NULL count turns the refusal check off; the window is never NULL.
alter table core.pricing_settings
  add column auto_confirm_refusals_count integer default 3,
  add column auto_confirm_refusals_days integer not null default 30,
  add constraint pricing_settings_auto_confirm_refusals_count check (auto_confirm_refusals_count between 1 and 1000),
  add constraint pricing_settings_auto_confirm_refusals_days check (auto_confirm_refusals_days between 1 and 365);

-- ---- they change by request and approval (0086) ---------------------------------------------------------------------------------------
-- 0107's rule and CHECK with the two values.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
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
  'auto_confirm_refusals_count', 'auto_confirm_refusals_days',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (auto_confirm_refusals_count, auto_confirm_refusals_days),
      update (auto_confirm_refusals_count, auto_confirm_refusals_days) on core.pricing_settings to fastgo_invoice_writer;

-- ---- what the order keeps ---------------------------------------------------------------------------------------------------------------
-- Why the system left it to an agent, as found at its creation. A NULL element is refused too (`<@` matches no NULL).
alter table core.orders add column hold_reasons text[] not null default '{}'
  constraint orders_hold_reasons check (hold_reasons <@ array['latePayment', 'repeatedRefusals']::text[]);
grant select (hold_reasons) on core.orders to fastgo_readonly;

create index status_events_recipient_refused on core.status_events (order_id, occurred_at)
  where to_status = 'delivery_failed' and reason_code = 'recipientRefused';

-- ---- the facts --------------------------------------------------------------------------------------------------------------------------
-- Owned by fastgo_invoice_writer, which runs customer_overdue and reads these columns already. For the creator of the order only.
create function core.order_risk(p_order uuid, p_at timestamptz) returns table (late_payment boolean, refusals integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_account uuid;
  v_company uuid;
  v_days integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  perform core.assert_order_actor(p_order, 'creator');
  select o.owner_account_id, o.owner_company_id into v_account, v_company from core.orders o where o.id = p_order;
  select s.auto_confirm_refusals_days into v_days from core.pricing_settings s;
  -- customer_overdue answers false, never NULL (two `exists`, or their `and`).
  late_payment := case when v_company is not null then core.customer_overdue('merchant', v_company, p_at)
                       else core.customer_overdue('individual', v_account, p_at) end;
  -- One of the two owners is NULL: `=` with NULL matches nothing, which is what is wanted for the unused branch.
  select count(distinct e.order_id)::integer into refusals
    from core.orders o join core.status_events e on e.order_id = o.id
   where case when v_company is not null then o.owner_company_id = v_company else o.owner_account_id = v_account end
     and e.to_status = 'delivery_failed' and e.reason_code = 'recipientRefused'
     and e.occurred_at >= p_at - make_interval(days => v_days) and e.occurred_at <= p_at;
  return next;
end $$;

-- Owned by fastgo_order_writer, as core.auto_confirm_order (0012): it checks the caller and the state, and writes what the API decided.
create function core.hold_order(p_order uuid, p_reasons text[]) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
begin
  if p_reasons is null then raise exception 'p_reasons is required' using errcode = 'null_value_not_allowed'; end if;
  perform core.assert_order_actor(p_order, 'creator');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  if v_status is distinct from 'received' then
    raise exception 'order state conflict: %', v_status using errcode = 'serialization_failure';
  end if;
  update core.orders set hold_reasons = p_reasons where id = p_order;
end $$;

-- ---- rights and ownership (at the end of the file) ---------------------------------------------------------------------------------------
revoke execute on function core.order_risk(uuid, timestamptz) from public;
revoke execute on function core.hold_order(uuid, text[]) from public;
grant execute on function core.order_risk(uuid, timestamptz) to fastgo_app;
grant execute on function core.hold_order(uuid, text[]) to fastgo_app;
grant select (reason_code) on core.status_events to fastgo_invoice_writer;
grant update (hold_reasons) on core.orders to fastgo_order_writer;

-- assert_order_actor is fastgo_order_writer's: its owner grants its use.
select set_config('role', 'fastgo_order_writer', true);
grant execute on function core.assert_order_actor(uuid, text) to fastgo_invoice_writer;
select set_config('role', 'none', true);

grant create on schema core to fastgo_invoice_writer, fastgo_order_writer;
alter function core.order_risk(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.hold_order(uuid, text[]) owner to fastgo_order_writer;
revoke create on schema core from fastgo_invoice_writer, fastgo_order_writer;
