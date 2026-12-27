-- WA5, WA8 (BO-11, DR19, R702, R407; PROVISIONAL, the cahier says nothing of either case).
--
-- * WA5, a driver who disappeared with parcels or cash: one act of Logistics or Admin, with a reason. `core.close_unreachable_driver` ends the
--   missions, marks the parcels "to recover" (`core.parcels.recover_from`; never lost automatically, DR11 stays two people), declares the open
--   cash as 0 handed over in the driver's place (the cashier counts it, the gap is decided as any other, nothing is written off) and closes the
--   access.
-- * WA8: a count with NO gap that the driver never confirms is closed by the worker after `cash_answer_hours`, "not confirmed by the driver".
--
-- Lock order of the close: assignment and acceptance take the order, then the account FOR SHARE (acceptance takes the account first). So the work
-- is released and the cash declared BEFORE the account is locked, and the account is locked NOWAIT: an assignment or an answer in flight makes the
-- close give up (409 `workChanged`), it never waits while it holds orders. Replaced functions come from their latest bodies.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') or not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer, fastgo_cash_writer, fastgo_driver_writer and fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the mark: who had the parcel when they disappeared -------------------------------------------------------------------------------------
alter table core.parcels
  add column recover_from uuid references core.accounts (id),
  -- a `returning` parcel keeps its state when it is recovered: without this, the last failure still says who carries it
  add column recovered_at timestamptz,
  add constraint parcels_recover_from check (recover_from is null or status = 'taken' or status = 'delivery_failed' or status = 'returning');
create index parcels_recover_from on core.parcels (recover_from) where recover_from is not null;
grant select (recover_from, recovered_at), update (recover_from, recovered_at) on core.parcels to fastgo_order_writer;
grant select (recover_from) on core.parcels to fastgo_cash_writer;
grant select (recover_from, recovered_at) on core.parcels to fastgo_readonly;
grant select (recover_from) on core.parcels to fastgo_public_reader;

-- R501: a try is a delivery the driver could not do; the mark of a disappearance is none. Any later change of state ends the mark (recovered,
-- lost, returned, handed over).
create or replace function core.parcels_count_attempts() returns trigger
  language plpgsql set search_path = pg_catalog, core as $$
begin
  if old.status is distinct from new.status then new.recovered_at := null; end if;
  if new.recover_from is not null and new.recover_from is distinct from old.recover_from then
    return new;
  end if;
  if old.status is distinct from new.status and new.recover_from is not distinct from old.recover_from then
    new.recover_from := null;
  end if;
  if old.status is distinct from 'delivery_failed' and new.status = 'delivery_failed' and new.attempts = old.attempts then
    new.attempts := old.attempts + 1;
  end if;
  return new;
end $$;

-- ---- cash (fastgo_cash_writer) --------------------------------------------------------------------------------------------------------------
alter table gestion.cash_sessions
  add column declared_by uuid references core.accounts (id),
  add constraint cash_sessions_declared_by check (declared_by is null or (declared_millimes is not null and declared_millimes = 0)),
  drop constraint cash_sessions_status_columns,
  -- As 0124, and a count with no gap may be closed with no answer of the driver (WA8); their late answer is then kept, agreed or not.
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
                            and (resolved_by is not null
                                 or (counted_millimes = expected_at_count_millimes and (driver_agreed is true or settled_without_driver)))
      else false end),
  drop constraint cash_sessions_without_driver,
  -- RV-23: as 0124 for a gap; without one, only a closed session that nobody resolved (WA8). `counted_millimes is not null` on its own.
  add constraint cash_sessions_without_driver check (not settled_without_driver or (
    counted_millimes is not null and case when counted_millimes <> expected_at_count_millimes
      then escalated_by is not null or resolved_by is not null
      else status = 'closed' and escalated_by is null and resolved_by is null end));
grant update (declared_by) on gestion.cash_sessions to fastgo_cash_writer;
-- the cash writer reads the name of whoever declared, as of the other parties of a session
alter policy cash_writer_select on core.accounts using (
  id = core.app_user_id()
  or exists (select 1 from gestion.cash_sessions s where accounts.id in (s.driver_id, s.counted_by, s.escalated_by, s.resolved_by, s.declared_by)));

grant create on schema core, gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- R702, RV-15, ONE reader of the delay of an answer: when the time of a count made at `p_counted_at` is over. Cut to the millisecond.
create function gestion.cash_answer_until(p_counted_at timestamptz) returns timestamptz
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select date_trunc('milliseconds', p_counted_at) + make_interval(hours => (select ps.cash_answer_hours from core.pricing_settings ps))
$$;
revoke execute on function gestion.cash_answer_until(timestamptz) from public;

create or replace function gestion.cash_answer_due(p_session uuid) returns timestamptz
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select gestion.cash_answer_until(s.counted_at)
    from gestion.cash_sessions s
   where s.id = p_session and s.status = 'counted' and s.counted_millimes <> s.expected_at_count_millimes
$$;
create or replace function gestion.driver_cash_open(p_driver uuid, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select exists (
    select 1 from gestion.cash_sessions s
     where s.driver_id = p_driver and s.status <> 'closed'
       and not (s.status = 'counted' and s.counted_millimes = s.expected_at_count_millimes
                and gestion.cash_answer_until(s.counted_at) <= p_at))
$$;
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
    'declared_by', gestion.cash_party(s.declared_by),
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
                                           else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled') and p.recover_from is null
                                                and not (p.status = 'at_depot' and p.attempts >= o.delivery_attempts_max) end) end
  union all
  select 'cod'::text, p.id, p.cod_millimes
    from core.parcels p
   where p.order_id = p_order and p_kind = 'delivery' and p.cod_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.parcel_id = p.id and e.kind = 'cod')
     and case when p_collected then p.status = 'handed_over'
              else p.status not in ('delivery_failed', 'handed_over', 'returning', 'returned', 'lost', 'canceled') and p.recover_from is null
                                                and not (p.status = 'at_depot' and p.attempts >= (select x.delivery_attempts_max from core.orders x where x.id = p.order_id)) end
$$;

-- WA5: the driver's open session, declared as 0 handed over by the staff member in their place. A session with no entry too: nothing else could
-- ever end it (the driver declares only what they collected), and 0 counted against 0 closes itself after the delay (WA8).
create function gestion.declare_unreachable_cash(p_driver uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.cash_actor();
  v_session uuid;
  v_total bigint;
begin
  if p_driver is null or p_at is null then raise exception 'p_driver and p_at are required' using errcode = 'null_value_not_allowed'; end if;
  if v_role not in ('logistics', 'admin') then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  perform gestion.cash_lock_driver(p_driver);
  select s.id into v_session from gestion.cash_sessions s where s.driver_id = p_driver and s.status = 'open' for update;
  if not found then return; end if;
  select coalesce(sum(e.collected_millimes), 0) into v_total from gestion.cash_entries e where e.session_id = v_session;
  update gestion.cash_sessions set status = 'declared', declared_millimes = 0, declared_at = p_at, declared_by = v_actor where id = v_session;
  perform gestion.cash_audit(v_actor, v_role, 'cashDeclaredForDriver', v_session::text,
    jsonb_build_object('expected_millimes', v_total, 'driver_id', p_driver));
end $$;

create function gestion.driver_session_open(p_driver uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, gestion, pg_temp as $$
  select exists (select 1 from gestion.cash_sessions s where s.driver_id = p_driver and s.status = 'open')
$$;

-- WA5, R407: logistics has parcels to get back. One alert per closing, closed by a click only.
create function gestion.parcels_recover_alert(p_driver uuid, p_parcels integer, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, gestion, pg_temp as $$
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, driver_id, details, dedupe_key, created_at)
  values ('parcelsToRecover', 'R407', 'logistics', 'driver', p_driver::text, p_driver, jsonb_build_object('parcels', p_parcels),
          'R407:recover:' || p_driver::text || ':' || (extract(epoch from p_at) * 1000000)::bigint, p_at)
  on conflict do nothing
$$;

-- WA5, R407: they were at a pickup. What they took or were paid there was never sent, so somebody asks the sender. Closed by a click only.
create function gestion.pickup_check_alert(p_mission uuid, p_order uuid, p_driver uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, gestion, pg_temp as $$
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, driver_id, details, dedupe_key, created_at)
  values ('pickupToCheck', 'R407', 'logistics', 'order', p_order::text, p_driver, '{}'::jsonb, 'R407:pickup:' || p_mission::text, p_at)
  on conflict do nothing
$$;

-- WA8: the worker closes a count with no gap whose driver let the delay pass. A gap is never touched: people decide it (R703 to R705).
create function gestion.close_unanswered_counts(p_at timestamptz) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  r record;
  v_done integer := 0;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  for r in select s.id, s.driver_id from gestion.cash_sessions s
            where s.status = 'counted' and s.counted_millimes = s.expected_at_count_millimes and gestion.cash_answer_until(s.counted_at) <= p_at
            order by s.driver_id, s.id loop
    perform gestion.cash_lock_driver(r.driver_id);
    -- under the lock, again: the driver may have answered meanwhile
    perform 1 from gestion.cash_sessions s
     where s.id = r.id and s.status = 'counted' and s.counted_millimes = s.expected_at_count_millimes for update;
    if not found then continue; end if;
    update gestion.cash_sessions set status = 'closed', settled_without_driver = true, closed_at = p_at where id = r.id;
    perform gestion.cash_audit(null, null, 'cashClosedUnconfirmed', r.id::text, jsonb_build_object('driver_id', r.driver_id));
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

revoke execute on function gestion.declare_unreachable_cash(uuid, timestamptz), gestion.driver_session_open(uuid),
  gestion.parcels_recover_alert(uuid, integer, timestamptz), gestion.pickup_check_alert(uuid, uuid, uuid, timestamptz),
  gestion.close_unanswered_counts(timestamptz) from public;
grant execute on function gestion.declare_unreachable_cash(uuid, timestamptz), gestion.driver_session_open(uuid),
  gestion.parcels_recover_alert(uuid, integer, timestamptz) to fastgo_driver_writer;
grant execute on function gestion.pickup_check_alert(uuid, uuid, uuid, timestamptz) to fastgo_order_writer;
grant execute on function gestion.close_unanswered_counts(timestamptz) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core, gestion from fastgo_cash_writer;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding', 'driverUnavailable', 'emailsHeld', 'ttnLookupRefused', 'smsHeld', 'parcelsToRecover', 'pickupToCheck'));

-- ---- the parcels (fastgo_order_writer) --------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.delivery_ready_parcels(p_order uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id from core.orders o join core.parcels p on p.order_id = o.id
   where o.id = p_order and o.status in ('picked_up', 'in_transit') and core.weight_price_open(p_order) is null
     and p.recover_from is null
     and (p.status = 'taken' or (p.status = 'at_depot' and p.attempts < o.delivery_attempts_max))
$$;

-- R503: no automatic return of a parcel nobody has.
create or replace function core.recipient_return_due(p_parcel uuid, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.parcels p
      join core.orders o on o.id = p.order_id
      join lateral (select x.id, x.occurred_at from core.mission_failures x where x.parcel_id = p.id
                     order by x.occurred_at desc, x.id desc limit 1) f on true
     where p.id = p_parcel and p.recover_from is null and p.status = 'delivery_failed' and p.attempts < o.delivery_attempts_max
       and f.occurred_at + make_interval(hours => o.recipient_answer_hours) <= p_at
       and not exists (select 1 from core.recipient_slot_choices c where c.parcel_id = p.id and c.failure_id = f.id))
$$;

drop function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer, integer, text);
create function core.parcel_next_step(p_status text, p_attempts integer, p_loss_open boolean, p_failed_at timestamptz, p_slot_start timestamptz,
                                      p_order_status text, p_answer_hours integer, p_keep_hours integer,
                                      p_attempts_max integer, p_price text, p_to_recover boolean)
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
                   when p_to_recover then 'recover'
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
revoke execute on function core.parcel_next_step(text, integer, boolean, timestamptz, timestamptz, text, integer, integer, integer, text, boolean) from public;

create or replace function core.parcel_facts(p_ids uuid[])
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
         from core.order_weight_prices w where w.id = core.weight_price_open(p.order_id)),
      p.recover_from is not null) n
   where p.id = any (p_ids)
$$;

create or replace function core.parcel_tab_members() returns table (tab text, parcel_id uuid)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select 'undelivered', p.id from core.parcels p
   where (p.status = 'delivery_failed' and p.recover_from is null)
      or (p.status = 'at_depot' and exists (select 1 from core.mission_failures x where x.parcel_id = p.id))
  union all
  select 'returning', p.id from core.parcels p where p.status = 'returning' and p.recover_from is null
  union all
  select 'to_recover', p.id from core.parcels p where p.recover_from is not null
  union all
  select 'at_depot', p.id from core.parcels p where p.status = 'at_depot'
  union all
  select 'lost_damaged', p.id from core.parcels p
   where p.status = 'lost'
      or exists (select 1 from core.loss_declarations d where d.parcel_id = p.id and d.validated_by is null)
      or exists (select 1 from core.tickets t where t.order_id = p.order_id and t.category = 'damage' and t.status <> 'resolved')
  union all
  select 'agent_validation', v.parcel_id from core.agent_validations v
   where v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id)
  union all
  -- R208 (RA9): the parcels GOFAST holds of an order whose price waits for the merchant or was refused
  select 'price_answer', p.id from core.order_weight_prices w join core.parcels p on p.order_id = w.order_id
   where w.status in ('pending', 'refused') and w.id = core.weight_price_open(w.order_id)
     and p.status in ('taken', 'at_depot', 'delivery_failed')
$$;
create or replace function core.parcel_detail(p_parcel uuid)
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
           'recover_from', (select jsonb_build_object('driver_id', a.id, 'name', coalesce(a.full_name, ''))
                              from core.accounts a where a.id = p.recover_from),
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
  select p.status, p.attempts, p.weight_declared_g, p.weight_measured_g, p.recover_from into v_parcel from core.parcels p where p.id = p_parcel;
  return jsonb_build_object(
    'order_id', v_order, 'order_status', v_status, 'parcel_status', v_parcel.status, 'attempts', v_parcel.attempts, 'attempts_max', v_attempts_max,
    'parcels', (select jsonb_agg(jsonb_build_object('id', p.id, 'status', p.status) order by p.id) from core.parcels p where p.order_id = v_order),
    'open_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p_parcel and d.validated_by is null),
    'pickup_open', exists (select 1 from core.missions m
                            where m.order_id = v_order and m.kind = 'pickup' and m.status in ('accepted', 'arrived') and m.end_reason is null),
    'to_recover', v_parcel.recover_from is not null,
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
    'parcels', coalesce((select jsonb_agg(jsonb_build_object('status', p.status, 'attempts', p.attempts, 'to_recover', p.recover_from is not null) order by p.id)
                           from core.parcels p where p.order_id = p_order), '[]'::jsonb));
end $$;

-- As 0154, and a delivery that someone else ended for the driver (WA5) is not a good one.
create or replace function core.mission_outcomes(p_driver uuid, p_from timestamptz, p_to timestamptz)
  returns table (mission_id uuid, driver_id uuid, order_id uuid, kind text, ok boolean, handed_at timestamptz, result_at timestamptz)
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  with done as (
    select m.id, m.driver_id, m.order_id, m.kind, m.end_reason, m.accepted_at, m.finished_at
      from core.missions m
     where m.status = 'finished' and m.driver_id is not null and (p_driver is null or m.driver_id = p_driver)
       and m.finished_at >= p_from
       and (m.end_reason is null or (m.kind = 'pickup' and m.end_reason = 'pickupFailed'))
  ), deliveries as (
    select d.id, d.driver_id, d.order_id, h.handed, h.last_at as handed_at,
           (h.handed > 0 and f.failed = 0 and l.lost = 0) as ok,
           greatest(h.last_at, f.last_at, l.last_at) as result_at
      from done d
     cross join lateral (select count(*) as handed, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.to_status = 'handed_over' and e.actor_id = d.driver_id
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) h
     cross join lateral (select count(*) as failed, max(x.occurred_at) as last_at from core.mission_failures x where x.mission_id = d.id) f
     cross join lateral (select count(*) as lost, max(e.occurred_at) as last_at from core.status_events e
                          where e.order_id = d.order_id and e.subject_type = 'parcel' and e.from_status = 'in_transit'
                            and (e.to_status = 'lost' or (e.to_status = 'delivery_failed' and e.actor_id is distinct from d.driver_id))
                            and e.occurred_at >= d.accepted_at and e.occurred_at <= d.finished_at) l
     where d.kind = 'delivery'
  )
  select d.id, d.driver_id, d.order_id, d.kind, d.end_reason is null, null::timestamptz, d.finished_at
    from done d where d.kind = 'pickup' and d.finished_at <= p_to
  union all
  -- No hand-over, failure or loss: `result_at` is null, so the row is left out.
  select v.id, v.driver_id, v.order_id, 'delivery', v.ok, v.handed_at, v.result_at
    from deliveries v
   where v.result_at >= p_from and v.result_at <= p_to
$$;

create or replace function core.move_parcel_apply(p_parcel uuid, p_from text, p_to text, p_order_from text, p_order_to text, p_reason_note text,
                                       p_at timestamptz, p_actor uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_status text;
  v_order_status text;
  v_attempts integer;
  v_at timestamptz;
  v_offer uuid;
  v_driver uuid;
  v_cash bigint;
  v_recover uuid;
begin
  select p.order_id into v_order from core.parcels p where p.id = p_parcel;
  if not found then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  if not ((p_to = 'at_depot' and p_from in ('taken', 'delivery_failed', 'lost')) or (p_to = 'returning' and p_from in ('at_depot', 'delivery_failed'))) then
    raise exception 'move refused: % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  -- R3, B5: a return carries a reason (free text, code NULL); the other moves need none.
  if p_to = 'returning' and coalesce(p_reason_note, '') = '' then
    raise exception 'reason required for a return' using errcode = 'invalid_parameter_value';
  end if;
  -- None of these moves finishes the order: its own state, or `in_transit`.
  if p_order_to is distinct from p_order_from and p_order_to is distinct from 'in_transit' then
    raise exception 'order outcome not producible by this move: %', p_order_to using errcode = 'invalid_parameter_value';
  end if;
  select p.status, p.attempts, p.recover_from into v_status, v_attempts, v_recover from core.parcels p where p.id = p_parcel;
  select o.status into v_order_status from core.orders o where o.id = v_order;
  if v_status is distinct from p_from or v_order_status is distinct from p_order_from then
    raise exception 'state conflict: parcel %, order %', v_status, v_order_status using errcode = 'serialization_failure';
  end if;
  -- WA5: a parcel nobody has does not leave for its sender
  if p_to = 'returning' and v_recover is not null then
    raise exception 'state conflict: the parcel is to recover' using errcode = 'serialization_failure';
  end if;
  -- the driver still has the pickup: the parcels are not at the depot
  if p_from = 'taken' and exists (select 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup'
                                    and m.status in ('accepted', 'arrived') and m.end_reason is null) then
    raise exception 'state conflict: the pickup is not finished' using errcode = 'serialization_failure';
  end if;
  v_at := core.history_time(v_order, p_at);
  perform set_config('app.at', v_at::text, true);
  -- R304, D8 (#493): a parcel that comes back to the depot joins the open delivery offer of its order. What that offer collects, before.
  if p_to = 'at_depot' and p_from in ('delivery_failed', 'lost') then
    select m.id, m.driver_id into v_offer, v_driver from core.missions m
     where m.order_id = v_order and m.kind = 'delivery' and m.status = 'proposed' and m.end_reason is null
       for update;
    if found then
      v_cash := coalesce((gestion.cash_offer(v_driver, v_order, 'delivery', p_at) ->> 'to_collect_millimes')::bigint, 0);
    end if;
  end if;
  update core.parcels set status = p_to where id = p_parcel;
  -- the trigger ends the mark
  if v_recover is not null then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (p_actor, (select a.role from core.accounts a where a.id = p_actor), 'parcel.recovered', 'parcel', p_parcel::text,
              jsonb_build_object('driver_id', v_recover, 'order_id', v_order));
  end if;
  -- the code dies when the parcel comes back to the depot: the next departure makes a new one (R401)
  if p_to = 'at_depot' then delete from core.delivery_codes c where c.parcel_id = p_parcel; end if;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
    values (v_order, 'parcel', p_parcel, p_from, p_to, p_actor, v_at, nullif(p_reason_note, ''));
  if p_order_to is distinct from p_order_from then
    update core.orders set status = p_order_to where id = v_order;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
      values (v_order, 'order', v_order, p_order_from, p_order_to, p_actor, v_at, case when p_order_to in ('returning', 'lost') then nullif(p_reason_note, '') end);
  end if;
  -- BOR6: the parcel passes through the depot, so a delivery offer nobody accepted is withdrawn and the order waits for a new one. The order
  -- is locked, as accept_mission and refuse_mission lock it first: the driver's answer and this exclude each other.
  -- An offer made once a parcel of the order had already passed through the depot is that new offer: it stays.
  if p_from = 'taken' then
    select m.id into v_offer from core.missions m
     where m.order_id = v_order and m.kind = 'delivery' and m.status = 'proposed' and m.end_reason is null
       and not exists (select 1 from core.status_events e
                        where e.order_id = v_order and e.subject_type = 'parcel' and e.subject_id <> p_parcel and e.to_status = 'at_depot'
                          and e.occurred_at <= m.offered_at)
       for update;
  elsif v_offer is not null then
    -- #493: withdrawn only if it now collects more AND R304 blocks the driver (an approval was for the smaller total). No gain, or a gain
    -- still allowed: it stays. An offer past its end that is still `proposed` is judged too: an accept may have read its clock just before.
    if not (coalesce((gestion.cash_offer(v_driver, v_order, 'delivery', p_at) ->> 'to_collect_millimes')::bigint, 0) > v_cash
            and gestion.cash_blocked_leg(v_driver, v_order, 'delivery', p_at) is not null) then
      v_offer := null;
    end if;
  end if;
  if v_offer is not null then
    update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = v_at where id = v_offer;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (v_order, 'mission', v_offer, 'proposed', 'finished', p_actor, v_at);
  end if;
  perform core.close_empty_delivery(v_order, v_at, p_actor);
  return jsonb_build_object('id', p_parcel, 'order_id', v_order, 'status', p_to, 'attempts', v_attempts);
end $$;

-- The parcels a driver still carries (the rule of 0185, written once: `driver_work_open` and the release of a disappeared driver). A parcel already
-- to recover from a disappeared driver is held by nobody.
create function core.parcels_held_by(p_driver uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select p.id from core.parcels p
            where p.recover_from is null and p.order_id in (select m.order_id from core.missions m where m.driver_id = p_driver)
              and p_driver = case
                    when p.status in ('taken', 'in_transit') then
                      (select m.driver_id from core.missions m
                        where m.order_id = p.order_id and m.kind = case p.status when 'taken' then 'pickup' else 'delivery' end
                          and m.status in ('accepted', 'arrived', 'finished') and m.end_reason is null
                        order by m.accepted_at desc nulls last, m.id desc limit 1)
                    when p.status = 'delivery_failed'
                      or (p.status = 'returning' and p.recovered_at is null
                          and (select e.from_status from core.status_events e
                                where e.subject_type = 'parcel' and e.subject_id = p.id and e.to_status = 'returning'
                                order by e.seq desc limit 1) = 'delivery_failed') then
                      (select m.driver_id from core.mission_failures f join core.missions m on m.id = f.mission_id
                        where f.parcel_id = p.id order by f.occurred_at desc, f.id desc limit 1)
                  end
$$;
revoke execute on function core.parcels_held_by(uuid) from public;

create or replace function core.driver_work_open(p_driver uuid) returns text[]
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select array_remove(array[
    case when exists (select 1 from core.missions m
                       where m.driver_id = p_driver and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
         then 'openMission' end,
    case when exists (select 1 from core.parcels_held_by(p_driver)) then 'parcelsHeld' end], null)
$$;

-- DR10, WA5: a parcel on its way back to the sender is found: it only stops being to recover.
create function core.recover_returning_parcel(p_parcel uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v jsonb;
  v_recover uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v := core.lock_parcel(p_parcel, 'incident');
  select p.recover_from into v_recover from core.parcels p where p.id = p_parcel;
  if v ->> 'parcel_status' <> 'returning' or v_recover is null then
    raise exception 'state conflict: parcel %', v ->> 'parcel_status' using errcode = 'serialization_failure';
  end if;
  update core.parcels set recover_from = null, recovered_at = p_at where id = p_parcel;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'parcel.recovered', 'parcel', p_parcel::text,
            jsonb_build_object('driver_id', v_recover, 'order_id', (v ->> 'order_id')::uuid));
  return jsonb_build_object('id', p_parcel, 'order_id', (v ->> 'order_id')::uuid, 'status', v ->> 'parcel_status', 'attempts', (v ->> 'attempts')::int);
end $$;
revoke execute on function core.recover_returning_parcel(uuid, timestamptz) from public;
grant execute on function core.recover_returning_parcel(uuid, timestamptz) to fastgo_app;

-- 0192's, without a parcel to recover: nobody can plan its next delivery yet
create or replace function core.recipient_link_apply(p_token_hash text, p_at timestamptz, p_locale text, p_landmark text, p_position jsonb,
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
                     where p.order_id = v_order and p.status = 'delivery_failed' and p.recover_from is null and p.attempts < v_attempts_max order by p.id loop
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

-- WA5: ends every mission of the driver and marks every parcel they still have. Internal: core.close_unreachable_driver calls it, after it checked
-- who asks. All the orders are locked first, in id order (then missions and parcels, as lock_parcel), before anything takes the driver's cash lock.
create function core.release_driver_work(p_driver uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_orders uuid[];
  v_order uuid;
  v_status text;
  v_held uuid[];
  v_at timestamptz;
  v_missions integer := 0;
  v_parcels integer := 0;
  v_m record;
  v_p record;
begin
  v_orders := array(
    select t.order_id from (
      select m.order_id from core.missions m
       where m.driver_id = p_driver and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null
      union
      select p.order_id from core.parcels p where p.id in (select core.parcels_held_by(p_driver))) t
     order by t.order_id);
  foreach v_order in array v_orders loop
    perform 1 from core.orders o where o.id = v_order for no key update;
    perform 1 from core.missions m where m.order_id = v_order order by m.id for no key update;
    perform 1 from core.parcels p where p.order_id = v_order order by p.id for no key update;
  end loop;
  foreach v_order in array v_orders loop
    v_at := core.history_time(v_order, p_at);
    -- before the missions end: a pickup taken back no longer says who carries its parcels
    v_held := array(select p.id from core.parcels p where p.order_id = v_order and p.id in (select core.parcels_held_by(p_driver)) order by p.id);
    for v_m in select m.id, m.kind, m.status from core.missions m
                where m.order_id = v_order and m.driver_id = p_driver and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null
                order by m.id loop
      v_missions := v_missions + 1;
      if v_m.kind = 'pickup' or v_m.status = 'proposed' then
        select o.status into v_status from core.orders o where o.id = v_order;
        -- no note: a note is part of the order's history
        perform core.unassign_mission(v_m.id, v_m.status, v_status,
          case when v_m.status = 'proposed' then v_status else 'confirmed' end,
          case when v_m.status = 'proposed' then 'withdrawn' else 'driverRemoved' end, null, v_at);
        if v_m.kind = 'pickup' and v_m.status = 'arrived' then perform gestion.pickup_check_alert(v_m.id, v_order, p_driver, p_at); end if;
      end if;
    end loop;
    -- the parcels on the road: not delivered, no try counted (the mark is set in the same update), no failure row (that needs a photo)
    for v_p in select p.id from core.parcels p where p.id = any (v_held) and p.status = 'in_transit' order by p.id loop
      perform set_config('app.at', v_at::text, true);
      update core.parcels set status = 'delivery_failed', recover_from = p_driver where id = v_p.id;
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
        values (v_order, 'parcel', v_p.id, 'in_transit', 'delivery_failed', v_actor, v_at);
    end loop;
    update core.parcels set recover_from = p_driver where id = any (v_held) and recover_from is null;
    v_parcels := v_parcels + cardinality(v_held);
    -- finishes the delivery under way (with the cash of what was handed over), or withdraws an offer with nothing left to leave
    perform core.close_empty_delivery(v_order, v_at, v_actor);
  end loop;
  return jsonb_build_object('missions', v_missions, 'parcels', v_parcels);
end $$;
revoke execute on function core.release_driver_work(uuid, timestamptz) from public;
grant execute on function core.release_driver_work(uuid, timestamptz) to fastgo_driver_writer;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the recipient link read (fastgo_public_reader): 0192's, without a parcel to recover ------------------------------------------------------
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
                                where p.order_id = o.id and p.status = 'delivery_failed' and p.recover_from is null), '[]'::jsonb),
           'choices', coalesce((select jsonb_agg(jsonb_build_object('parcel_id', c.parcel_id,
                                  'start_at', to_char(c.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'end_at', to_char(c.end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'chosen_at', to_char(c.chosen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.chosen_at, c.parcel_id)
                                 from core.recipient_slot_choices c
                                 join core.parcels p on p.id = c.parcel_id and p.order_id = o.id and p.status = 'delivery_failed' and p.recover_from is null
                                where c.failure_id = (select x.id from core.mission_failures x where x.parcel_id = p.id
                                                       order by x.occurred_at desc, x.id desc limit 1)), '[]'::jsonb),
           'position_shared_at', (select to_char(rp.shared_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                                    from core.recipient_positions rp where rp.order_id = o.id))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
$$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;

-- ---- the drivers (fastgo_driver_writer) -------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

-- The end of an access, the part both closings share. Internal: the caller holds the driver's lock and has checked who asks and what is open.
create function core.end_driver_access(p_driver uuid, p_role text, p_at timestamptz, p_details jsonb) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_device uuid;
  v_vehicle uuid;
  v_registration boolean;
begin
  delete from core.driver_phone_registrations r where r.driver_id = p_driver;
  v_registration := found;
  -- DR20: the phone, its sessions (driver_device_active) and the duty, as a removal by hand, with its line in the log
  select d.id into v_device from core.driver_devices d where d.driver_id = p_driver and d.removed_at is null;
  if found then perform core.remove_driver_device(v_device, p_at); end if;
  update core.driver_duty d set on_duty = false, since = greatest(p_at, coalesce(d.since, p_at)) where d.driver_id = p_driver and d.on_duty;
  update core.vehicles v set driver_id = null where v.driver_id = p_driver returning v.id into v_vehicle;
  if v_vehicle is not null then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (core.app_user_id(), p_role, 'vehicle.changed', 'vehicle', v_vehicle::text,
              jsonb_build_object('before', jsonb_build_object('driver_id', p_driver), 'after', jsonb_build_object('driver_id', null), 'typed', '[]'::jsonb));
  end if;
  -- the alerts that say this driver is away
  perform gestion.driver_unavailable_alert(p_driver, '{}'::date[], '{}'::date[], p_at);
  update core.accounts a
     set status = 'closed', closed_at = p_at, updated_at = p_at, sessions_valid_from = greatest(p_at, a.sessions_valid_from + interval '1 millisecond')
   where a.id = p_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), p_role, 'driver.access.closed', 'account', p_driver::text,
            jsonb_build_object('phone_removed', v_device is not null, 'registration_canceled', v_registration, 'vehicle_id', v_vehicle)
              || p_details);
end $$;
revoke execute on function core.end_driver_access(uuid, text, timestamptz, jsonb) from public;

create or replace function core.close_driver(p_driver uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_open text[];
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if (core.lock_driver(p_driver)).status = 'closed' then return; end if;
  -- The missions before the cash: a mission that ends meanwhile is seen as open, or its cash is.
  v_open := core.driver_work_open(p_driver);
  if gestion.driver_cash_open(p_driver, p_at) then v_open := v_open || 'openCashSession'::text; end if;
  if cardinality(v_open) > 0 then
    raise exception 'the driver has open work' using errcode = '55000', hint = array_to_string(v_open, ',');
  end if;

  perform core.end_driver_access(p_driver, v_role, p_at, '{}'::jsonb);
end $$;

-- DR19, WA5: closes the access of a driver who cannot be reached, whatever they still hold. Replay by state: an access already closed changes
-- nothing. Work given to them at the same moment: 55000 `workChanged`, nothing is written.
create function core.close_unreachable_driver(p_driver uuid, p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_reason text := nullif(btrim(p_reason), '');
  v_status text;
  v_work jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if v_reason is null or char_length(v_reason) > 500 then
    raise exception 'a reason of at most 500 characters is required' using errcode = 'invalid_parameter_value';
  end if;
  select a.status into v_status from core.accounts a where a.id = p_driver and a.role = 'driver' and a.phone_e164 is not null;
  if not found then raise exception 'driver not found' using errcode = 'no_data_found'; end if;
  if v_status = 'closed' then return; end if;

  v_work := core.release_driver_work(p_driver, p_at);
  perform gestion.declare_unreachable_cash(p_driver, p_at);
  -- the registration first (the order of lock_driver); the account without waiting (see the head of this file)
  perform 1 from core.driver_phone_registrations r where r.driver_id = p_driver for update;
  begin
    perform 1 from core.accounts a where a.id = p_driver for no key update nowait;
  exception when lock_not_available then
    raise exception 'the driver is being given work' using errcode = '55000', hint = 'workChanged';
  end;
  if (core.lock_driver(p_driver)).status = 'closed' then return; end if;
  if cardinality(core.driver_work_open(p_driver)) > 0 or gestion.driver_session_open(p_driver) then
    raise exception 'the driver was given work' using errcode = '55000', hint = 'workChanged';
  end if;
  -- no amount in the log of the account: Admin reads it and sees no cash (DR27)
  perform core.end_driver_access(p_driver, v_role, p_at,
    jsonb_build_object('unreachable', true, 'reason', v_reason, 'missions', v_work -> 'missions', 'parcels', v_work -> 'parcels'));
  if (v_work ->> 'parcels')::integer > 0 then
    perform gestion.parcels_recover_alert(p_driver, (v_work ->> 'parcels')::integer, p_at);
  end if;
end $$;
revoke execute on function core.close_unreachable_driver(uuid, text, timestamptz) from public;
grant execute on function core.close_unreachable_driver(uuid, text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
