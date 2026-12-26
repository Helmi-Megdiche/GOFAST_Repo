-- ZA3 (R501, R503, D2, R401 D8, DR34, T12, T18): four delivery values become settings, changed by request and approval (0086).
--
-- * `delivery_attempts_max` (2 at first), `recipient_answer_hours` (24), `depot_keeping_hours` (48), `code_value_threshold_millimes` (none).
--   The answer time is never longer than the keeping time. The depot keeps a parcel 24 h at least (PROVISIONAL): with less, a parcel that
--   fails in the evening leaves before any R503 window ends, and the recipient is offered nothing.
-- * An order under way keeps the values it was told. The first three are stamped on the order at its creation; the threshold on the quote
--   (the review screen says the proof), the order copying its quote's. Nothing after creation reads the settings for an order.
-- * `core.delivery_attempts_max()` is gone: each reader takes the order's own column.
--
-- Replaced functions, each from its latest body, changed only for this, each by its owner. The application writes none of the new columns.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') or not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer, fastgo_order_writer, fastgo_cash_writer and fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values -------------------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column delivery_attempts_max integer not null default 2,
  add column recipient_answer_hours integer not null default 24,
  add column depot_keeping_hours integer not null default 48,
  add column code_value_threshold_millimes bigint,
  add constraint pricing_settings_delivery_attempts_max check (delivery_attempts_max between 1 and 10),
  add constraint pricing_settings_recipient_answer_hours check (recipient_answer_hours between 1 and 720),
  add constraint pricing_settings_depot_keeping_hours check (depot_keeping_hours between 24 and 720),
  add constraint pricing_settings_code_value_threshold check (code_value_threshold_millimes between 0 and 9007199254740991),
  add constraint pricing_settings_answer_within_keeping check (recipient_answer_hours <= depot_keeping_hours);

grant select (delivery_attempts_max, recipient_answer_hours, depot_keeping_hours, code_value_threshold_millimes),
      update (delivery_attempts_max, recipient_answer_hours, depot_keeping_hours, code_value_threshold_millimes)
  on core.pricing_settings to fastgo_invoice_writer;

-- ---- they change by request and approval (0086) ---------------------------------------------------------------------------------------
-- 0168, line for line, with the new settings.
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
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

-- The request: a value that would leave the answer time longer than the keeping time in force is refused.
create function gestion.setting_changes_answer_keeping() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  v_answer bigint;
  v_keep bigint;
begin
  select s.recipient_answer_hours, s.depot_keeping_hours into v_answer, v_keep from core.pricing_settings s;
  if new.setting = 'recipient_answer_hours' then v_answer := new.value_after; else v_keep := new.value_after; end if;
  if v_answer > v_keep then
    raise exception 'D2: the recipient cannot have longer to answer than the parcel is kept'
      using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  return new;
end $$;
revoke execute on function gestion.setting_changes_answer_keeping() from public;
create trigger setting_changes_answer_keeping before insert on gestion.setting_changes
  for each row when (new.setting in ('recipient_answer_hours', 'depot_keeping_hours'))
  execute function gestion.setting_changes_answer_keeping();

-- The approval: the other value may have changed since the request. Before the CHECK, so the answer is `outdated`.
create function core.pricing_settings_answer_keeping() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if new.recipient_answer_hours > new.depot_keeping_hours then
    raise exception 'D2: the other value has changed since the request'
      using errcode = 'object_not_in_prerequisite_state', hint = 'outdated';
  end if;
  return new;
end $$;
revoke execute on function core.pricing_settings_answer_keeping() from public;
create trigger pricing_settings_answer_keeping before update of recipient_answer_hours, depot_keeping_hours
  on core.pricing_settings for each row execute function core.pricing_settings_answer_keeping();

-- ---- the values a quote and an order keep ------------------------------------------------------------------------------------------------
alter table core.quotes
  add column code_value_threshold_millimes bigint constraint quotes_code_value_threshold check (code_value_threshold_millimes >= 0);
grant select (code_value_threshold_millimes) on core.quotes to fastgo_readonly;

-- The defaults fill the orders that exist (what they were told), then go: the trigger writes every new one.
alter table core.orders
  add column delivery_attempts_max integer not null default 2 constraint orders_delivery_attempts_max check (delivery_attempts_max >= 1),
  add column recipient_answer_hours integer not null default 24 constraint orders_recipient_answer_hours check (recipient_answer_hours >= 1),
  add column depot_keeping_hours integer not null default 48 constraint orders_depot_keeping_hours check (depot_keeping_hours >= 1),
  add column code_value_threshold_millimes bigint constraint orders_code_value_threshold check (code_value_threshold_millimes >= 0);
alter table core.orders
  alter column delivery_attempts_max drop default,
  alter column recipient_answer_hours drop default,
  alter column depot_keeping_hours drop default;
grant select (delivery_attempts_max, recipient_answer_hours, depot_keeping_hours, code_value_threshold_millimes)
  on core.orders to fastgo_readonly;
grant select (delivery_attempts_max, recipient_answer_hours, depot_keeping_hours) on core.orders to fastgo_order_writer, fastgo_public_reader;
grant select (delivery_attempts_max) on core.orders to fastgo_cash_writer;

-- 0107's triggers with the new values. Invoker's rights.
create or replace function core.quotes_fees() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  select s.retry_fee_millimes, s.return_fee_millimes, s.travel_fee_millimes, s.code_value_threshold_millimes
    into new.retry_fee_millimes, new.return_fee_millimes, new.travel_fee_millimes, new.code_value_threshold_millimes
    from core.pricing_settings s;
  return new;
end $$;

-- The fees and the threshold from the order's quote (from the settings for an order without one); the attempts and the two times from the
-- settings, at the order's creation.
create or replace function core.orders_fees() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  select s.delivery_attempts_max, s.recipient_answer_hours, s.depot_keeping_hours
    into new.delivery_attempts_max, new.recipient_answer_hours, new.depot_keeping_hours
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

-- ---- cash (fastgo_cash_writer): 0117's lines, with the order's attempts -----------------------------------------------------------------
grant create on schema core to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);
create or replace function core.order_cash_lines(p_order uuid, p_kind text, p_collected boolean)
  returns table (kind text, parcel_id uuid, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select 'freight'::text, null::uuid, o.total_millimes
    from core.orders o
   where o.id = p_order and p_kind in ('pickup', 'delivery') and o.total_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.order_id = o.id and e.kind = 'freight')
     and case when p_kind = 'pickup' then o.payment_mode = 'cashPickup'
              -- R607: the delivery-leg freight is collected when the first parcel is handed over (B1: a failed delivery collects nothing)
              else o.payment_mode = 'cashDelivery'
                   -- the offer needs a parcel still to deliver (nothing left to deliver, nothing to collect)
                   and exists (select 1 from core.parcels p where p.order_id = o.id
                                  and case when p_collected then p.status = 'handed_over'
                                           else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= o.delivery_attempts_max) end) end
  union all
  select 'cod'::text, p.id, p.cod_millimes
    from core.parcels p
   where p.order_id = p_order and p_kind = 'delivery' and p.cod_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.parcel_id = p.id and e.kind = 'cod')
     and case when p_collected then p.status = 'handed_over'
              else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled')
                                                and not (p.status = 'at_depot' and p.attempts >= (select x.delivery_attempts_max from core.orders x where x.id = p.order_id)) end
$$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_cash_writer;

-- ---- the recipient link read (fastgo_public_reader): 0057's, with the order's three values ------------------------------------------------
grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);
create or replace function core.recipient_link_extra(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'ended', o.ended_at is not null,
           'attempts_max', o.delivery_attempts_max, 'answer_hours', o.recipient_answer_hours, 'keep_hours', o.depot_keeping_hours,
           'failed', coalesce((select jsonb_agg(jsonb_build_object('parcel_id', p.id, 'attempts', p.attempts, 'failure_id', f.id,
                                  'reason_code', f.reason_code,
                                  'at', to_char(f.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by f.occurred_at, p.id)
                                 from core.parcels p
                                 join lateral (select x.id, x.reason_code, x.occurred_at from core.mission_failures x
                                                where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
                                where p.order_id = o.id and p.status = 'delivery_failed'), '[]'::jsonb),
           'choices', coalesce((select jsonb_agg(jsonb_build_object('parcel_id', c.parcel_id,
                                  'start_at', to_char(c.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'end_at', to_char(c.end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'chosen_at', to_char(c.chosen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.chosen_at, c.parcel_id)
                                 from core.recipient_slot_choices c
                                 join core.parcels p on p.id = c.parcel_id and p.order_id = o.id and p.status = 'delivery_failed'
                                where c.failure_id = (select x.id from core.mission_failures x where x.parcel_id = p.id
                                                       order by x.occurred_at desc, x.id desc limit 1)), '[]'::jsonb),
           'position_shared_at', (select to_char(rp.shared_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                                    from core.recipient_positions rp where rp.order_id = o.id))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
$$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;

-- ---- the order writer's functions -------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- 0126's
create or replace function core.delivery_ready_parcels(p_order uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id from core.orders o join core.parcels p on p.order_id = o.id
   where o.id = p_order and o.status in ('picked_up', 'in_transit') and core.weight_price_open(p_order) is null
     and (p.status = 'taken' or (p.status = 'at_depot' and p.attempts < o.delivery_attempts_max))
$$;

-- 0097's
create or replace function core.parcel_attempts_alert() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if new.attempts >= (select o.delivery_attempts_max from core.orders o where o.id = new.order_id) then
    perform gestion.order_alert('attemptsExhausted', 'R501', 'agent', new.order_id,
                                jsonb_build_object('parcel_id', new.id, 'attempts', new.attempts), 'R501:parcel:' || new.id,
                                coalesce(nullif(current_setting('app.at', true), '')::timestamptz, new.updated_at));
  end if;
  return null;
end $$;

-- 0113's
create or replace function core.run_staff_alerts(p_at timestamptz, p_missing_after_s integer, p_window_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_parcels integer;
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  r record;
begin
  if p_at is null or p_missing_after_s is null or p_window_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select m.id, m.order_id, m.driver_id from core.missions m
            where m.kind = 'delivery' and m.status in ('accepted', 'arrived') and m.end_reason is null
              and ((m.status = 'arrived' and m.arrived_at <= p_at - make_interval(secs => p_missing_after_s))
                   or m.accepted_at <= p_at - make_interval(secs => p_window_s))
              and exists (select 1 from core.parcels p where p.order_id = m.order_id and p.status = 'in_transit')
              and not exists (select 1 from gestion.staff_alerts a where a.dedupe_key = 'R407:' || m.id::text)
            order by m.accepted_at, m.id loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for share skip locked;
    continue when not found;
    perform 1 from core.missions m
      where m.id = r.id and m.status in ('accepted', 'arrived') and m.end_reason is null for share skip locked;
    continue when not found;
    select count(*)::integer into v_parcels from core.parcels p where p.order_id = r.order_id and p.status = 'in_transit';
    continue when v_parcels = 0;
    if gestion.mission_alert('proofMissing', 'R407', 'agent', r.order_id, r.driver_id, jsonb_build_object('parcels', v_parcels),
                             'R407:' || r.id, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this mission only: tried again by the next pass
   end;
  end loop;

  update gestion.staff_alerts set handled_at = p_at
   where handled_at is null and id in (
     select x.id
       from (select a.id, a.kind, a.entity, a.dedupe_key, a.created_at,
                    case when a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then a.entity_id::uuid end as ref
               from gestion.staff_alerts a where a.handled_at is null) x
      where case x.kind
        when 'confirmationWaiting' then x.entity = 'order' and exists (
          select 1 from core.orders o where o.id = x.ref and o.status <> 'received')
        when 'missionRefusals' then x.entity = 'order' and (
          exists (select 1 from core.orders o where o.id = x.ref
                   and o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
          -- A pickup's alert is written once per order (its key, 0097), so an acceptance is not the end: a failed pickup can be refused again.
          -- A delivery's is written once per series, which an acceptance ends.
          or (x.dedupe_key = 'R303:' || x.ref::text
              and exists (select 1 from core.orders o where o.id = x.ref and o.status in ('picked_up', 'in_transit')))
          or (x.dedupe_key like 'R303:%:delivery:%'
              and exists (select 1 from core.missions m where m.order_id = x.ref and m.kind = 'delivery' and m.accepted_at > x.created_at)))
        when 'agentValidationRequested' then x.entity = 'parcel' and x.ref is not null and not exists (
          select 1 from core.agent_validations v
           where v.parcel_id = x.ref and v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id))
        -- R501 (0097): raised when a parcel fails for the last time; settled once none waits there (`returning`, `lost`, ...)
        when 'attemptsExhausted' then x.entity = 'order' and exists (
          select 1 from core.orders o where o.id = x.ref
             and (o.status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')
                  or not exists (select 1 from core.parcels p where p.order_id = o.id and p.attempts >= o.delivery_attempts_max
                                   and p.status in ('delivery_failed', 'at_depot'))))
        when 'proofMissing' then x.entity = 'order' and x.ref is not null and not exists (
          select 1 from core.missions m
           where m.order_id = x.ref and 'R407:' || m.id::text = x.dedupe_key and m.status in ('accepted', 'arrived') and m.end_reason is null
             and exists (select 1 from core.parcels p where p.order_id = m.order_id and p.status = 'in_transit'))
        else false
      end);
  get diagnostics v_closed = row_count;
  v_closed := v_closed + gestion.close_cash_alerts(p_at);
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;

-- The locked reads of the dispatch routes (0099, 0097), with the order's attempts for the domain's rules.
create or replace function core.lock_parcel(p_parcel uuid, p_mode text) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_status text;
  v_attempts_max integer;
  v_parcel record;
begin
  -- Only the modes of the dispatch routes: an owner's mode must never read an open declaration (supervisor, round 1 of 26a).
  if p_mode is null or p_mode not in ('lost', 'lostValidate', 'incident') then
    raise exception 'forbidden: lock_parcel mode %', p_mode using errcode = 'insufficient_privilege';
  end if;
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, p_mode);
  select o.status, o.delivery_attempts_max into v_status, v_attempts_max from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  select p.status, p.attempts, p.weight_declared_g, p.weight_measured_g into v_parcel from core.parcels p where p.id = p_parcel;
  return jsonb_build_object(
    'order_id', v_order, 'order_status', v_status, 'parcel_status', v_parcel.status, 'attempts', v_parcel.attempts, 'attempts_max', v_attempts_max,
    'parcels', (select jsonb_agg(jsonb_build_object('id', p.id, 'status', p.status) order by p.id) from core.parcels p where p.order_id = v_order),
    'open_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p_parcel and d.validated_by is null),
    'pickup_open', exists (select 1 from core.missions m
                            where m.order_id = v_order and m.kind = 'pickup' and m.status in ('accepted', 'arrived') and m.end_reason is null),
    'weight_declared_g', v_parcel.weight_declared_g, 'weight_measured_g', v_parcel.weight_measured_g);
end $$;
create or replace function core.lock_assign(p_order uuid, p_driver uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v jsonb;
  v_eligible boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v := core.lock_order(p_order, 'assign');
  -- the delivery leg too: order (lock_order), missions, parcels, then the driver
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'delivery' for no key update;
  perform 1 from core.parcels p where p.order_id = p_order order by p.id for no key update;
  perform 1 from core.accounts a where a.id = p_driver and a.status = 'active' and a.role = 'driver' for share;
  v_eligible := found;
  return v || jsonb_build_object(
    'driver_eligible', v_eligible,
    'attempts_max', (select o.delivery_attempts_max from core.orders o where o.id = p_order),
    'driver_reasons', case when v_eligible then to_jsonb(core.driver_block_reasons(p_driver, p_order, p_at)) else '[]'::jsonb end,
    'active_mission', (select jsonb_build_object('id', m.id, 'status', m.status) from core.missions m
                        where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null
                        order by m.offered_at desc, m.id limit 1),
    'leg', case when v ->> 'status' = 'confirmed' then 'pickup' when core.delivery_waiting(p_order) then 'delivery' end,
    'parcels', coalesce((select jsonb_agg(jsonb_build_object('status', p.status, 'attempts', p.attempts) order by p.id)
                           from core.parcels p where p.order_id = p_order), '[]'::jsonb));
end $$;

-- ---- what staff do next, and the parcel screen (0126, 0099, 0111, 0185), with the order's values -------------------------------------------
drop function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer, text);
create function core.parcel_next_step(p_status text, p_attempts integer, p_loss_open boolean, p_failed_at timestamptz, p_slot_start timestamptz,
                                      p_order_status text, p_answer_hours integer, p_keep_hours integer,
                                      p_attempts_max integer, p_price text)
  returns table (action text, deadline_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select s.action,
         case s.action
           when 'awaitRecipient' then p_failed_at + make_interval(hours => p_answer_hours)
           when 'awaitMerchant' then p_failed_at + make_interval(hours => p_keep_hours)
           when 'decideReturn' then p_failed_at + make_interval(hours => p_keep_hours)
           when 'newAttempt' then coalesce(p_slot_start, case when p_status = 'at_depot' then p_failed_at + make_interval(hours => p_keep_hours) end)
         end
    from (select case
                   when p_loss_open then 'validateLoss'
                   when p_status = 'returning' then 'handBack'
                   -- R208 (RA9): a parcel that could leave waits for the merchant; refused, staff decide
                   when p_status = 'taken' and p_price is not null then case p_price when 'pending' then 'awaitMerchant' else 'decideReturn' end
                   when p_status not in ('delivery_failed', 'at_depot') then null
                   -- H4: a parcel found after its order ended has no new attempt
                   when (p_status = 'at_depot' and p_order_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))
                        or p_attempts >= p_attempts_max then 'decideReturn'
                   when p_status = 'delivery_failed' and p_slot_start is null then 'awaitRecipient'
                   when p_price is not null then case p_price when 'pending' then 'awaitMerchant' else 'decideReturn' end
                   else 'newAttempt'
                 end as action) s
$$;
revoke execute on function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer, integer, text) from public;

drop function core.parcel_facts(uuid[], integer, integer);
create function core.parcel_facts(p_ids uuid[])
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, order_status text, status text, "position" integer,
                 attempts integer, attempts_max integer, sender_name text, failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, order_created_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id, p.barcode, p.order_id, o.tracking_number, o.status, p.status, p.position, p.attempts, o.delivery_attempts_max, o.sender_name,
         f.reason_code, f.reason_note, f.occurred_at, f.photo_id,
         -- SUI-03 (T12): the window is shown while the parcel is still `delivery_failed`
         case when p.status = 'delivery_failed' then c.start_at end,
         case when p.status = 'delivery_failed' then c.end_at end,
         case when p.status = 'delivery_failed' then c.chosen_at end,
         (select t.ref from core.tickets t where t.order_id = p.order_id and t.category in ('damage', 'loss') and t.status <> 'resolved'
           order by t.created_at, t.ref limit 1),
         n.action, n.deadline_at, o.created_at
    from core.parcels p
    join core.orders o on o.id = p.order_id
    left join lateral (select x.id, x.reason_code, x.reason_note, x.occurred_at, x.photo_id from core.mission_failures x
                        where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
    left join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
    cross join lateral core.parcel_next_step(
      p.status, p.attempts,
      exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null),
      f.occurred_at, case when p.status in ('delivery_failed', 'at_depot') then c.start_at end,
      o.status, o.recipient_answer_hours, o.depot_keeping_hours, o.delivery_attempts_max,
      -- R208 (RA9): the open price of the order; refused, staff decide about the parcels it was asked for, the others wait
      (select case when w.status = 'refused' and p.id = any (w.parcel_ids) then 'refused' else 'pending' end
         from core.order_weight_prices w where w.id = core.weight_price_open(p.order_id))) n
   where p.id = any (p_ids)
$$;
revoke execute on function core.parcel_facts(uuid[]) from public;

drop function core.parcel_tab(text, timestamptz, timestamptz, uuid, integer, integer, integer);
create function core.parcel_tab(p_tab text, p_after_deadline timestamptz, p_after_created timestamptz, p_after_id uuid, p_limit integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, attempts_max integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_deadline text, cursor_created text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  select f.parcel_id, f.barcode, f.order_id, f.tracking_number, f.status, f.attempts, f.attempts_max, f.sender_name,
         f.failure_reason, f.failure_note, f.failure_at, f.failure_photo,
         f.recipient_slot_start, f.recipient_slot_end, f.recipient_slot_chosen_at, f.claim_ref, f.next_action, f.deadline_at,
         coalesce(to_char(k.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'infinity'),
         to_char(f.order_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from core.parcel_facts(array(select m.parcel_id from core.parcel_tab_members() m where m.tab = p_tab)) f
    -- what the tab sorts by: the time of the request for `agent_validation` (the oldest waits first), the deadline for the others
    cross join lateral (
      select coalesce(case when p_tab = 'agent_validation'
                           then (select max(v.requested_at) from core.agent_validations v
                                  where v.parcel_id = f.parcel_id and v.validated_at is null)
                           else f.deadline_at end, 'infinity') as at) k
   where p_after_id is null
      or k.at > p_after_deadline
      or (k.at = p_after_deadline
          and (f.order_created_at < p_after_created or (f.order_created_at = p_after_created and f.parcel_id > p_after_id)))
   order by k.at, f.order_created_at desc, f.parcel_id
   limit p_limit;
end $$;
revoke execute on function core.parcel_tab(text, timestamptz, timestamptz, uuid, integer) from public;
grant execute on function core.parcel_tab(text, timestamptz, timestamptz, uuid, integer) to fastgo_app;

drop function core.parcel_search(text, text, integer, uuid, integer, integer, integer);
create function core.parcel_search(p_barcode text, p_tracking text, p_after_position integer, p_after_id uuid, p_limit integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, attempts_max integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_position integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ids uuid[];
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  if p_barcode is not null then
    v_ids := array(select p.id from core.parcels p where p.barcode = p_barcode);
  else
    v_ids := array(select p.id from core.orders o join core.parcels p on p.order_id = o.id where o.tracking_number = p_tracking);
  end if;
  return query
  select f.parcel_id, f.barcode, f.order_id, f.tracking_number, f.status, f.attempts, f.attempts_max, f.sender_name,
         f.failure_reason, f.failure_note, f.failure_at, f.failure_photo,
         f.recipient_slot_start, f.recipient_slot_end, f.recipient_slot_chosen_at, f.claim_ref, f.next_action, f.deadline_at,
         coalesce(f.position, 0)
    from core.parcel_facts(v_ids) f
   where p_after_id is null or (coalesce(f.position, 0), f.parcel_id) > (p_after_position, p_after_id)
   order by coalesce(f.position, 0), f.parcel_id
   limit p_limit;
end $$;
revoke execute on function core.parcel_search(text, text, integer, uuid, integer) from public;
grant execute on function core.parcel_search(text, text, integer, uuid, integer) to fastgo_app;

drop function core.parcel_queue(text[], integer, timestamptz, uuid, integer, integer, integer);
create function core.parcel_queue(p_status text[], p_after_g integer, p_after_t timestamptz, p_after_id uuid, p_limit integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer, attempts_max integer, sender_name text,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz,
                 claim_ref text, next_action text, deadline_at timestamptz, cursor_g integer, cursor_t text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  with q as (
    select p.id as pid, case when f.at is null then 1 else 0 end as g, coalesce(f.at, o.created_at) as t
      from core.parcels p
      join core.orders o on o.id = p.order_id
      left join lateral (select x.occurred_at as at from core.mission_failures x
                          where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.status = any (p_status)
  ), page as (
    select q.pid, q.g, q.t from q
     where p_after_id is null or q.g > p_after_g or (q.g = p_after_g and (q.t < p_after_t or (q.t = p_after_t and q.pid < p_after_id)))
     order by q.g, q.t desc, q.pid desc
     limit p_limit
  )
  select x.parcel_id, x.barcode, x.order_id, x.tracking_number, x.status, x.attempts, x.attempts_max, x.sender_name,
         x.failure_reason, x.failure_note, x.failure_at, x.failure_photo,
         x.recipient_slot_start, x.recipient_slot_end, x.recipient_slot_chosen_at, x.claim_ref, x.next_action, x.deadline_at,
         page.g, to_char(page.t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    from page
    join core.parcel_facts(array(select pid from page)) x on x.parcel_id = page.pid
   order by page.g, page.t desc, page.pid desc;
end $$;
revoke execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) from public;
grant execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) to fastgo_app;

drop function core.parcel_detail(uuid, integer, integer);
create function core.parcel_detail(p_parcel uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
declare
  v jsonb;
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  select jsonb_build_object(
           'parcel_id', f.parcel_id, 'barcode', coalesce(f.barcode, ''), 'order_id', f.order_id, 'tracking_number', f.tracking_number,
           'order_status', f.order_status, 'status', f.status, 'position', coalesce(f.position, 1),
           'parcel_count', (select count(*) from core.parcels x where x.order_id = f.order_id),
           'attempts', f.attempts, 'attempts_max', f.attempts_max, 'failure_reason', f.failure_reason, 'failure_note', f.failure_note, 'failure_at', f.failure_at,
           'failure_photo', f.failure_photo, 'slot_start', f.recipient_slot_start, 'slot_end', f.recipient_slot_end,
           'slot_chosen_at', f.recipient_slot_chosen_at, 'sender_name', f.sender_name,
           'recipient_name', (select r.name from core.recipients r where r.id = o.recipient_id),
           'next_action', f.next_action, 'deadline_at', f.deadline_at, 'claim_ref', f.claim_ref,
           'weight_declared_g', p.weight_declared_g, 'weight_measured_g', p.weight_measured_g,
           'weight_price', core.weight_price_of(o.id),
           -- R504: as hand_back_parcel reads it
           'return_fee_millimes', coalesce(o.return_fee_millimes, (select s.return_fee_millimes from core.pricing_settings s)),
           'loss_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p.id
                                 order by (d.validated_by is null) desc, d.declared_at desc, d.id desc limit 1),
           'delivery_mission', (select jsonb_build_object('mission_id', m.id, 'status', m.status, 'driver_name',
                                         (select a.full_name from core.accounts a where a.id = m.driver_id))
                                  from core.missions m
                                 where m.order_id = f.order_id and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived')
                                   and m.end_reason is null),
           -- LIV-07: the request of the latest try. A request of a mission the parcel left again on a later one is over.
           'agent_validation', (select core.agent_validation_json(v.id) from core.agent_validations v
                                  join core.missions vm on vm.id = v.mission_id
                                 where v.parcel_id = p.id
                                   and not exists (select 1 from core.status_events e
                                                    where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id
                                                      and e.to_status = 'in_transit' and e.occurred_at > vm.accepted_at)
                                 order by v.requested_at desc, v.id desc limit 1),
           'moves', coalesce((select jsonb_agg(jsonb_build_object(
                                 'from', e.from_status, 'to', e.to_status, 'at', e.occurred_at, 'actor_role', a.role,
                                 'actor_name', case when (a.status <> 'closed' or a.role = 'driver') and a.role in
                                   ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'driver')
                                   then a.full_name end,
                                 'reason_code', e.reason_code, 'reason_note', e.reason_note) order by e.occurred_at, e.seq)
                                from core.status_events e left join core.accounts a on a.id = e.actor_id
                               where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id), '[]'::jsonb))
    into v
    from core.parcel_facts(array[p_parcel]) f
    join core.parcels p on p.id = f.parcel_id
    join core.orders o on o.id = f.order_id;
  if v is null then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  return v;
end $$;
revoke execute on function core.parcel_detail(uuid) from public;
grant execute on function core.parcel_detail(uuid) to fastgo_app;

-- ---- R503: the return after the order's answer time (0058) --------------------------------------------------------------------------------
drop function core.recipient_return_candidates(timestamptz, integer, integer, integer);
drop function core.recipient_return_parcel(uuid, text, text, timestamptz, integer, integer);
drop function core.recipient_return_due(uuid, timestamptz, integer, integer);
drop function core.recipient_retry_left(uuid, integer);
create function core.recipient_return_due(p_parcel uuid, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.parcels p
      join core.orders o on o.id = p.order_id
      join lateral (select x.id, x.occurred_at from core.mission_failures x where x.parcel_id = p.id
                     order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.id = p_parcel and p.status = 'delivery_failed' and p.attempts < o.delivery_attempts_max
       and f.occurred_at + make_interval(hours => o.recipient_answer_hours) <= p_at
       and not exists (select 1 from core.recipient_slot_choices c where c.parcel_id = p.id and c.failure_id = f.id))
$$;

create function core.recipient_return_candidates(p_at timestamptz, p_limit integer) returns table (
    parcel_id uuid, order_id uuid, order_status text, parcels jsonb)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id, p.order_id, o.status,
         (select jsonb_agg(jsonb_build_object('id', x.id, 'status', x.status) order by x.id) from core.parcels x where x.order_id = p.order_id)
    from core.parcels p join core.orders o on o.id = p.order_id
   where p.status = 'delivery_failed' and core.recipient_return_due(p.id, p_at)
   order by p.id
   limit p_limit
$$;

create function core.recipient_return_parcel(p_parcel uuid, p_order_from text, p_order_to text, p_at timestamptz) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then return false; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  if not core.recipient_return_due(p_parcel, p_at) then return false; end if;
  if (select o.status from core.orders o where o.id = v_order) is distinct from p_order_from then return false; end if;
  perform core.move_parcel_apply(p_parcel, 'delivery_failed', 'returning', p_order_from, p_order_to, 'recipientNoAnswer', p_at, null);
  return true;
end $$;

-- R501 (SMS text): does a failed parcel of the order still have a try left?
create function core.recipient_retry_left(p_order uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.parcels p join core.orders o on o.id = p.order_id
                  where p.order_id = p_order and p.status = 'delivery_failed' and p.attempts < o.delivery_attempts_max)
      or not exists (select 1 from core.parcels p where p.order_id = p_order and p.status = 'delivery_failed')
$$;
revoke execute on function core.recipient_return_due(uuid, timestamptz) from public;
revoke execute on function core.recipient_return_candidates(timestamptz, integer) from public;
revoke execute on function core.recipient_return_parcel(uuid, text, text, timestamptz) from public;
revoke execute on function core.recipient_retry_left(uuid) from public;
grant execute on function core.recipient_return_candidates(timestamptz, integer) to fastgo_worker;
grant execute on function core.recipient_return_parcel(uuid, text, text, timestamptz) to fastgo_worker;
grant execute on function core.recipient_retry_left(uuid) to fastgo_worker;

-- 0175's, with the order's attempts
drop function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz, integer);
create function core.recipient_link_apply(p_token_hash text, p_at timestamptz, p_locale text, p_landmark text, p_position jsonb,
                                          p_slot_start timestamptz, p_slot_end timestamptz) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_attempts_max integer;
  v_ended timestamptz;
  v_link uuid;
  v_link_locale text;
  v_order_locale text;
  v_recipient uuid;
  v_sender_phone text;
  v_addr record;
  v_r record;
  v_new_addr uuid;
  v_new_rcp uuid;
  v_n integer := 0;
  v_rows integer;
  v_parcel uuid;
  v_failure uuid;
begin
  if p_token_hash is null or p_at is null then
    raise exception 'p_token_hash and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  select o.id, o.ended_at, l.id, l.locale, o.recipient_locale, o.recipient_id, o.sender_phone, o.delivery_attempts_max
    into v_order, v_ended, v_link, v_link_locale, v_order_locale, v_recipient, v_sender_phone, v_attempts_max
    from core.recipient_links l join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at);
  if not found then raise exception 'link not found' using errcode = 'no_data_found'; end if;
  if v_ended is not null and (p_landmark is not null or p_position is not null or p_slot_start is not null) then
    raise exception 'the order has ended' using errcode = '55000', hint = 'orderEnded';
  end if;
  if (p_slot_start is null) <> (p_slot_end is null) or p_slot_end <= p_slot_start then
    raise exception 'slot is a start and a later end' using errcode = '22023', hint = 'slot';
  end if;

  -- R903, R904: the link and the order (the next SMS reads the order's language)
  if p_locale is not null then
    if p_locale not in ('fr', 'ar', 'en') then raise exception 'locale' using errcode = '22023', hint = 'locale'; end if;
    if v_link_locale <> p_locale then update core.recipient_links set locale = p_locale where id = v_link; end if;
    if v_order_locale <> p_locale then update core.orders set recipient_locale = p_locale where id = v_order; end if;
  end if;

  -- The landmark of THIS order's delivery address. A row that is also the address book's (not archived), or that another recipient or order
  -- uses, is copied first (archived, as every row an order makes) and the order is pointed at the copy.
  if p_landmark is not null then
    select r.id, r.name, r.phone_e164, r.locale, r.owner_account_id, r.owner_company_id, r.archived_at as r_archived, r.address_id
      into v_r from core.recipients r where r.id = v_recipient;
    select a.id, a.landmark, a.archived_at, a.line, a.location, a.zone_id, a.owner_account_id, a.owner_company_id
      into v_addr from core.addresses a where a.id = v_r.address_id;
    if v_addr.id is not null and v_addr.landmark is distinct from p_landmark then
      if v_addr.archived_at is null or v_r.r_archived is null
         or exists (select 1 from core.recipients x where x.address_id = v_addr.id and x.id <> v_r.id)
         or exists (select 1 from core.orders x where x.recipient_id = v_r.id and x.id <> v_order)
         or exists (select 1 from core.orders x where x.pickup_address_id = v_addr.id)
         or exists (select 1 from core.companies c where c.billing_address_id = v_addr.id) then
        insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at, landmark_by_recipient)
          values (v_addr.owner_account_id, v_addr.owner_company_id, v_addr.line, p_landmark, v_addr.location, v_addr.zone_id, p_at, true)
          returning id into v_new_addr;
        insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
          values (v_r.owner_account_id, v_r.owner_company_id, v_r.name, v_r.phone_e164, v_new_addr, v_r.locale, p_at)
          returning id into v_new_rcp;
        update core.orders set recipient_id = v_new_rcp where id = v_order;
      else
        update core.addresses set landmark = p_landmark, landmark_by_recipient = true where id = v_addr.id;
      end if;
    end if;
  end if;

  -- D2: the position replaces the previous one; the same values again write nothing (replay by state)
  if p_position is not null then
    if jsonb_typeof(p_position -> 'lat') is distinct from 'number' or jsonb_typeof(p_position -> 'lng') is distinct from 'number'
       or jsonb_typeof(p_position -> 'accuracy_m') is distinct from 'number'
       or (p_position ->> 'lat')::double precision not between -90 and 90 or (p_position ->> 'lng')::double precision not between -180 and 180
       or (p_position ->> 'accuracy_m')::double precision not between 0 and 100000 then
      raise exception 'position out of range' using errcode = '22023', hint = 'position';
    end if;
    insert into core.recipient_positions (order_id, lat, lng, accuracy_m, shared_at)
      values (v_order, (p_position ->> 'lat')::double precision, (p_position ->> 'lng')::double precision,
              (p_position ->> 'accuracy_m')::double precision, p_at)
      on conflict (order_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m, shared_at = excluded.shared_at
      where (core.recipient_positions.lat, core.recipient_positions.lng, core.recipient_positions.accuracy_m)
            is distinct from (excluded.lat, excluded.lng, excluded.accuracy_m);
  end if;

  -- R503: one choice per covered parcel, bound to the parcel's latest failure
  if p_slot_start is not null then
    for v_parcel in select p.id from core.parcels p
                     where p.order_id = v_order and p.status = 'delivery_failed' and p.attempts < v_attempts_max order by p.id loop
      select x.id into v_failure from core.mission_failures x where x.parcel_id = v_parcel order by x.occurred_at desc, x.id desc limit 1;
      if v_failure is null then continue; end if;
      insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
        values (v_parcel, v_failure, p_slot_start, p_slot_end, p_at)
        on conflict (parcel_id) do update set failure_id = excluded.failure_id, start_at = excluded.start_at, end_at = excluded.end_at,
                                              chosen_at = excluded.chosen_at
        where (core.recipient_slot_choices.failure_id, core.recipient_slot_choices.start_at, core.recipient_slot_choices.end_at)
              is distinct from (excluded.failure_id, excluded.start_at, excluded.end_at);
      get diagnostics v_rows = row_count;
      v_n := v_n + v_rows;
    end loop;
    if v_n > 0 and v_sender_phone is not null then
      insert into core.outbox (topic, payload)
        values ('sms.slot', jsonb_build_object('order_id', v_order,
                  'start_at', to_char(p_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'end_at', to_char(p_slot_end at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    end if;
  end if;
  return v_n;
end $$;
revoke execute on function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz) from public;
grant execute on function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz) to fastgo_app;

-- R501: replaced by the order's column (cash, above, and the order writer's functions no longer call it).
drop function core.delivery_attempts_max();

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
