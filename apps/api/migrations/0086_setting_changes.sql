-- ADM3 (DR34, CC3, T54; numbered 0086: 0084 and 0085 belong to other lanes): the ceilings, rates and thresholds, by request and approval.
--
-- * `gestion.setting_changes`: admin asks, management approves, never the person who asked (CC3). Born `pending`, which changes nothing;
--   content never changes; nothing is deleted. There is no refusal and no withdrawal (PROVISIONAL, ADM3, the contract).
-- * `gestion.setting_rule` is the single source of the unit and the technical bounds of each setting.
-- * The approval writes the value in force: a column of `core.pricing_settings`, or the credit ceiling of one approved contract (R211), the
--   only term of a contract that may change, and only through this definer.
-- * The delivery promise (SUI-01) becomes two settings. An order keeps the promise in force at its pickup, read from the approved changes.
-- * VAT and stamp are not settings here: they wait for the accountant's written answer (reponses-gofast.md).
-- RV-21: the app reads under RLS and writes nothing; the writers are definers owned by fastgo_invoice_writer (as 0083).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the settings and their bounds ----------------------------------------------------------------------------------------------------------
-- One row for a known setting, none for another. A platform setting is also the name of its column in core.pricing_settings.
create function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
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
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;
revoke execute on function gestion.setting_rule(text) from public;
grant execute on function gestion.setting_rule(text) to fastgo_app, fastgo_invoice_writer;

-- The delivery promise: 12 hours for Express and the next Tunis midnight for Standard until a change is approved (the rule of 0051).
alter table core.pricing_settings
  add column promise_express_hours integer not null default 12,
  add column promise_standard_days integer not null default 1,
  add constraint pricing_settings_promise_express_hours check (promise_express_hours between 1 and 720),
  add constraint pricing_settings_promise_standard_days check (promise_standard_days between 1 and 30);

-- ---- the requests -----------------------------------------------------------------------------------------------------------------------
create table gestion.setting_changes (
  id uuid primary key default gen_random_uuid(),
  setting text not null,
  contract_id uuid references core.contracts (id),
  value_before bigint,
  value_after bigint,
  status text not null default 'pending',
  requested_by uuid not null references core.accounts (id),
  requested_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  constraint setting_changes_setting check (setting in (
    'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'auto_confirm_max_millimes',
    'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
    'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'credit_limit_millimes')),
  constraint setting_changes_status check (status in ('pending', 'approved')),
  -- NULL passes a CHECK: every optional column is tested with IS NULL on purpose (RV-23).
  constraint setting_changes_approval check ((approved_by is not null) = (status = 'approved')
    and (approved_at is not null) = (status = 'approved')),
  -- CC3 in the table itself. `requested_by` is never NULL, so only a missing approver leaves the comparison unknown.
  constraint setting_changes_other_approver check (approved_by is null or approved_by <> requested_by),
  constraint setting_changes_contract check ((contract_id is not null) = (setting = 'credit_limit_millimes'))
);
create index setting_changes_requested on gestion.setting_changes (requested_at desc, id desc);
create index setting_changes_in_force on gestion.setting_changes (setting, contract_id, approved_at) where status = 'approved';

create function gestion.setting_changes_guard() returns trigger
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
  if (new.id, new.setting, new.contract_id, new.value_before, new.value_after, new.requested_by, new.requested_at)
     is distinct from
     (old.id, old.setting, old.contract_id, old.value_before, old.value_after, old.requested_by, old.requested_at)
     or old.status <> 'pending' or new.status <> 'approved' then
    raise exception 'DR34: a setting change only goes from pending to approved' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger setting_changes_guard before insert or update or delete on gestion.setting_changes
  for each row execute function gestion.setting_changes_guard();
create trigger setting_changes_no_truncate before truncate on gestion.setting_changes
  for each statement execute function gestion.setting_changes_guard();

-- ---- the contract: the credit ceiling alone may change, by the approval ------------------------------------------------------------------
-- 0075's guard, plus one step: a contract that stays approved, nothing else changed, written by the writer role (the definer below).
create or replace function core.contracts_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R104: a contract is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.approved_by is not null or new.approved_at is not null or new.ended_at is not null then
      raise exception 'R104: a contract is born draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if old.status = 'approved' and new.status = 'approved' and current_user = 'fastgo_invoice_writer'
     and new.credit_limit_millimes is distinct from old.credit_limit_millimes
     and (to_jsonb(new) - 'credit_limit_millimes') = (to_jsonb(old) - 'credit_limit_millimes') then
    return new;
  end if;
  if (new.id, new.company_id, new.credit_limit_millimes, new.payment_terms_days, new.cod_cycle, new.created_by, new.created_at, new.cod_offsets_overdue)
     is distinct from
     (old.id, old.company_id, old.credit_limit_millimes, old.payment_terms_days, old.cod_cycle, old.created_by, old.created_at, old.cod_offsets_overdue) then
    raise exception 'R104: the terms of a contract never change' using errcode = 'restrict_violation';
  end if;
  if old.status = 'draft' and new.status = 'approved' then
    if new.ended_at is distinct from old.ended_at then
      raise exception 'R104: an approval sets the approval only' using errcode = 'restrict_violation';
    end if;
  elsif old.status = 'approved' and new.status = 'ended' then
    if (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at) then
      raise exception 'R104: an end sets the end only' using errcode = 'restrict_violation';
    end if;
  else
    raise exception 'R104: this change of state is not allowed' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

-- ---- the steps --------------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/settings/settings.repo.ts): P0002 unknown (contract or change), 42501 wrong role, CN001 + hint
-- requestedBySelf (SAME_ACTOR), 55000 + hint notPending / outdated / notApproved, 22023 + hint invalid / required (detail: the field) / unchanged.
create function gestion.request_setting_change(p_setting text, p_contract uuid, p_value bigint, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  r record;
  k record;
  v_company uuid;
  v_before bigint;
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
  if (p_value is null and not r.nullable) or (p_value is not null and (p_value < r.minimum or p_value > r.maximum)) then
    raise exception 'value out of bounds' using errcode = 'invalid_parameter_value', hint = 'invalid', detail = 'value';
  end if;
  if p_contract is not null then
    select c.status, c.company_id, c.credit_limit_millimes into k from core.contracts c where c.id = p_contract;
    if not found then raise exception 'contract not found' using errcode = 'no_data_found'; end if;
    if k.status <> 'approved' then raise exception 'the contract is not approved' using errcode = '55000', hint = 'notApproved'; end if;
    v_company := k.company_id;
    v_before := k.credit_limit_millimes;
  else
    execute format('select %I::bigint from core.pricing_settings', p_setting) into v_before;
  end if;
  if v_before is not distinct from p_value then
    raise exception 'the value is in force already' using errcode = 'invalid_parameter_value', hint = 'unchanged', detail = 'value';
  end if;
  insert into gestion.setting_changes (setting, contract_id, value_before, value_after, requested_by, requested_at)
    values (p_setting, p_contract, v_before, p_value, v_actor, p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'admin', 'settingChangeRequested', 'setting', v_id::text,
            jsonb_build_object('setting', p_setting, 'contract_id', p_contract, 'company_id', v_company, 'before', v_before, 'after', p_value));
  return v_id;
end $$;

create function gestion.approve_setting_change(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  c record;
  k record;
  v_company uuid;
  v_status text;
  v_now bigint;
  v_at timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select s.setting, s.contract_id, s.value_before, s.value_after, s.requested_by, s.requested_at into c from gestion.setting_changes s where s.id = p_id;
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
  else
    execute format('select %I::bigint from core.pricing_settings', c.setting) into v_now;
  end if;
  -- Overtaken for good: another change was approved since the request, even if the value has come back since.
  if v_now is distinct from c.value_before or exists (
       select 1 from gestion.setting_changes s where s.setting = c.setting and s.contract_id is not distinct from c.contract_id
          and s.status = 'approved' and s.approved_at > c.requested_at) then
    raise exception 'the value in force has changed since the request' using errcode = '55000', hint = 'outdated';
  end if;
  if c.contract_id is not null then
    update core.contracts set credit_limit_millimes = c.value_after where id = c.contract_id;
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
            jsonb_build_object('setting', c.setting, 'contract_id', c.contract_id, 'company_id', v_company, 'before', c.value_before,
                               'after', c.value_after));
  return p_id;
end $$;

-- ---- the delivery promise ---------------------------------------------------------------------------------------------------------------
-- The rule of 0051 with the two settings IN FORCE AT THE PICKUP: the value of the last change approved at or before it, else the value the
-- first later change replaced, else the setting itself. An order picked up before a change keeps its promised time.
create or replace function core.promised_at(p_service text, p_picked_up_at timestamptz, p_slot_end timestamptz) returns timestamptz
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select case
           when p_service in ('express', 'standard') and p_picked_up_at is null then null
           when p_service = 'express' then p_picked_up_at + make_interval(hours => coalesce(
             (select c.value_after from gestion.setting_changes c
               where c.setting = 'promise_express_hours' and c.status = 'approved' and c.approved_at <= p_picked_up_at
               order by c.approved_at desc limit 1),
             (select c.value_before from gestion.setting_changes c
               where c.setting = 'promise_express_hours' and c.status = 'approved' and c.approved_at > p_picked_up_at
               order by c.approved_at limit 1),
             (select s.promise_express_hours from core.pricing_settings s))::integer)
           when p_service = 'standard' then ((date_trunc('day', p_picked_up_at at time zone 'Africa/Tunis') + make_interval(days => coalesce(
             (select c.value_after from gestion.setting_changes c
               where c.setting = 'promise_standard_days' and c.status = 'approved' and c.approved_at <= p_picked_up_at
               order by c.approved_at desc limit 1),
             (select c.value_before from gestion.setting_changes c
               where c.setting = 'promise_standard_days' and c.status = 'approved' and c.approved_at > p_picked_up_at
               order by c.approved_at limit 1),
             (select s.promise_standard_days from core.pricing_settings s))::integer)) at time zone 'Africa/Tunis')
           else p_slot_end
         end
$$;

-- ---- RV-21: the app reads under RLS, writes nothing --------------------------------------------------------------------------------------
select core.protect('gestion.setting_changes', 'select', false);
create policy setting_changes_select on gestion.setting_changes for select to fastgo_app
  using ((select core.actor_has('management', 'admin')));

grant select, insert on gestion.setting_changes to fastgo_invoice_writer;
grant update (status, approved_by, approved_at) on gestion.setting_changes to fastgo_invoice_writer;
create policy setting_writer_all on gestion.setting_changes for all to fastgo_invoice_writer using (true) with check (true);
grant update (credit_limit_millimes) on core.contracts to fastgo_invoice_writer;
grant select (cash_ceiling_b2b_millimes, cash_ceiling_b2c_millimes, cash_warn_percent, cash_handover_cutoff_hour, auto_confirm_max_millimes,
              mission_offer_seconds, mission_refusals_alert, driver_presence_seconds, proof_distance_alert_m, driver_alerts_escalate_count,
              driver_alerts_window_hours, promise_express_hours, promise_standard_days),
      update (cash_ceiling_b2b_millimes, cash_ceiling_b2c_millimes, cash_warn_percent, cash_handover_cutoff_hour, auto_confirm_max_millimes,
              mission_offer_seconds, mission_refusals_alert, driver_presence_seconds, proof_distance_alert_m, driver_alerts_escalate_count,
              driver_alerts_window_hours, promise_express_hours, promise_standard_days)
  on core.pricing_settings to fastgo_invoice_writer;

revoke execute on function gestion.request_setting_change(text, uuid, bigint, timestamptz) from public;
revoke execute on function gestion.approve_setting_change(uuid, timestamptz) from public;
grant execute on function gestion.request_setting_change(text, uuid, bigint, timestamptz) to fastgo_app;
grant execute on function gestion.approve_setting_change(uuid, timestamptz) to fastgo_app;

-- ---- ownership of the definers -----------------------------------------------------------------------------------------------------------
-- `core.promised_at` keeps its grants (fastgo_app, fastgo_public_reader, fastgo_order_writer); it now reads the changes as its owner.
grant create on schema core, gestion to fastgo_invoice_writer;
alter function gestion.request_setting_change(text, uuid, bigint, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.approve_setting_change(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.promised_at(text, timestamptz, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core, gestion from fastgo_invoice_writer;

-- ---- the dashboard ------------------------------------------------------------------------------------------------------------------------
-- 0038's function with its two copies of the promise rule replaced by core.promised_at, so it agrees with the order list. Nothing else
-- changes. Its owner replaces it, with CREATE lent for this statement (as 0051); `create or replace` keeps the owner and the grants.
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.dashboard(p_period text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  c_open constant text[] := array['received', 'confirmed', 'assigned', 'picked_up', 'in_transit', 'pickup_failed'];
  v_local timestamp := p_at at time zone c_tz;               -- the Tunis wall clock now
  v_midnight timestamp := date_trunc('day', v_local);         -- Tunis midnight today (local)
  v_start_local timestamp;
  v_start timestamptz;
  v_prev_start timestamptz;
  v_prev_end timestamptz;
  v_counts jsonb;
  v_created int;
  v_prev int;
  v_by_hour jsonb;
  v_drivers jsonb;
  v_unassigned jsonb;
  v_incidents int;
  v_late int;
  v_open int;
  v_at_risk jsonb;
begin
  if core.app_role() is null or not core.staff_reads_dashboard() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_period is null or p_period not in ('today', '7d', '30d') or p_at is null then
    raise exception 'p_period (today, 7d, 30d) and p_at are required' using errcode = '22023';
  end if;

  v_start_local := case p_period when 'today' then v_midnight
                                 when '7d' then v_midnight - interval '6 days'
                                 else v_midnight - interval '29 days' end;
  v_start := v_start_local at time zone c_tz;
  if p_period = 'today' then
    -- the same weekday last week, from Tunis midnight to the same clock time
    v_prev_start := (v_midnight - interval '7 days') at time zone c_tz;
    v_prev_end := (v_local - interval '7 days') at time zone c_tz;
  else
    v_prev_start := v_start - (p_at - v_start);
    v_prev_end := v_start;
  end if;

  -- counts.orders_created
  select count(*) filter (where created_at >= v_start and created_at < p_at),
         count(*) filter (where created_at >= v_prev_start and created_at < v_prev_end)
    into v_created, v_prev
    from core.orders
   where created_at >= least(v_start, v_prev_start) and created_at < p_at;

  -- The open orders with their promised time, in one pass: `late`, `in_progress`, the unassigned ones and the orders at risk share it.
  with dash_open as (
    select o.id, o.tracking_number, o.service, o.status, o.created_at,
           core.promised_at(o.service, pk.at, o.delivery_slot_end) as promise,
           not exists (select 1 from core.missions m
                        where m.order_id = o.id and m.kind = 'pickup'
                          and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as no_pickup_mission
      from core.orders o
      left join lateral (select min(e.occurred_at) as at from core.status_events e
                          where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
     where o.status = any (c_open)
  ), unassigned as (
    -- `since` = the last `confirmed` event. The fallback to `created_at` is not in the contract: an order that is `confirmed` with no such
    -- event (rows written before status events were kept, or by hand) would otherwise have no wait time and `min(since)` would ignore it.
    select d.id, coalesce((select max(e.occurred_at) from core.status_events e
                            where e.order_id = d.id and e.subject_type = 'order' and e.to_status = 'confirmed'), d.created_at) as since
      from dash_open d where d.status = 'confirmed' and d.no_pickup_mission
  )
  select (select count(*) from dash_open where promise < p_at),
         (select count(*) from dash_open),
         jsonb_build_object(
           'count', (select count(*) from unassigned),
           'oldest_waiting_since', (select to_char(min(since) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from unassigned)),
         coalesce((select jsonb_agg(r.j order by r.promise nulls last, r.created_at, r.id)
                     from (select d.id, d.created_at, d.promise,
                                  jsonb_build_object(
                                    'order_id', d.id,
                                    'tracking_number', d.tracking_number,
                                    'service', d.service,
                                    'status', d.status,
                                    'eta_at', case when d.promise is null then null else
                                      to_char(d.promise at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,
                                    'minutes_left', case when d.promise is null then null else
                                      floor(extract(epoch from (d.promise - p_at)) / 60)::int end,
                                    'driver_name', (select a.full_name
                                                      from core.missions m join core.accounts a on a.id = m.driver_id
                                                     where m.order_id = d.id and m.kind = 'pickup'
                                                       and (m.status in ('accepted', 'arrived') or (m.status = 'finished' and m.end_reason is null))
                                                     order by m.created_at desc, m.id desc limit 1)
                                  ) as j
                             from dash_open d
                            where d.promise < p_at or (d.status = 'confirmed' and d.no_pickup_mission)
                            order by d.promise nulls last, d.created_at, d.id
                            limit 10) r), '[]'::jsonb)
    into v_late, v_open, v_unassigned, v_at_risk;

  select (select count(*) from core.orders where status = 'pickup_failed')
       + (select count(*) from core.parcels where status = 'delivery_failed')
    into v_incidents;

  select jsonb_build_object(
           'orders_created', jsonb_build_object('current', v_created, 'previous', v_prev),
           'late', v_late,
           'in_progress', v_open,
           'failed_pickups', (select count(*) from core.status_events e
                               where e.subject_type = 'order' and e.to_status = 'pickup_failed'
                                 and e.occurred_at >= v_start and e.occurred_at < p_at),
           'failed_deliveries', (select count(*) from core.status_events e
                                  where e.subject_type = 'parcel' and e.to_status = 'delivery_failed'
                                    and e.occurred_at >= v_start and e.occurred_at < p_at),
           'on_time_delivery', (
             -- the latest delivered / partially_delivered event of each order, in the period, against the promise; no promise = left out
             with fin as (
               select distinct on (e.order_id) e.order_id, e.occurred_at
                 from core.status_events e
                where e.subject_type = 'order' and e.to_status in ('delivered', 'partially_delivered')
                  and e.order_id in (select x.order_id from core.status_events x
                                      where x.subject_type = 'order' and x.to_status in ('delivered', 'partially_delivered')
                                        and x.occurred_at >= v_start and x.occurred_at < p_at)
                order by e.order_id, e.occurred_at desc
             ), prom as (
               select f.occurred_at,
                      core.promised_at(o.service, pk.at, o.delivery_slot_end) as promise
                 from fin f
                 join core.orders o on o.id = f.order_id
                 left join lateral (select min(e.occurred_at) as at from core.status_events e
                                     where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
                where f.occurred_at >= v_start and f.occurred_at < p_at
             )
             select case when count(promise) = 0 then null
                         else jsonb_build_object('part', count(*) filter (where occurred_at <= promise), 'whole', count(promise)) end
               from prom),
           -- Customer refusals cannot be told apart yet (nothing writes `recipientRefused`): null until P1c.
           'delivery_success', null
         )
    into v_counts;

  -- by_hour (today only): created per Tunis hour, today and the same hour a week earlier; null for an hour that has not started.
  if p_period = 'today' then
    select jsonb_agg(jsonb_build_object(
             'hour', h,
             'current', case when hs > p_at then null else
               (select count(*) from core.orders o where o.created_at >= hs and o.created_at < least(hs + interval '1 hour', p_at)) end,
             'last_week', case when hs > p_at then null else
               (select count(*) from core.orders o where o.created_at >= hs_prev and o.created_at < hs_prev + interval '1 hour') end
           ) order by h)
      into v_by_hour
      from (select h,
                   (v_midnight + h * interval '1 hour') at time zone c_tz as hs,
                   (v_midnight - interval '7 days' + h * interval '1 hour') at time zone c_tz as hs_prev
              from generate_series(0, 23) h) hours;
  end if;

  -- drivers: available and offline wait for the presence-window setting [À FIXER]
  select jsonb_build_object(
           'available', null,
           'on_run', (select count(distinct m.driver_id) from core.missions m
                        join core.accounts a on a.id = m.driver_id and a.role = 'driver' and a.status = 'active'
                       where m.status in ('accepted', 'arrived')),
           'offline', null)
    into v_drivers;

  return jsonb_build_object(
    'period', p_period,
    'period_start', to_char(v_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'period_end', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'generated_at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'counts', v_counts,
    'by_hour', v_by_hour,
    'drivers', v_drivers,
    'to_handle', jsonb_build_object(
      'unconfirmed_too_long', null,
      'unassigned', v_unassigned,
      'open_incidents', v_incidents,
      'critical_claims', null),
    'at_risk', v_at_risk);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
