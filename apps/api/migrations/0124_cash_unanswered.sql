-- GH-466 (R702-R706; rule of Helmi, 23 Dec 2026, the cahier is silent): a cash count with a gap that the driver never answers is settled
-- without them once they have had `cash_answer_hours` to answer, so that it does not stay open for ever.
--
-- * Who: the roles that settle gaps today (accountant, management), never the person who counted (R705, CC2), with a reason, which the audit
--   log keeps. The same decisions: the accountant's `unjustified` still escalates (R704).
-- * When: from `counted_at` plus `cash_answer_hours`. Only a `counted` session with a gap. Before that nothing changes.
-- * `settled_without_driver` stays true. The driver may still answer once: the answer is kept, the status and the decisions do not change, and
--   a disagreement raises one more alert for the accountant, which only a click closes.
-- * Receipts are issued only when the driver answers: a session they never answer has none.
-- * PROVISIONAL (issue #466): the 48 hours, the setting in force NOW (not the one at the count), who settles, what a late answer does, and
--   the receipts.
--
-- Replaced functions, each from its latest body, changed only for this; each by its owner: `gestion.setting_rule` (0112);
-- `gestion.cash_session_json`, `gestion.lock_cash_session`, `gestion.confirm_cash_count`, `gestion.resolve_cash_gap` (0035; the last with one
-- more argument, so dropped and created again); `gestion.close_cash_alerts` (0113); `gestion.weekly_control` (0105). Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') or not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_cash_writer and fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the delay: a setting like the others (0086), PROVISIONAL (issue #466) ------------------------------------------------------------------
alter table core.pricing_settings
  add column cash_answer_hours integer not null default 48,
  add constraint pricing_settings_cash_answer_hours check (cash_answer_hours between 1 and 720);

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
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (cash_answer_hours) on core.pricing_settings to fastgo_cash_writer;
grant select (cash_answer_hours), update (cash_answer_hours) on core.pricing_settings to fastgo_invoice_writer;

-- ---- what a session keeps ---------------------------------------------------------------------------------------------------------------
alter table gestion.cash_sessions
  add column settled_without_driver boolean not null default false,
  drop constraint cash_sessions_status_columns,
  -- As 0035, but `escalated` and `closed` may lack the driver's answer when the gap was settled without them.
  add constraint cash_sessions_status_columns check (
    (count_reason is null or counted_millimes is not null)
    and (driver_reason is null or driver_confirmed_at is not null)
    and case status
      when 'open' then not (declared_millimes is not null or counted_millimes is not null or driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'declared' then declared_millimes is not null and not (counted_millimes is not null or driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'counted' then declared_millimes is not null and counted_millimes is not null and not (driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'gapPending' then declared_millimes is not null and counted_millimes is not null and driver_confirmed_at is not null
                            and not (escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'escalated' then declared_millimes is not null and counted_millimes is not null
                            and (driver_confirmed_at is not null or settled_without_driver)
                            and escalated_by is not null and not (resolved_by is not null or closed_at is not null)
      when 'closed' then declared_millimes is not null and counted_millimes is not null
                            and (driver_confirmed_at is not null or settled_without_driver)
                            and closed_at is not null
                            and (escalated_by is null or resolved_by is not null)
                            and (resolved_by is not null or (driver_agreed is true and counted_millimes = expected_at_count_millimes))
      else false end),
  -- RV-23: the flag is NOT NULL; with it, a count with a gap and a first decision. `counted_millimes is not null` is said on its own because a
  -- NULL comparison would pass a CHECK.
  add constraint cash_sessions_without_driver check (not settled_without_driver or (
    counted_millimes is not null and counted_millimes <> expected_at_count_millimes and (escalated_by is not null or resolved_by is not null)));

grant update (settled_without_driver) on gestion.cash_sessions to fastgo_cash_writer;
grant select (settled_without_driver) on gestion.cash_sessions to fastgo_invoice_writer;
-- the close of the alerts tells a late disagreement by its key
grant select (dedupe_key) on gestion.staff_alerts to fastgo_cash_writer;

-- ---- the cash writer's functions ----------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- RV-15, ONE reader of the delay: until when the driver may answer. Null unless the session is `counted` with a gap. Cut to the millisecond,
-- as the answers show it (`cash_ts`) and as the API's clock counts, so the instant shown is the instant accepted.
create function gestion.cash_answer_due(p_session uuid) returns timestamptz
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select date_trunc('milliseconds', s.counted_at) + make_interval(hours => (select ps.cash_answer_hours from core.pricing_settings ps))
    from gestion.cash_sessions s
   where s.id = p_session and s.status = 'counted' and s.counted_millimes <> s.expected_at_count_millimes
$$;
revoke execute on function gestion.cash_answer_due(uuid) from public;

create or replace function gestion.cash_session_json(p_session uuid, p_at timestamptz, p_detail boolean default false) returns jsonb
  language plpgsql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  s gestion.cash_sessions;
  v_cutoff integer;
  v_oldest timestamptz;
  v_due timestamptz;
  v_totals jsonb;
  v_out jsonb;
begin
  select * into s from gestion.cash_sessions where id = p_session;
  if not found then raise exception 'cash session not found' using errcode = 'no_data_found'; end if;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest from gestion.cash_entries e where e.session_id = p_session;
  v_due := case when v_oldest is null then null else gestion.cash_due_at(v_oldest, v_cutoff) end;
  select jsonb_build_object(
           'total_millimes', coalesce(sum(e.collected_millimes), 0),
           'b2b_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2b'), 0),
           'b2c_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2c'), 0),
           'cod_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'cod'), 0),
           'freight_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'freight'), 0))
    into v_totals from gestion.cash_entries e where e.session_id = p_session;
  v_out := jsonb_build_object(
    'id', s.id,
    'driver', gestion.cash_party(s.driver_id),
    'status', s.status,
    'opened_at', gestion.cash_ts(s.opened_at),
    'handover_due_at', gestion.cash_ts(v_due),
    'late', s.status in ('open', 'declared') and v_due is not null and p_at >= v_due,
    'expected', v_totals,
    'ceilings', case when s.status = 'open'
                     then jsonb_build_object('b2b', gestion.cash_ceiling_json(s.driver_id, 'b2b'), 'b2c', gestion.cash_ceiling_json(s.driver_id, 'b2c')) end,
    'declared_millimes', s.declared_millimes,
    'declared_at', gestion.cash_ts(s.declared_at),
    'counted_millimes', s.counted_millimes,
    'counted_at', gestion.cash_ts(s.counted_at),
    'counted_by', gestion.cash_party(s.counted_by),
    'count_reason', s.count_reason,
    'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
    'driver_confirmed_at', gestion.cash_ts(s.driver_confirmed_at),
    'driver_agreed', s.driver_agreed,
    'driver_reason', s.driver_reason,
    'driver_answer_due_at', gestion.cash_ts(gestion.cash_answer_due(p_session)),
    'settled_without_driver', s.settled_without_driver,
    'resolution', case when s.resolved_by is not null then jsonb_build_object(
        'decision', s.resolved_decision, 'reason', s.resolution_reason, 'by', gestion.cash_party(s.resolved_by), 'at', gestion.cash_ts(s.resolved_at)) end,
    'escalation', case when s.escalated_by is not null then jsonb_build_object(
        'decision', 'unjustified', 'reason', s.escalation_reason, 'by', gestion.cash_party(s.escalated_by), 'at', gestion.cash_ts(s.escalated_at)) end,
    'receipts', coalesce((select jsonb_agg(jsonb_build_object('number', r.number, 'party', r.party, 'issued_at', gestion.cash_ts(r.issued_at)) order by r.number)
                            from gestion.cash_receipts r where r.session_id = p_session), '[]'::jsonb));
  if p_detail then
    v_out := v_out || jsonb_build_object('entries', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'mission_id', e.mission_id, 'tracking_number', o.tracking_number, 'parcel_id', e.parcel_id,
                                          'segment', e.segment, 'kind', e.kind, 'expected_millimes', e.expected_millimes,
                                          'collected_millimes', e.collected_millimes, 'reason', e.reason, 'collected_at', gestion.cash_ts(e.collected_at))
                       order by e.collected_at, e.id)
        from gestion.cash_entries e join core.orders o on o.id = e.order_id where e.session_id = p_session), '[]'::jsonb));
  end if;
  return v_out;
end $$;

create or replace function gestion.lock_cash_session(p_session uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  s gestion.cash_sessions;
  v_expected bigint;
begin
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, null);
  select * into s from gestion.cash_sessions where id = p_session;
  select coalesce(sum(e.collected_millimes), 0)::bigint into v_expected from gestion.cash_entries e where e.session_id = p_session;
  return jsonb_build_object('id', s.id, 'status', s.status, 'driver_id', s.driver_id, 'counted_by', s.counted_by,
    'declared_millimes', s.declared_millimes, 'counted_millimes', s.counted_millimes, 'expected_at_count_millimes', s.expected_at_count_millimes,
    'expected_millimes', v_expected, 'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
    'driver_answer_due_at', gestion.cash_ts(gestion.cash_answer_due(p_session)), 'driver_confirmed_at', gestion.cash_ts(s.driver_confirmed_at),
    'settled_without_driver', s.settled_without_driver,
    'totals', (select jsonb_build_object('total_millimes', coalesce(sum(e.collected_millimes), 0),
                 'b2b_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2b'), 0),
                 'b2c_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2c'), 0),
                 'cod_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'cod'), 0),
                 'freight_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'freight'), 0))
                 from gestion.cash_entries e where e.session_id = p_session));
end $$;

-- R702, T27: as 0035, and the late answer.
create or replace function gestion.confirm_cash_count(p_session uuid, p_from text, p_agree boolean, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  s gestion.cash_sessions;
  v_reason text := nullif(btrim(p_reason), '');
  v_to text;
  v_late boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['driver']);
  select * into s from gestion.cash_sessions where id = p_session;
  -- A late answer: the gap was settled without the driver, who has not answered yet. Any second answer is refused.
  v_late := s.status in ('escalated', 'closed') and s.settled_without_driver and s.driver_confirmed_at is null;
  if s.status is distinct from p_from or (s.status <> 'counted' and not v_late) then
    raise exception 'state conflict: session %', s.status using errcode = 'serialization_failure';
  end if;
  if p_agree is null or (not p_agree and v_reason is null) then raise exception 'a disagreement needs a reason' using errcode = 'invalid_parameter_value'; end if;
  v_to := case when v_late then s.status
               when p_agree and s.counted_millimes = s.expected_at_count_millimes then 'closed' else 'gapPending' end;
  update gestion.cash_sessions
     set status = v_to, driver_confirmed_at = p_at, driver_agreed = p_agree, driver_reason = v_reason,
         closed_at = case when v_late then closed_at when v_to = 'closed' then p_at end
   where id = p_session;
  insert into gestion.cash_receipts (session_id, party, issued_at) values (p_session, 'driver', p_at), (p_session, 'cashier', p_at);
  if v_to = 'gapPending' then
    perform gestion.cash_alert('cashGap', 'R703', 'accountant', s.driver_id, p_session::text,
      jsonb_build_object('gap_millimes', s.counted_millimes - s.expected_at_count_millimes, 'driver_agreed', p_agree),
      'cashGap:' || p_session, p_at);
  end if;
  -- Its own key: the alert of the count is already there, and a settled session would otherwise hide the disagreement.
  if v_late and not p_agree then
    perform gestion.cash_alert('cashGap', 'R703', 'accountant', s.driver_id, p_session::text,
      jsonb_build_object('gap_millimes', s.counted_millimes - s.expected_at_count_millimes, 'driver_agreed', false),
      'cashGapLate:' || p_session, p_at);
  end if;
  perform gestion.cash_audit(v_actor, v_role, 'cashConfirmed', p_session::text,
    jsonb_build_object('agree', p_agree, 'to', v_to, 'gap_millimes', s.counted_millimes - s.expected_at_count_millimes)
      || case when v_late then jsonb_build_object('late', true) else '{}'::jsonb end);
  return gestion.cash_session_json(p_session, p_at, false);
end $$;

drop function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz);
-- R704, DR29, CC2: as 0035. `p_without_driver` settles a `counted` gap whose delay is over; NULL is false.
create function gestion.resolve_cash_gap(p_session uuid, p_from text, p_decision text, p_reason text, p_at timestamptz,
                                        p_without_driver boolean default false) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  s gestion.cash_sessions;
  v_reason text := nullif(btrim(p_reason), '');
  v_without boolean := coalesce(p_without_driver, false);
  v_due timestamptz;
  v_extra jsonb := '{}';
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['accountant', 'management']);
  select * into s from gestion.cash_sessions c where c.id = p_session;
  if v_without then
    -- Only a counted gap whose delay is over: cash_answer_due is null for any other state and for a count with no gap.
    v_due := gestion.cash_answer_due(p_session);
    if s.status is distinct from p_from or v_due is null or p_at < v_due then
      raise exception 'state conflict: session %', s.status using errcode = 'serialization_failure';
    end if;
  elsif s.status is distinct from p_from or s.status not in ('gapPending', 'escalated') or (s.status = 'escalated' and v_role <> 'management') then
    raise exception 'state conflict: session %', s.status using errcode = 'serialization_failure';
  end if;
  if p_decision is null or p_decision not in ('justified', 'unjustified') then raise exception 'decision invalid' using errcode = 'invalid_parameter_value'; end if;
  if v_reason is null then raise exception 'a decision needs a reason' using errcode = 'invalid_parameter_value'; end if;
  if v_without then
    v_extra := jsonb_build_object('without_driver', true, 'reason', v_reason, 'counted_at', gestion.cash_ts(s.counted_at));
  end if;
  if p_decision = 'unjustified' and v_role = 'accountant' then
    update gestion.cash_sessions
       set status = 'escalated', escalated_by = v_actor, escalated_at = p_at, escalation_reason = v_reason,
           settled_without_driver = settled_without_driver or v_without
     where id = p_session;
    perform gestion.cash_alert('cashEscalated', 'R704', 'management', v_driver, p_session::text,
      jsonb_build_object('reason', v_reason), 'cashEscalated:' || p_session, p_at);
    perform gestion.cash_audit(v_actor, v_role, 'cashEscalated', p_session::text, jsonb_build_object('decision', p_decision) || v_extra);
  else
    update gestion.cash_sessions
       set status = 'closed', resolved_decision = p_decision, resolved_by = v_actor, resolved_at = p_at, resolution_reason = v_reason, closed_at = p_at,
           settled_without_driver = settled_without_driver or v_without
     where id = p_session;
    perform gestion.cash_audit(v_actor, v_role, 'cashResolved', p_session::text, jsonb_build_object('decision', p_decision, 'from', s.status) || v_extra);
  end if;
  return gestion.cash_session_json(p_session, p_at, false);
end $$;
revoke execute on function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz, boolean) from public;
grant execute on function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz, boolean) to fastgo_app;

create or replace function gestion.close_cash_alerts(p_at timestamptz) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  update gestion.staff_alerts a set handled_at = p_at
   where a.handled_at is null and a.entity = 'cash_session'
     and exists (
       select 1 from gestion.cash_sessions s
        where s.id = case when a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then a.entity_id::uuid end
          and case
                when a.kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted') then s.status not in ('open', 'declared')
                -- a late disagreement is raised on a session already settled: only a click closes it
                when a.kind = 'cashGap' then s.status in ('escalated', 'closed') and a.dedupe_key not like 'cashGapLate:%'
                when a.kind = 'cashEscalated' then s.status = 'closed'
                else false
              end);
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- R706: the weekly control says which gaps were settled without the driver -------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

create or replace function gestion.weekly_control(p_week date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_current date;
  v_result jsonb;
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' and a.role = 'management') then
    raise exception 'forbidden: not a reader of the weekly control' using errcode = 'insufficient_privilege';
  end if;
  if p_week is null or p_at is null or extract(isodow from p_week) <> 1 then
    raise exception 'p_week (a Monday) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  -- The Monday of the week of `p_at` in Tunis.
  v_current := date_trunc('week', p_at at time zone c_tz)::date;

  with items as (
    select i.kind, i.id from gestion.weekly_item_ids(p_week) i
  ), gaps as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'session_id', s.id,
             'driver', gestion.weekly_party(s.driver_id),
             'counted_at', gestion.payment_ts(s.counted_at),
             'counted_by', gestion.weekly_party(s.counted_by),
             'expected_millimes', s.expected_at_count_millimes,
             'counted_millimes', s.counted_millimes,
             'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
             'count_reason', s.count_reason,
             'driver_agreed', s.driver_agreed,
             'driver_confirmed_at', gestion.payment_ts(s.driver_confirmed_at),
             'driver_reason', s.driver_reason,
             'settled_without_driver', s.settled_without_driver,
             'status', s.status,
             'escalation', case when s.escalated_by is null then null else jsonb_build_object(
                 'decision', 'unjustified', 'reason', s.escalation_reason, 'by', gestion.weekly_party(s.escalated_by),
                 'at', gestion.payment_ts(s.escalated_at)) end,
             'resolution', case when s.resolved_by is null then null else jsonb_build_object(
                 'decision', s.resolved_decision, 'reason', s.resolution_reason, 'by', gestion.weekly_party(s.resolved_by),
                 'at', gestion.payment_ts(s.resolved_at)) end)
           -- The date that put the gap in the week (see `weekly_item_ids`).
           order by case when s.counted_millimes <> s.expected_at_count_millimes then s.counted_at else s.driver_confirmed_at end, s.id),
           '[]'::jsonb) as list
      from items i join gestion.cash_sessions s on s.id = i.id
     where i.kind = 'cashGap'
  ), canceled as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'payment_id', p.id,
             'invoice_id', p.invoice_id,
             'invoice_number', v.number,
             'amount_millimes', p.amount_millimes,
             'method', p.method,
             'reference', p.reference,
             'paid_on', p.paid_on,
             'entered_by', gestion.weekly_party(p.entered_by),
             'canceled_at', gestion.payment_ts(p.canceled_at),
             'canceled_by', gestion.weekly_party(p.canceled_by),
             'cancel_reason', p.cancel_reason)
           order by p.canceled_at, p.id), '[]'::jsonb) as list
      from items i join gestion.payments p on p.id = i.id join gestion.invoices v on v.id = p.invoice_id
     where i.kind = 'canceledPayment'
  ), notes as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'credit_note_id', c.id,
             'number', c.number,
             'invoice_id', c.invoice_id,
             'invoice_number', v.number,
             'total_millimes', c.total_millimes,
             'reason', c.reason,
             'proposed_by', gestion.weekly_party(c.proposed_by),
             'approved_by', gestion.weekly_party(c.approved_by),
             'issued_by', gestion.weekly_party(c.issued_by),
             'issued_at', gestion.payment_ts(c.issued_at))
           order by c.number), '[]'::jsonb) as list
      from items i join gestion.credit_notes c on c.id = i.id join gestion.invoices v on v.id = c.invoice_id
     where i.kind = 'creditNote'
  ), recent as (
    -- The 26 last ended weeks, newest first.
    select coalesce(jsonb_agg(jsonb_build_object(
             'week_start', to_char(w.day, 'YYYY-MM-DD'),
             'items', (select count(*) from gestion.weekly_item_ids(w.day)),
             'check', gestion.weekly_mark(w.day))
           order by w.day desc), '[]'::jsonb) as list
      from (select v_current - 7 * n as day from generate_series(1, 26) n) w
  ), accountants as (
    select count(*) as n from core.accounts a where a.role = 'accountant' and a.status = 'active' and a.kind = 'staff'
  )
  select jsonb_build_object(
    'week_start', to_char(p_week, 'YYYY-MM-DD'),
    'week_end', to_char(p_week + 6, 'YYYY-MM-DD'),
    'ended', p_week < v_current,
    'active_accountants', accountants.n,
    'required', accountants.n < 2,
    'check', gestion.weekly_mark(p_week),
    'cash_gaps', gaps.list,
    'canceled_payments', canceled.list,
    'credit_notes', notes.list,
    'recent_weeks', recent.list)
    into v_result
    from gaps cross join canceled cross join notes cross join recent cross join accountants;
  return v_result;
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
