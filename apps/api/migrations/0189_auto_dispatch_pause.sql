-- ZA6 (BO-15, DR08, R303): a pause of automatic dispatch, and the refused orders of a round back into the offers.
--
-- What:
-- * `core.auto_dispatch_pauses`: one row per pause, at most one in force. One person (logistics, operations, admin) pauses and anyone of
--   those roles resumes; both are audited and each writes the live event `dispatch.pause`.
-- * While a pause is in force the server makes NO offer, first or again (`core.offer_due`, `core.dispatch_offers_due`). An offer already sent
--   is untouched: it can be accepted and still expires (`core.run_offer_timeouts`, whose `missionRefusals` alerts go on).
-- * `core.auto_dispatch_state` answers `paused` where it would answer `searching` or `nobody`. Its rules moved, unchanged, to
--   `core.auto_dispatch_plan`.
-- * `core.run_no_driver_alerts` also alerts, during a pause, an order the server would search, once nobody has had it for the usual delay.
--   Nobody searches it, so the pass keeps in `core.auto_dispatch_pause_waits` since when it would: whatever held the order before (its lead
--   time, a round, an offer), the delay counts from the first pass after that.
-- * A round no longer holds an order whose app offer, made after the stop joined the round, was refused or expired (`core.round_holds`):
--   it goes to the next driver (R303). `core.round_stops.joined_after` keeps the latest mission at the join, so no clock is compared.
-- PROVISIONAL (the cahier names no pause; the protective choice each time): the pause covers the offers made again after a refusal or a
-- timeout too, it never ends by itself, and the setting `auto_dispatch_lead_minutes` does not change. With the setting off no pause can start
-- (the offers after a refusal then go on, as before); a pause already in force stays, for them too.
--
-- Replaced functions, each from its latest body, changed only for this: `core.auto_dispatch_state` (0146), `core.offer_due` (0138),
-- `core.round_holds` (0138), `core.dispatch_offers_due` and `core.run_no_driver_alerts` (0132). Time is `p_at` (RV-08).
--
-- Locks: pause and resume take the advisory lock `autoDispatch`, the one of the worker's single-order offer and of the offer timeouts, before
-- reading the pause: they wait for an offer in flight, and once a pause has answered no offer can leave (`core.offer_due` is read again under
-- that lock).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the pauses ---------------------------------------------------------------------------------------------------------------------------
create table core.auto_dispatch_pauses (
  id uuid primary key default gen_random_uuid(),
  paused_at timestamptz not null,
  paused_by uuid not null references core.accounts (id),
  resumed_at timestamptz,
  resumed_by uuid references core.accounts (id),
  constraint auto_dispatch_pauses_resumed check ((resumed_at is null) = (resumed_by is null))
);
-- one pause in force at a time
create unique index auto_dispatch_pauses_in_force on core.auto_dispatch_pauses ((true)) where resumed_at is null;

alter table core.auto_dispatch_pauses enable row level security;
alter table core.auto_dispatch_pauses force row level security;
revoke all on core.auto_dispatch_pauses from public;
-- the definers of fastgo_order_writer only (RV-21): no app login reads or writes it
grant select, insert, update (resumed_at, resumed_by) on core.auto_dispatch_pauses to fastgo_order_writer;
create policy order_writer_select on core.auto_dispatch_pauses for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.auto_dispatch_pauses for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.auto_dispatch_pauses for update to fastgo_order_writer using (true) with check (true);

-- During a pause: the legs the server would search, and the first pass that saw each so. Emptied when no pause is in force.
create table core.auto_dispatch_pause_waits (
  order_id uuid not null references core.orders (id),
  leg text not null check (leg in ('pickup', 'delivery')),
  since timestamptz not null,
  primary key (order_id, leg)
);
alter table core.auto_dispatch_pause_waits enable row level security;
alter table core.auto_dispatch_pause_waits force row level security;
revoke all on core.auto_dispatch_pause_waits from public;
grant select, insert, delete on core.auto_dispatch_pause_waits to fastgo_order_writer;
create policy order_writer_select on core.auto_dispatch_pause_waits for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.auto_dispatch_pause_waits for insert to fastgo_order_writer with check (true);
create policy order_writer_delete on core.auto_dispatch_pause_waits for delete to fastgo_order_writer using (true);

-- ---- when a stop joined its round ----------------------------------------------------------------------------------------------------------
alter table core.round_stops add column joined_after uuid references core.missions (id);
-- The stops already there joined after the latest mission of now: their orders stay held. Both tables force row-level security and the
-- migrator has no policy on them (as 0132).
alter table core.round_stops no force row level security;
alter table core.missions no force row level security;
update core.round_stops s set joined_after = (select m.id from core.missions m
   where m.order_id = s.order_id and m.kind = s.leg order by m.offered_at desc, m.created_at desc, m.id desc limit 1);
alter table core.missions force row level security;
alter table core.round_stops force row level security;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.round_stop_joined() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  new.joined_after := (select m.id from core.missions m
     where m.order_id = new.order_id and m.kind = new.leg order by m.offered_at desc, m.created_at desc, m.id desc limit 1);
  return new;
end $$;
revoke execute on function core.round_stop_joined() from public;

-- A07: a waiting stop of an open round holds its leg, unless the latest mission of the leg was refused or expired, had an end, and was made
-- after the stop joined: the dispatcher offered it in the app, so the offer goes to the next driver (R303).
create or replace function core.round_holds(p_order uuid, p_leg text, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (
    select 1 from core.round_stops s join core.rounds r on r.id = s.round_id
      left join lateral (select m.id, m.status, m.expires_at from core.missions m
                          where m.order_id = p_order and m.kind = p_leg
                          order by m.offered_at desc, m.created_at desc, m.id desc limit 1) l on true
     where s.order_id = p_order and s.leg = p_leg and core.round_open(r.start_at, r.canceled_at, p_at)
       and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting'
       and not coalesce(l.status in ('refused', 'expired') and l.expires_at is not null and l.id is distinct from s.joined_after, false))
$$;

-- ---- the state ----------------------------------------------------------------------------------------------------------------------------
-- The rules of 0146, unchanged, whatever a pause says. NULL: automatic dispatch is off. Internal.
create function core.auto_dispatch_plan(p_order uuid, p_leg text, p_at timestamptz) returns text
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
  -- A07: a stop of an open round waits for this leg: the dispatcher gives the round
  if core.round_holds(p_order, p_leg, p_at) then return 'manual'; end if;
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
  -- GES-09: the first offer waits for the recurring round; an offer already refused goes to the next driver (R303)
  if p_leg = 'pickup' and not v_again and core.recurring_holds(p_order, p_at) then return 'recurring'; end if;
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
revoke execute on function core.auto_dispatch_plan(uuid, text, timestamptz) from public;

-- The one rule, read by the pass and by the queue. NULL: automatic dispatch is off. `paused`: the server would offer it, but for the pause.
-- Internal.
create or replace function core.auto_dispatch_state(p_order uuid, p_leg text, p_at timestamptz) returns text
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_state text := core.auto_dispatch_plan(p_order, p_leg, p_at);
begin
  if v_state in ('searching', 'nobody') and exists (select 1 from core.auto_dispatch_pauses a where a.resumed_at is null) then
    return 'paused';
  end if;
  return v_state;
end $$;

-- ---- no offer during a pause ----------------------------------------------------------------------------------------------------------------
create or replace function core.offer_due(p_order uuid, p_leg text, p_again boolean, p_at timestamptz) returns boolean
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_status text;
  v_unanswered boolean;
begin
  -- paused: no offer, first or again. The single-order offer reads this again under the lock of the pause.
  if exists (select 1 from core.auto_dispatch_pauses a where a.resumed_at is null) then return false; end if;
  -- A07: never offered, the first time or again, while an open round holds it
  if core.round_holds(p_order, p_leg, p_at) then return false; end if;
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

create or replace function core.dispatch_offers_due(p_at timestamptz) returns table (order_id uuid, leg text, again boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if exists (select 1 from core.auto_dispatch_pauses a where a.resumed_at is null) then return; end if;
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

create or replace function core.run_no_driver_alerts(p_at timestamptz, p_alert_after_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  v_paused boolean := false;
  r record;
begin
  if p_at is null or p_alert_after_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  if (select s.auto_dispatch_lead_minutes from core.pricing_settings s) is not null then
    v_paused := exists (select 1 from core.auto_dispatch_pauses a where a.resumed_at is null);
  end if;
  if v_paused then
    with due as materialized (
      select w.order_id, w.leg from core.dispatch_waiting() w where core.auto_dispatch_plan(w.order_id, w.leg, p_at) = 'searching'),
    gone as (
      delete from core.auto_dispatch_pause_waits x where not exists (select 1 from due d where d.order_id = x.order_id and d.leg = x.leg))
    insert into core.auto_dispatch_pause_waits (order_id, leg, since) select d.order_id, d.leg, p_at from due d on conflict do nothing;
  else
    delete from core.auto_dispatch_pause_waits;
  end if;
  if (select s.auto_dispatch_lead_minutes from core.pricing_settings s) is not null then
    for r in select w.order_id, w.leg, k.key
               from core.dispatch_waiting() w
              cross join lateral (select 'R303:nobody:' || w.order_id || ':' || w.leg || ':' || (select count(*) from core.missions m
                       where m.order_id = w.order_id and m.kind = w.leg and m.accepted_at is not null) as key) k
              -- the latest choice first: it is cheap, and most orders stop here
              where (exists (select 1 from core.auto_dispatch_pause_waits x where x.order_id = w.order_id and x.leg = w.leg
                                and x.since <= p_at - make_interval(secs => p_alert_after_s))
                     or ((select c.outcome = 'nobody' and c.decided_at <= p_at - make_interval(secs => p_alert_after_s)
                            from core.auto_dispatch_choices c where c.order_id = w.order_id and c.leg = w.leg order by c.seq desc limit 1)
                         and core.auto_dispatch_plan(w.order_id, w.leg, p_at) = 'nobody'))
                and not exists (select 1 from gestion.staff_alerts a where a.dedupe_key = k.key)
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

-- ---- the pause ------------------------------------------------------------------------------------------------------------------------------
-- The pause in force, or null.
create function core.auto_dispatch_pause() returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['agent', 'logistics', 'operations', 'admin']);
  return (
    select jsonb_build_object('id', p.id, 'paused_at', to_char(p.paused_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'paused_by_name', a.full_name)
      from core.auto_dispatch_pauses p join core.accounts a on a.id = p.paused_by
     where p.resumed_at is null);
end $$;

create function core.auto_dispatch_pause_audit(p_action text, p_pause uuid) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (core.app_user_id(), (select a.role from core.accounts a where a.id = core.app_user_id()), p_action, 'autoDispatchPause',
          p_pause::text, '{}'::jsonb)
$$;
revoke execute on function core.auto_dispatch_pause_audit(text, uuid) from public;

-- Answers the pause in force; already paused: writes nothing.
create function core.pause_auto_dispatch(p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_pause jsonb;
  v_id uuid;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  -- the worker's lock, before anything is read: an offer in flight ends first, and none leaves once this commits
  perform pg_advisory_xact_lock(hashtextextended('autoDispatch', 0));
  v_pause := core.auto_dispatch_pause();
  if v_pause is not null then return v_pause; end if;
  if (select s.auto_dispatch_lead_minutes from core.pricing_settings s) is null then
    raise exception 'automatic dispatch is off' using errcode = '55000', hint = 'autoDispatchOff';
  end if;
  insert into core.auto_dispatch_pauses (paused_at, paused_by) values (p_at, core.app_user_id()) returning id into v_id;
  perform core.auto_dispatch_pause_audit('autoDispatchPaused', v_id);
  return core.auto_dispatch_pause();
end $$;

-- Ends this pause; already over: writes nothing, whatever pause is in force now.
create function core.resume_auto_dispatch(p_pause uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_resumed timestamptz;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  if p_pause is null or p_at is null then raise exception 'every argument is required' using errcode = 'null_value_not_allowed'; end if;
  perform pg_advisory_xact_lock(hashtextextended('autoDispatch', 0));
  select p.resumed_at into v_resumed from core.auto_dispatch_pauses p where p.id = p_pause;
  if not found then raise exception 'pause not found' using errcode = 'no_data_found'; end if;
  if v_resumed is not null then return; end if;
  update core.auto_dispatch_pauses set resumed_at = p_at, resumed_by = core.app_user_id() where id = p_pause;
  perform core.auto_dispatch_pause_audit('autoDispatchResumed', p_pause);
end $$;

revoke execute on function core.auto_dispatch_pause(), core.pause_auto_dispatch(timestamptz), core.resume_auto_dispatch(uuid, timestamptz)
  from public;
grant execute on function core.auto_dispatch_pause(), core.pause_auto_dispatch(timestamptz), core.resume_auto_dispatch(uuid, timestamptz)
  to fastgo_app;

-- ---- the live event (as core.live_alert_enqueue of 0064) ------------------------------------------------------------------------------------
create function core.live_dispatch_pause_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object('name', 'dispatch.pause', 'data', jsonb_build_object('paused', new.resumed_at is null),
      'audience', jsonb_build_object('roles', '["agent", "operations", "logistics", "admin"]'::jsonb)));
  return null;
end $$;
revoke execute on function core.live_dispatch_pause_enqueue() from public;
-- The migrator creates the triggers; a trigger function needs no right of the login that writes.
grant execute on function core.live_dispatch_pause_enqueue(), core.round_stop_joined() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger auto_dispatch_pauses_live after insert or update on core.auto_dispatch_pauses
  for each row execute function core.live_dispatch_pause_enqueue();
create trigger round_stops_joined before insert on core.round_stops
  for each row execute function core.round_stop_joined();
