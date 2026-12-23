-- BO-15 (XA6, R302, R303, R304): automatic dispatch.
--
-- What: one setting, `auto_dispatch_lead_minutes` (NULL as the platform comes: off). Once set by request and approval, the worker makes the
-- FIRST offer of a waiting order from that many minutes before its window; the offers after a refusal or a timeout are the server's too,
-- whatever the setting. Each order is its own short transaction: the worker reads what to do (`core.dispatch_offers_due`, no lock), then calls
-- `core.dispatch_offer_order` once per order, which calls the ONE function that offers, `core.offer_next_driver`. `core.run_offer_timeouts`
-- keeps the expiry and the refusal alerts; the `noDriverFound` alerts are `core.run_no_driver_alerts`. A mission staff took back is marked
-- (`core.missions.taken_back`) and its order stays with them. A `large` parcel is never offered first by the server (no vehicle rule yet,
-- G-41). Every offer the server makes, or fails to make, is kept with why for every driver (`core.auto_dispatch_choices`, deleted after 90
-- days as positions, D9). The ranking of the
-- drivers gets their rough distance to the pickup, nearest first. Logistics is alerted (`noDriverFound`) when no driver is found.
-- Why: the dispatcher made every first offer by hand.
--
-- Also for the offers made again, whatever the setting: a driver with an unanswered offer on another order gets none meanwhile.
-- PROVISIONAL: the 10 minutes before the alert (mockups A01, A06; `noDriverAlertMinutes` in the API), the range 0 to 1440 of the setting.
--
-- Replaced functions, each from its latest body, changed only for this; each by its owner: `gestion.setting_rule` (0124), `gestion.order_alert`
-- (0129), `core.run_offer_timeouts` (0097),
-- `core.unassign_mission` (0099); `core.dispatch_ranked` (0048), `core.dispatch_drivers` (0117), `core.dispatch_queue` (0118) and
-- `core.dispatch_offers` (0099), these four dropped and created again (the result type or the arguments change). Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to fastgo_order_writer, fastgo_cash_writer and fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- what staff took back ------------------------------------------------------------------------------------------------------------------
-- Stored, not guessed: only core.unassign_mission sets it. The server's own withdrawals (depot passage, weight price, cash) leave it false.
alter table core.missions add column taken_back boolean not null default false;
-- Who ended the missions made before was not kept: every one of these counts as staff's, the careful side.
-- core.missions forces row-level security and the migrator has no policy on it (as 0033).
alter table core.missions no force row level security;
update core.missions set taken_back = true where end_reason in ('withdrawn', 'driverRemoved');
alter table core.missions force row level security;
grant select (taken_back), update (taken_back) on core.missions to fastgo_order_writer;
grant select (taken_back) on core.missions to fastgo_readonly;

-- ---- the setting ---------------------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column auto_dispatch_lead_minutes integer,
  add constraint pricing_settings_auto_dispatch_lead_minutes check (auto_dispatch_lead_minutes between 0 and 1440);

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
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (auto_dispatch_lead_minutes) on core.pricing_settings to fastgo_order_writer;
grant select (auto_dispatch_lead_minutes), update (auto_dispatch_lead_minutes) on core.pricing_settings to fastgo_invoice_writer;

-- ---- the alert kind ------------------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound'));

-- ---- the choices ---------------------------------------------------------------------------------------------------------------------------
create table core.auto_dispatch_choices (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  order_id uuid not null references core.orders (id),
  leg text not null check (leg in ('pickup', 'delivery')),
  outcome text not null check (outcome in ('offered', 'nobody')),
  mission_id uuid references core.missions (id),
  driver_id uuid references core.accounts (id),
  -- every active driver in rank order: driver_id, reasons, active_missions, distance_m, distance_precision, result. Ids, never names.
  candidates jsonb not null check (jsonb_typeof(candidates) = 'array'),
  decided_at timestamptz not null,
  constraint auto_dispatch_choices_offered check ((outcome = 'offered') = (mission_id is not null) and (outcome = 'offered') = (driver_id is not null))
);
create index auto_dispatch_choices_order on core.auto_dispatch_choices (order_id, seq desc);
create unique index auto_dispatch_choices_mission on core.auto_dispatch_choices (mission_id) where mission_id is not null;
alter table core.auto_dispatch_choices enable row level security;
alter table core.auto_dispatch_choices force row level security;
revoke all on core.auto_dispatch_choices from public;
-- the definers of fastgo_order_writer only (RV-21): no app login reads or writes it
grant select, insert, update (candidates) on core.auto_dispatch_choices to fastgo_order_writer;
create policy order_writer_select on core.auto_dispatch_choices for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.auto_dispatch_choices for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.auto_dispatch_choices for update to fastgo_order_writer using (true) with check (true);
-- the purge (D9: a distance says where a driver was), as the positions of 0046
grant select (id, decided_at) on core.auto_dispatch_choices to fastgo_worker;
grant delete on core.auto_dispatch_choices to fastgo_worker;
create policy worker_select_expired on core.auto_dispatch_choices for select to fastgo_worker
  using (decided_at < now() - interval '90 days');
create policy worker_delete_expired on core.auto_dispatch_choices for delete to fastgo_worker
  using (decided_at < now() - interval '90 days');

-- ---- the alert of an order -----------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

create or replace function gestion.order_alert(p_kind text, p_rule text, p_role text, p_order uuid, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  -- the executor is a definer with INSERT rights on the alerts: refuse anything but the five alerts of an order
  if (p_kind, p_rule, p_role) is distinct from ('missionRefusals', 'R303', 'logistics')
     and (p_kind, p_rule, p_role) is distinct from ('confirmationWaiting', 'R210', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('attemptsExhausted', 'R501', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('weightPriceWaiting', 'R208', 'agent')
     and (p_kind, p_rule, p_role) is distinct from ('noDriverFound', 'R303', 'logistics') then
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

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- staff take a mission back (as 0099, and marks it) ----------------------------------------------------------------------------------------
create or replace function core.unassign_mission(p_mission uuid, p_from text, p_order_from text, p_order_to text, p_reason text, p_reason_note text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_status text;
  v_kind text;
  v_mission_status text;
  v_end text;
  v_at timestamptz;
begin
  select m.order_id into v_order from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  perform core.assert_order_actor(v_order, 'assign');
  select o.status into v_status from core.orders o where o.id = v_order for no key update;
  select m.kind, m.status, m.end_reason into v_kind, v_mission_status, v_end from core.missions m where m.id = p_mission for no key update;
  if v_mission_status is distinct from p_from or v_status is distinct from p_order_from or v_end is not null then
    raise exception 'state conflict: mission %, order %', v_mission_status, v_status using errcode = 'serialization_failure';
  end if;
  if p_reason is null or p_reason not in ('withdrawn', 'driverRemoved') then
    raise exception 'reason refused: %', p_reason using errcode = 'invalid_parameter_value';
  end if;
  if (p_reason = 'withdrawn') is distinct from (p_from = 'proposed') then
    raise exception 'reason does not fit the state: % from %', p_reason, p_from using errcode = 'invalid_parameter_value';
  end if;
  if v_kind = 'delivery' then
    -- once accepted, the parcels are on the road: only an offer can be taken back, and the order does not move
    if not (p_reason = 'withdrawn' and p_order_from in ('picked_up', 'in_transit') and p_order_to = p_order_from) then
      raise exception 'move refused: delivery, order % to %', p_order_from, p_order_to using errcode = 'invalid_parameter_value';
    end if;
  elsif not ((p_reason = 'withdrawn' and p_order_from = 'confirmed' and p_order_to = 'confirmed')
          or (p_reason = 'driverRemoved' and p_order_from = 'assigned' and p_order_to = 'confirmed')) then
    raise exception 'move refused: order % to %', p_order_from, p_order_to using errcode = 'invalid_parameter_value';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  update core.missions set status = 'finished', end_reason = p_reason, finished_at = v_at, taken_back = true where id = p_mission;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'mission', p_mission, p_from, 'finished', v_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, v_actor, v_at, nullif(p_reason_note, ''));
  end if;
  return jsonb_build_object('mission_id', p_mission, 'order_id', v_order, 'status', 'finished', 'end_reason', p_reason, 'order_status', p_order_to);
end $$;

-- ---- the ranking: nearest first among equals -----------------------------------------------------------------------------------------------
drop function core.dispatch_ranked(uuid, timestamptz);
create function core.dispatch_ranked(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean, distance_m integer, distance_precision text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp
  -- the row estimates of the set functions make the planner compile this small query (JIT): tens of ms per call for nothing
  set jit = off as $$
declare
  v_window integer;
  v_to public.geography;
  v_precision text;
begin
  select s.driver_presence_seconds into v_window from core.pricing_settings s;
  -- the pickup only: the parcels of a delivery are at the depot, whose place is not in the data
  select coalesce(a.location, public.ST_PointOnSurface(z.area::public.geometry)::public.geography),
         case when a.location is not null then 'pin' else 'zone' end
    into v_to, v_precision
    from core.orders o
    left join core.addresses a on a.id = o.pickup_address_id
    left join core.zones z on z.id = coalesce(o.departure_zone_id, a.zone_id)
   where o.id = p_order and o.status = 'confirmed';
  return query
  -- materialized: R302 is judged once per driver, not once per use of its result
  with d as materialized (
    select a.id as driver_id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone,
           coalesce(u.on_duty, false) as on_duty, dv.last_seen_at, dv.platform as device_platform,
           (select count(*)::integer from core.missions m
             where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as active_missions,
           p.vehicle_kind, u.position_at,
           core.driver_block_reasons(a.id, p_order, p_at) as blocking,
           -- to 100 m: a rough figure, never a place
           (round(public.ST_Distance(public.ST_SetSRID(public.ST_MakePoint(pos.lng, pos.lat), 4326)::public.geography, v_to) / 100) * 100)::integer
             as distance
      from core.accounts a
      -- R305: a point of the current duty, and recent
      left join lateral (select x.lat, x.lng from core.driver_last_position(a.id) x
                          where x.taken_at >= p_at - make_interval(secs => v_window)) pos on true
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
      left join lateral (select x.last_seen_at, x.platform from core.driver_devices x
                          where x.driver_id = a.id and x.removed_at is null
                          order by x.last_seen_at desc nulls last, x.id limit 1) dv on true
     where a.role = 'driver' and a.status = 'active')
  select d.driver_id, d.name, d.phone, d.on_duty, d.last_seen_at, d.device_platform, d.active_missions, d.vehicle_kind, d.position_at,
         case when d.on_duty then array['onDuty', case when d.active_missions > 0 then 'busy' else 'free' end] else '{}'::text[] end || d.blocking,
         cardinality(d.blocking) = 0,
         d.distance, case when d.distance is not null then v_precision end
    from d
   order by (cardinality(d.blocking) = 0) desc, (d.active_missions > 0), d.active_missions, d.distance nulls last, d.name, d.driver_id;
end $$;
revoke execute on function core.dispatch_ranked(uuid, timestamptz) from public;

-- ---- what the pass does with a waiting order -----------------------------------------------------------------------------------------------
-- Since when a search of this leg counts: the last event of its latest mission (its end, once it ended). Null: no mission yet. Internal.
create function core.search_since(p_order uuid, p_leg text) returns timestamptz
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = p_order and e.subject_id = m.id), m.finished_at, m.offered_at)
    from core.missions m
   where m.order_id = p_order and m.kind = p_leg order by m.offered_at desc, m.created_at desc, m.id desc limit 1
$$;
revoke execute on function core.search_since(uuid, text) from public;

-- The one rule, read by the pass and by the queue. NULL: automatic dispatch is off. Internal.
create function core.auto_dispatch_state(p_order uuid, p_leg text, p_at timestamptz) returns text
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_lead integer;
  v_start timestamptz;
  v_end timestamptz;
  m record;
  v_again boolean;
  v_since timestamptz;
begin
  select s.auto_dispatch_lead_minutes into v_lead from core.pricing_settings s;
  if v_lead is null then return null; end if;
  select x.id, x.status, x.taken_back, x.expires_at, x.offered_at, x.finished_at into m from core.missions x
   where x.order_id = p_order and x.kind = p_leg order by x.offered_at desc, x.created_at desc, x.id desc limit 1;
  -- staff took it back: theirs until they offer it
  if m.taken_back then return 'manual'; end if;
  -- an offer with no end was never offered again by the server
  if m.status in ('refused', 'expired') and m.expires_at is null then return 'manual'; end if;
  -- the pickup driver still has parcels: people arrange the hand-over
  if p_leg = 'delivery' and exists (select 1 from core.parcels p
                                     where p.order_id = p_order and p.status = 'taken' and p.id in (select core.delivery_ready_parcels(p_order))) then
    return 'manual';
  end if;
  v_again := coalesce(m.status in ('refused', 'expired'), false);
  if p_leg = 'pickup' then
    select o.pickup_slot_start, o.pickup_slot_end into v_start, v_end from core.orders o where o.id = p_order;
  else
    select c.start_at, c.end_at into v_start, v_end
      from core.delivery_ready_parcels(p_order) as ready (id) cross join lateral core.recipient_window(ready.id) c
     order by c.start_at, ready.id limit 1;
  end if;
  -- R302 "suitable vehicle": GOFAST has not given the rule (G-41), so the server makes no FIRST offer with a large parcel that leaves
  if not v_again and exists (select 1 from core.parcels p where p.order_id = p_order and p.size = 'large'
                               and (p_leg = 'pickup' or p.id in (select core.delivery_ready_parcels(p_order)))) then
    return 'manual';
  end if;
  if v_end < p_at and not v_again then return 'slotOver'; end if;
  if v_start - make_interval(mins => v_lead) > p_at and not v_again then return 'later'; end if;
  -- `nobody`: the latest choice of the leg, made after the latest mission ended
  v_since := core.search_since(p_order, p_leg);
  if (select c.outcome = 'nobody' and (v_since is null or c.decided_at >= v_since) from core.auto_dispatch_choices c
       where c.order_id = p_order and c.leg = p_leg order by c.seq desc limit 1) then
    return 'nobody';
  end if;
  return 'searching';
end $$;
revoke execute on function core.auto_dispatch_state(uuid, text, timestamptz) from public;

-- ---- the offer the server makes ------------------------------------------------------------------------------------------------------------
-- Every active driver judged for one leg of an order: R302 and the ranking (dispatch_ranked), R304 (cash_offer), and who may not be asked.
-- The eligible ones first, then the others, each in rank order. No lock. Internal.
create function core.judge_drivers(p_order uuid, p_leg text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set jit = off as $$
begin
  return (
    with failed as (
      -- the last failed pickup (R502): who was asked before it may be asked again
      select f.offered_at, f.created_at, f.id from core.missions f
       where f.order_id = p_order and f.kind = 'pickup' and f.end_reason = 'pickupFailed'
       order by f.offered_at desc, f.created_at desc, f.id desc limit 1)
    select coalesce(jsonb_agg(jsonb_build_object(
             'driver_id', x.driver_id,
             'reasons', to_jsonb(x.reasons
                || case when k.cash is null then '{}'::text[] else array[k.cash] end
                || case when k.asked then array['alreadyAsked'] else '{}'::text[] end
                || case when k.pending then array['offerPending'] else '{}'::text[] end),
             'active_missions', x.active_missions, 'distance_m', x.distance_m, 'distance_precision', x.distance_precision,
             'result', case when x.eligible and k.cash is null and not k.asked and not k.pending then 'eligible' else 'excluded' end)
           order by (x.eligible and k.cash is null) desc, x.ordinality), '[]'::jsonb)
      from core.dispatch_ranked(p_order, p_at) with ordinality as x
     cross join lateral (
       select gestion.cash_offer(x.driver_id, p_order, p_leg, p_at) ->> 'blocked' as cash,
              case when p_leg = 'pickup'
                   then exists (select 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' and m.driver_id = x.driver_id
                                   and not exists (select 1 from failed f
                                                    where (m.offered_at, m.created_at, m.id) <= (f.offered_at, f.created_at, f.id)))
                   else exists (select 1 from core.delivery_refusals(p_order) d where d.driver_id = x.driver_id) end as asked,
              -- one open offer at a time, or one free driver would get every order and let them expire
              exists (select 1 from core.missions m where m.driver_id = x.driver_id and m.order_id <> p_order and m.status = 'proposed'
                         and m.end_reason is null
                         -- with no time limit set, the offers the server made still count; the delivery offered at the pickup does not
                         and (m.expires_at is not null
                              or exists (select 1 from core.auto_dispatch_choices h where h.mission_id = m.id))) as pending) k);
end $$;
revoke execute on function core.judge_drivers(uuid, text, timestamptz) from public;

-- Nobody to offer to: one row per series; a series starts anew after an offer or a mission. Internal.
create function core.keep_nobody(p_order uuid, p_leg text, p_list jsonb, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_last record;
  v_since timestamptz;
begin
  select x.id, x.outcome, x.candidates, x.decided_at into v_last from core.auto_dispatch_choices x
   where x.order_id = p_order and x.leg = p_leg order by x.seq desc limit 1;
  -- as auto_dispatch_state reads it: a row written while someone assigned the order (no lock here) must not hide the next search
  v_since := core.search_since(p_order, p_leg);
  if v_last.outcome = 'nobody' and (v_since is null or v_last.decided_at >= v_since) then
    -- rewritten only when the drivers or their reasons changed (distances and runs move all the time)
    if (select jsonb_agg(e - 'distance_m' - 'distance_precision' - 'active_missions' order by e ->> 'driver_id')
          from jsonb_array_elements(v_last.candidates) e)
       is distinct from
       (select jsonb_agg(e - 'distance_m' - 'distance_precision' - 'active_missions' order by e ->> 'driver_id')
          from jsonb_array_elements(p_list) e) then
      update core.auto_dispatch_choices set candidates = p_list where id = v_last.id;
    end if;
  else
    insert into core.auto_dispatch_choices (order_id, leg, outcome, candidates, decided_at)
      values (p_order, p_leg, 'nobody', p_list, p_at);
  end if;
end $$;
revoke execute on function core.keep_nobody(uuid, text, jsonb, timestamptz) from public;

-- R303: the next eligible driver of one leg of an order gets an app offer, and the choice is kept. The caller holds the order and the leg's
-- missions and has checked that the leg waits; `p_at` is the history time. Returns whether an offer was made. The one place that inserts an
-- automatic mission. Internal.
create function core.offer_next_driver(p_order uuid, p_leg text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_seconds integer;
  v_list jsonb;
  c record;
  v_driver uuid;
  v_chosen uuid;
  v_mission uuid;
  v_blocked text[];
  v_cash text;
  v_gone uuid[] := '{}';
begin
  select s.mission_offer_seconds into v_seconds from core.pricing_settings s;
  v_list := core.judge_drivers(p_order, p_leg, p_at);

  for c in select t.entry, (t.i - 1)::integer as i from jsonb_array_elements(v_list) with ordinality as t (entry, i)
            where t.entry ->> 'result' = 'eligible' order by t.i loop
    v_driver := (c.entry ->> 'driver_id')::uuid;
    -- the driver rows after the order and mission rows, as assign_mission does; the reasons are judged again under the lock
    perform 1 from core.accounts a where a.id = v_driver and a.status = 'active' and a.role = 'driver' for share;
    if not found then
      v_gone := v_gone || v_driver; -- no longer an active driver: not part of this choice
      continue;
    end if;
    perform 1 from core.driver_duty d where d.driver_id = v_driver for share;
    v_blocked := core.driver_block_reasons(v_driver, p_order, p_at);
    if cardinality(v_blocked) = 0 then
      v_cash := null;
      begin
        insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at)
          values (p_order, v_driver, p_leg, 'proposed', p_at, case when v_seconds is not null then p_at + make_interval(secs => v_seconds) end)
          returning id into v_mission;
        v_cash := gestion.cash_blocked_system(v_driver, v_mission, p_at);
        if v_cash is not null then raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304'; end if;
        v_chosen := v_driver;
      exception when sqlstate 'DR304' then
        v_blocked := array[v_cash];
      end;
    end if;
    if v_chosen is not null then
      v_list := jsonb_set(v_list, array[c.i::text, 'result'], '"chosen"');
      exit;
    end if;
    v_list := jsonb_set(v_list, array[c.i::text], c.entry || jsonb_build_object(
      'result', 'excluded', 'reasons', (c.entry -> 'reasons') || to_jsonb(v_blocked)));
  end loop;

  if cardinality(v_gone) > 0 then
    select coalesce(jsonb_agg(t.e order by t.i), '[]'::jsonb) into v_list
      from jsonb_array_elements(v_list) with ordinality as t (e, i) where (t.e ->> 'driver_id')::uuid <> all (v_gone);
  end if;

  if v_chosen is not null then
    perform set_config('app.at', p_at::text, true);
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, via)
      values (p_order, 'mission', v_mission, null, 'proposed', null, p_at, 'app');
    insert into core.auto_dispatch_choices (order_id, leg, outcome, mission_id, driver_id, candidates, decided_at)
      values (p_order, p_leg, 'offered', v_mission, v_chosen, v_list, p_at);
    -- no distance, no name
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (null, null, 'autoDispatchOffered', 'mission', v_mission::text, jsonb_build_object(
        'order_id', p_order, 'leg', p_leg, 'driver_id', v_chosen,
        'rank', (select t.i from jsonb_array_elements(v_list) with ordinality as t (e, i) where t.e ->> 'driver_id' = v_chosen::text),
        'considered', jsonb_array_length(v_list),
        'excluded', coalesce((select jsonb_object_agg(n.code, n.total) from (
            select r.code, count(*) as total
              from jsonb_array_elements(v_list) e cross join lateral jsonb_array_elements_text(e -> 'reasons') r (code)
             where e ->> 'result' = 'excluded' and r.code not in ('onDuty', 'free', 'busy')
             group by r.code) n), '{}'::jsonb)));
    return true;
  end if;

  perform core.keep_nobody(p_order, p_leg, v_list, p_at);
  return false;
end $$;
revoke execute on function core.offer_next_driver(uuid, text, timestamptz) from public;

-- ---- one order at a time ------------------------------------------------------------------------------------------------------------------
-- Whether the server has an offer to make for this leg: `p_again`, after a refused or expired offer that had an end (R303, whatever the
-- setting); else the first one (auto_dispatch_state). The one test of the list of the pass and of each order of it. Internal.
create function core.offer_due(p_order uuid, p_leg text, p_again boolean, p_at timestamptz) returns boolean
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_unanswered boolean;
begin
  select o.status into v_status from core.orders o where o.id = p_order;
  if p_leg = 'pickup' then
    if v_status is distinct from 'confirmed' or exists (select 1 from core.missions m
         where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) then
      return false;
    end if;
  elsif v_status is null or v_status not in ('picked_up', 'in_transit') or not core.delivery_waiting(p_order) then
    return false;
  end if;
  select m.status in ('refused', 'expired') and m.expires_at is not null into v_unanswered from core.missions m
   where m.order_id = p_order and m.kind = p_leg order by m.offered_at desc, m.created_at desc, m.id desc limit 1;
  if p_again then return coalesce(v_unanswered, false); end if;
  return not coalesce(v_unanswered, false) and coalesce(core.auto_dispatch_state(p_order, p_leg, p_at), '') in ('searching', 'nobody');
end $$;
revoke execute on function core.offer_due(uuid, text, boolean, timestamptz) from public;

-- The orders of one pass, in order: the offers to make again, then the first offers in the order of the dispatcher's queue. No lock.
create function core.dispatch_offers_due(p_at timestamptz) returns table (order_id uuid, leg text, again boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  return query
  select o.id, l.leg, true
    from core.orders o cross join (values ('pickup'), ('delivery')) as l (leg)
   where o.status in ('confirmed', 'picked_up', 'in_transit')
     and core.offer_due(o.id, l.leg, true, p_at)
   order by (l.leg = 'delivery'), o.id;
  -- off: nothing waits for a first offer
  if (select s.auto_dispatch_lead_minutes from core.pricing_settings s) is null then return; end if;
  return query
  select w.order_id, w.leg, false from core.dispatch_waiting() w
   where core.offer_due(w.order_id, w.leg, false, p_at)
   order by w.sort_slot, w.waiting_since, w.order_id;
end $$;
revoke execute on function core.dispatch_offers_due(timestamptz) from public;
grant execute on function core.dispatch_offers_due(timestamptz) to fastgo_worker;

-- One order, one short transaction: 'offered', 'nobody', or 'skipped' (another worker is at it, a row is held, or nothing is due any more).
-- The drivers are judged first without any lock: when none is eligible the order is never locked.
create function core.dispatch_offer_order(p_order uuid, p_leg text, p_again boolean, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_list jsonb;
begin
  if p_order is null or p_leg is null or p_again is null or p_at is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  -- one order at a time among all workers: it keeps one driver to one open offer
  if not pg_try_advisory_xact_lock(hashtextextended('autoDispatch', 0)) then return 'skipped'; end if;
  if not core.offer_due(p_order, p_leg, p_again, p_at) then return 'skipped'; end if;
  v_list := core.judge_drivers(p_order, p_leg, core.history_time(p_order, p_at));
  if not exists (select 1 from jsonb_array_elements(v_list) e where e ->> 'result' = 'eligible') then
    perform core.keep_nobody(p_order, p_leg, v_list, core.history_time(p_order, p_at));
    return 'nobody';
  end if;
  -- the order, then its missions (the lock order of assign_mission, accept_mission and refuse_mission)
  perform 1 from core.orders o where o.id = p_order for no key update skip locked;
  if not found then return 'skipped'; end if;
  perform 1 from core.missions m where m.order_id = p_order and m.kind = p_leg for no key update;
  -- everything again, under the locks
  if not core.offer_due(p_order, p_leg, p_again, p_at) then return 'skipped'; end if;
  if core.offer_next_driver(p_order, p_leg, core.history_time(p_order, p_at)) then return 'offered'; end if;
  return 'nobody';
end $$;
revoke execute on function core.dispatch_offer_order(uuid, text, boolean, timestamptz) from public;
grant execute on function core.dispatch_offer_order(uuid, text, boolean, timestamptz) to fastgo_worker;

-- ---- the expiry and the refusal alerts (as 0097; the offers made again are now one transaction each, above) -------------------------------
create or replace function core.run_offer_timeouts(p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alert integer;
  v_expired integer := 0;
  v_alerts integer := 0;
  v_skipped integer := 0;
  v_end timestamptz;
  v_at timestamptz;
  v_refused integer;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  -- BO-15: never while another worker expires or offers
  if not pg_try_advisory_xact_lock(hashtextextended('autoDispatch', 0)) then
    return jsonb_build_object('expired', 0, 'alerts', 0, 'skipped', 0);
  end if;
  select s.mission_refusals_alert into v_alert from core.pricing_settings s;

  -- a. the offers nobody answered. The order first, then the mission (the lock order of accept_mission and refuse_mission).
  for r in select m.id as mission_id, m.order_id from core.missions m
            where m.status = 'proposed' and m.end_reason is null and m.expires_at is not null and m.expires_at < p_at
            order by m.expires_at, m.id loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for no key update skip locked;
    continue when not found;
    select m.expires_at into v_end from core.missions m
     where m.id = r.mission_id and m.status = 'proposed' and m.end_reason is null and m.expires_at < p_at for update skip locked;
    continue when not found;
    -- the history reads in order: never before the last event of the order
    v_at := greatest(v_end, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = r.order_id), v_end));
    update core.missions set status = 'expired' where id = r.mission_id;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (r.order_id, 'mission', r.mission_id, 'proposed', 'expired', null, v_at);
    v_expired := v_expired + 1;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only: its savepoint is rolled back, the others go on
   end;
  end loop;

  -- c. the alert of R303
  if v_alert is not null then
    for r in select m.order_id, count(*)::integer as n
               from core.missions m join core.orders o on o.id = m.order_id
              where m.kind = 'pickup' and m.status in ('refused', 'expired') and m.expires_at is not null and o.status = 'confirmed'
              group by m.order_id having count(*) >= v_alert order by m.order_id loop
     begin
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', r.n),
                             'R303:' || r.order_id, p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1; -- this order only: its alert is tried again by the next pass
     end;
    end loop;
  end if;
  -- c'. the same alert for a delivery: the refusals since the last accepted delivery mission, once per such series
  if v_alert is not null then
    for r in select o.id as order_id from core.orders o
              where o.status in ('picked_up', 'in_transit')
                and exists (select 1 from core.missions m where m.order_id = o.id and m.kind = 'delivery' and m.status in ('refused', 'expired'))
              order by o.id loop
     begin
      select count(*)::integer into v_refused from core.delivery_refusals(r.order_id) d where d.expires_at is not null;
      continue when v_refused < v_alert;
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', v_refused),
                             'R303:' || r.order_id || ':delivery:' || (select count(*) from core.missions m
                                where m.order_id = r.order_id and m.kind = 'delivery' and m.accepted_at is not null), p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1;
     end;
    end loop;
  end if;
  return jsonb_build_object('expired', v_expired, 'alerts', v_alerts, 'skipped', v_skipped);
end $$;

-- ---- the noDriverFound alerts ------------------------------------------------------------------------------------------------------------
-- Raises the alert of a waiting order nobody was found for since p_alert_after_s, and closes the settled ones. Returns {alerts, closed,
-- skipped}. No order is locked: an alert raised as the order is taken is closed by the next pass.
create function core.run_no_driver_alerts(p_at timestamptz, p_alert_after_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  r record;
begin
  if p_at is null or p_alert_after_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  if (select s.auto_dispatch_lead_minutes from core.pricing_settings s) is not null then
    for r in select w.order_id, w.leg, k.key
               from core.dispatch_waiting() w
              cross join lateral (select 'R303:nobody:' || w.order_id || ':' || w.leg || ':' || (select count(*) from core.missions m
                       where m.order_id = w.order_id and m.kind = w.leg and m.accepted_at is not null) as key) k
              -- the latest choice first: it is cheap, and most orders stop here
              where (select c.outcome = 'nobody' and c.decided_at <= p_at - make_interval(secs => p_alert_after_s)
                       from core.auto_dispatch_choices c where c.order_id = w.order_id and c.leg = w.leg order by c.seq desc limit 1)
                and not exists (select 1 from gestion.staff_alerts a where a.dedupe_key = k.key)
                and core.auto_dispatch_state(w.order_id, w.leg, p_at) = 'nobody'
              order by w.sort_slot, w.waiting_since, w.order_id loop
     begin
      if gestion.order_alert('noDriverFound', 'R303', 'logistics', r.order_id, jsonb_build_object('leg', r.leg), r.key, p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1;
     end;
    end loop;
  end if;

  -- close: a driver accepted that leg since the alert (the key ends with the count of then), or the order no longer needs one. Also when off.
  update gestion.staff_alerts a set handled_at = p_at
   where a.handled_at is null and a.kind = 'noDriverFound' and a.entity = 'order'
     and case when a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
       (select count(*) from core.missions m
         where m.order_id = a.entity_id::uuid and m.kind = split_part(a.dedupe_key, ':', 4) and m.accepted_at is not null)
         > split_part(a.dedupe_key, ':', 5)::integer
       or not (exists (select 1 from core.dispatch_waiting() w
                        where w.order_id = a.entity_id::uuid and w.leg = split_part(a.dedupe_key, ':', 4))
               -- an offer not yet answered: the leg still needs a driver
               or exists (select 1 from core.missions m
                           where m.order_id = a.entity_id::uuid and m.kind = split_part(a.dedupe_key, ':', 4)
                             and m.status = 'proposed' and m.end_reason is null))
       else false end;
  get diagnostics v_closed = row_count;
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_no_driver_alerts(timestamptz, integer) from public;
grant execute on function core.run_no_driver_alerts(timestamptz, integer) to fastgo_worker;

-- ---- the dispatcher's reads ----------------------------------------------------------------------------------------------------------------
drop function core.dispatch_drivers(uuid, timestamptz);
create function core.dispatch_drivers(p_order uuid, p_at timestamptz)
  returns table (driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, active_missions integer,
                 vehicle_kind text, position_at timestamptz, reasons text[], eligible boolean, cash jsonb,
                 distance_m integer, distance_precision text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_leg text;
  v_reads boolean;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  select o.status into v_status from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.missions m
   where m.order_id = p_order and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'order already has an active mission' using errcode = '55000', hint = 'alreadyAssigned'; end if;
  if v_status <> 'confirmed' and not core.delivery_waiting(p_order) then
    raise exception 'order is not assignable' using errcode = '55000', hint = 'notAssignable';
  end if;
  v_leg := case when v_status = 'confirmed' then 'pickup' else 'delivery' end;
  select a.role <> 'admin' into v_reads from core.accounts a where a.id = core.app_user_id();
  return query
  select r.driver_id, r.name, r.phone, r.on_duty, r.last_seen_at, r.device_platform, r.active_missions, r.vehicle_kind, r.position_at,
         r.reasons || case when c.offer ->> 'blocked' is null then '{}'::text[] else array[c.offer ->> 'blocked'] end,
         r.eligible and c.offer ->> 'blocked' is null,
         case when v_reads then c.offer - 'blocked' end,
         r.distance_m, r.distance_precision
    from core.dispatch_ranked(p_order, p_at) with ordinality as r
   cross join lateral (select gestion.cash_offer(r.driver_id, p_order, v_leg, p_at) as offer) c
   order by (r.eligible and c.offer ->> 'blocked' is null) desc, r.ordinality;
end $$;
revoke execute on function core.dispatch_drivers(uuid, timestamptz) from public;
grant execute on function core.dispatch_drivers(uuid, timestamptz) to fastgo_app;

drop function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer);
create function core.dispatch_queue(p_zone uuid, p_service text, p_after_slot timestamptz, p_after_wait timestamptz, p_after_id uuid, p_limit integer,
                                    p_at timestamptz)
  returns table (order_id uuid, tracking_number text, service text, slot_start timestamptz, slot_end timestamptz,
                 departure_zone_id uuid, departure_zone_name text, arrival_zone_id uuid, arrival_zone_name text,
                 parcel_count integer, cod_total bigint, payment_mode text, fragile boolean, bulky boolean,
                 waiting_since timestamptz, refusals integer, cursor_slot text, cursor_wait text,
                 leg text, delivery_start timestamptz, delivery_end timestamptz, held_by jsonb,
                 auto_dispatch text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select o.id, o.tracking_number, o.service, o.pickup_slot_start, o.pickup_slot_end,
         w.departure_zone, dz.name, w.arrival_zone, az.name,
         p.n, p.cod, o.payment_mode, o.fragile, p.bulky,
         w.waiting_since,
         case when w.leg = 'pickup'
              then (select count(*)::integer from core.missions m where m.order_id = o.id and m.kind = 'pickup' and m.status in ('refused', 'expired'))
              else (select count(*)::integer from core.delivery_refusals(o.id)) end,
         to_char(w.sort_slot at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         to_char(w.waiting_since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         w.leg, w.delivery_start, w.delivery_end,
         -- R304: who still has the parcels of a delivery that waits (the driver of the pickup, not offered it or who refused it)
         case when w.leg = 'delivery' and exists (select 1 from core.parcels x
                                                   where x.order_id = o.id and x.status = 'taken' and x.id in (select core.delivery_ready_parcels(o.id)))
              then (select jsonb_build_object('driver_id', m.driver_id, 'name', coalesce(a.full_name, ''))
                      from core.missions m join core.accounts a on a.id = m.driver_id
                     where m.order_id = o.id and m.kind = 'pickup' and m.status = 'finished' and m.end_reason is null
                     order by m.offered_at desc, m.created_at desc, m.id desc limit 1) end,
         core.auto_dispatch_state(o.id, w.leg, p_at)
    from core.dispatch_waiting() w
    join core.orders o on o.id = w.order_id
    join core.zones dz on dz.id = w.departure_zone
    join core.zones az on az.id = w.arrival_zone
    -- a delivery carries only the parcels that can leave
    cross join lateral (
      select count(*)::integer as n, coalesce(sum(x.cod_millimes), 0)::bigint as cod, coalesce(bool_or(x.size = 'large'), false) as bulky
        from core.parcels x
       where x.order_id = o.id and (w.leg = 'pickup' or x.id in (select core.delivery_ready_parcels(o.id)))) p
   where (p_zone is null or w.cover_zone = p_zone)
     and (p_service is null or o.service = p_service)
     and (p_after_id is null or (w.sort_slot, w.waiting_since, o.id) > (p_after_slot, p_after_wait, p_after_id))
   order by w.sort_slot, w.waiting_since, o.id
   limit p_limit;
end $$;
revoke execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer, timestamptz) from public;
grant execute on function core.dispatch_queue(uuid, text, timestamptz, timestamptz, uuid, integer, timestamptz) to fastgo_app;

drop function core.dispatch_offers(timestamptz, timestamptz, uuid, integer);
create function core.dispatch_offers(p_at timestamptz, p_after_offered timestamptz, p_after_id uuid, p_limit integer)
  returns table (mission_id uuid, order_id uuid, tracking_number text, kind text, driver_name text, offered_at timestamptz,
                 expires_at timestamptz, cursor_offered text, automatic boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return query
  select m.id, m.order_id, o.tracking_number, m.kind,
         (select a.full_name from core.accounts a where a.id = m.driver_id and a.status <> 'closed'),
         m.offered_at, m.expires_at,
         to_char(m.offered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         exists (select 1 from core.auto_dispatch_choices c where c.mission_id = m.id)
    from core.missions m join core.orders o on o.id = m.order_id
   where m.status = 'proposed' and m.end_reason is null
     -- as accept_mission: at expires_at the offer is still on
     and (m.expires_at is null or m.expires_at >= p_at)
     and (p_after_id is null or (m.offered_at, m.id) > (p_after_offered, p_after_id))
   order by m.offered_at, m.id
   limit p_limit;
end $$;
revoke execute on function core.dispatch_offers(timestamptz, timestamptz, uuid, integer) from public;
grant execute on function core.dispatch_offers(timestamptz, timestamptz, uuid, integer) to fastgo_app;

-- GET /v1/dispatch/choices: why, per driver. Newest first, 50 at most. The names are those of today, not kept with the choice.
create function core.dispatch_choices(p_order uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform 1 from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
             'id', c.id, 'leg', c.leg, 'outcome', c.outcome,
             'decided_at', to_char(c.decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'mission_id', c.mission_id, 'driver_id', c.driver_id,
             'candidates', (select coalesce(jsonb_agg(t.e || jsonb_build_object('name',
                                     (select coalesce(a.full_name, '') from core.accounts a
                                       where a.id = (t.e ->> 'driver_id')::uuid and a.status <> 'closed')) order by t.i), '[]'::jsonb)
                              from jsonb_array_elements(c.candidates) with ordinality as t (e, i))) order by c.seq desc), '[]'::jsonb)
            from (select * from core.auto_dispatch_choices x where x.order_id = p_order order by x.seq desc limit 50) c);
end $$;
revoke execute on function core.dispatch_choices(uuid) from public;
grant execute on function core.dispatch_choices(uuid) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
