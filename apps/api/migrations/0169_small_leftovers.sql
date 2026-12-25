-- Small leftovers, one section per item: #537 item 1 (the cash of the drivers of a round), #416 (the claims of a company whose last member
-- closes the account), #397 second point (a link of the audit chain is checked where it is written). Each replaced function is its newest body,
-- changed only for this.

-- ---- #537 item 1 (BO-15 R304): the cash of the drivers of a round -----------------------------------------------------------------------------
-- `core.round_drivers` called `gestion.cash_offer` per driver and stop (41 drivers x 50 cash stops: seconds). The rule of R304 stays written
-- once: `cash_committed_lines` says which missions are committed and `cash_blocked_reason` compares; `cash_offer` (one driver, one leg) and
-- `cash_round_blocked` (one driver, many legs) both use the two.
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- The body of `cash_committed` (0118), every leg of both segments: what the driver's active missions will still bring in. An offer past its
-- end does not count. A started mission also counts the parcels handed over whose cash is recorded only when it finishes (cash in his hands,
-- not yet in `cash_held`); `order_cash_lines` leaves out every recorded entry, so nothing counts twice. The COD of a parcel still `taken` or
-- `at_depot` under a started delivery is not on the road with him.
create function gestion.cash_committed_lines(p_driver uuid, p_at timestamptz)
  returns table (segment text, order_id uuid, kind text, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select case when o.owner_company_id is not null then 'b2b' else 'b2c' end, m.order_id, m.kind, l.amount
    from core.missions m
    join core.orders o on o.id = m.order_id
   cross join lateral (
     select f.kind, f.parcel_id, f.amount from core.order_cash_lines(m.order_id, m.kind, false) f
      where not (m.kind = 'delivery' and m.status in ('accepted', 'arrived') and f.kind = 'cod'
                 and exists (select 1 from core.parcels p where p.id = f.parcel_id and p.status in ('taken', 'at_depot')))
     union
     select g.kind, g.parcel_id, g.amount from core.order_cash_lines(m.order_id, m.kind, true) g
      where m.status in ('accepted', 'arrived')) l
   where m.driver_id = p_driver and m.end_reason is null
     and (m.status in ('accepted', 'arrived') or (m.status = 'proposed' and (m.expires_at is null or m.expires_at >= p_at)))
$$;
revoke execute on function gestion.cash_committed_lines(uuid, timestamptz) from public;

-- Not the leg `p_order` + `p_kind`, the one being judged.
create or replace function gestion.cash_committed(p_driver uuid, p_segment text, p_order uuid, p_kind text, p_at timestamptz) returns bigint
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(sum(c.amount), 0)::bigint
    from gestion.cash_committed_lines(p_driver, p_at) c
   where c.segment = p_segment and not (c.order_id = p_order and c.kind = p_kind)
$$;

-- R304: what blocks a leg that collects cash; null when nothing does.
create function gestion.cash_blocked_reason(p_oldest timestamptz, p_cutoff integer, p_held bigint, p_committed bigint, p_to_collect bigint,
                                            p_ceiling bigint, p_at timestamptz) returns text
  language sql immutable set search_path = pg_catalog, gestion, pg_temp as $$
  select case when p_oldest is not null and p_at >= gestion.cash_due_at(p_oldest, p_cutoff) then 'cashNotRemitted'
              when p_held + p_committed + p_to_collect > p_ceiling then 'cashCeiling' end
$$;
revoke execute on function gestion.cash_blocked_reason(timestamptz, integer, bigint, bigint, bigint, bigint, timestamptz) from public;

-- The body of 0118, with the comparison in `cash_blocked_reason`.
create or replace function gestion.cash_offer(p_driver uuid, p_order uuid, p_kind text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_segment text;
  v_to_collect bigint;
  v_held bigint;
  v_committed bigint;
  v_ceiling bigint;
  v_cutoff integer;
  v_oldest timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select coalesce(sum(l.amount), 0) into v_to_collect from core.order_cash_lines(p_order, p_kind, false) l;
  if v_to_collect <= 0 then return null; end if;
  select case when o.owner_company_id is not null then 'b2b' else 'b2c' end into v_segment from core.orders o where o.id = p_order;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  v_held := gestion.cash_held(p_driver, v_segment);
  v_ceiling := gestion.cash_ceiling(v_segment);
  v_committed := gestion.cash_committed(p_driver, v_segment, p_order, p_kind, p_at);
  return jsonb_build_object('segment', v_segment, 'held_millimes', v_held, 'committed_millimes', v_committed,
    'to_collect_millimes', v_to_collect, 'ceiling_millimes', v_ceiling,
    'blocked', gestion.cash_blocked_reason(v_oldest, v_cutoff, v_held, v_committed, v_to_collect, v_ceiling, p_at));
end $$;

-- The `blocked` of `cash_offer` for one driver and many legs (`ord`: the place in the arrays). A leg that collects nothing has no row. What
-- does not depend on the leg is read once; the committed cash leaves out, for each leg, the missions of that leg only.
create function gestion.cash_round_blocked(p_driver uuid, p_orders uuid[], p_legs text[], p_at timestamptz)
  returns table (ord bigint, blocked text)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  return query
  with legs as materialized (
    select t.ord, t.order_id, t.leg, case when o.owner_company_id is not null then 'b2b' else 'b2c' end as segment, c.to_collect
      from unnest(p_orders, p_legs) with ordinality as t (order_id, leg, ord)
      join core.orders o on o.id = t.order_id
     cross join lateral (select coalesce(sum(l.amount), 0)::bigint as to_collect
                           from core.order_cash_lines(t.order_id, t.leg, false) l) c
     where c.to_collect > 0),
  committed as materialized (
    select c.segment, c.order_id, c.kind, sum(c.amount)::bigint as amount
      from gestion.cash_committed_lines(p_driver, p_at) c group by c.segment, c.order_id, c.kind),
  segments as materialized (
    select g.segment, gestion.cash_held(p_driver, g.segment) as held, gestion.cash_ceiling(g.segment) as ceiling,
           coalesce((select sum(c.amount) from committed c where c.segment = g.segment), 0)::bigint as committed
      from (select distinct x.segment from legs x) g),
  due as materialized (
    select (select min(e.collected_at) from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
             where s.driver_id = p_driver and s.status in ('open', 'declared')) as oldest,
           (select ps.cash_handover_cutoff_hour from core.pricing_settings ps) as cutoff)
  select l.ord, gestion.cash_blocked_reason(d.oldest, d.cutoff, g.held,
                  g.committed - coalesce((select c.amount from committed c where c.order_id = l.order_id and c.kind = l.leg), 0),
                  l.to_collect, g.ceiling, p_at)
    from legs l join segments g on g.segment = l.segment cross join due d;
end $$;
revoke execute on function gestion.cash_round_blocked(uuid, uuid[], text[], timestamptz) from public;
grant execute on function gestion.cash_round_blocked(uuid, uuid[], text[], timestamptz) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The body of 0163, with the cash read by `gestion.cash_round_blocked`: once per driver, not once per driver and stop.
create or replace function core.round_drivers(p_round uuid, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp set jit = off as $$
declare
  v_day date;
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  -- the Tunis day of the round, today if later
  select greatest((r.start_at at time zone 'Africa/Tunis')::date, (p_at at time zone 'Africa/Tunis')::date)
    into v_day from core.rounds r where r.id = p_round and r.canceled_at is null;
  if not found then
    raise exception 'round not found' using errcode = 'no_data_found';
  end if;
  return (
    -- `zone`: the only thing `core.driver_block_reasons` reads from the order (its body of 0097: keep the two the same). `n`: the place of
    -- the stop in the arrays given to `gestion.cash_round_blocked`.
    with stops as materialized (
      select s.order_id, s.leg,
             case when o.status in ('picked_up', 'in_transit') then coalesce(o.arrival_zone_id, ra.zone_id)
                  else coalesce(o.departure_zone_id, pa.zone_id) end as zone,
             row_number() over () as n
        from core.round_stops s
        join core.orders o on o.id = s.order_id
        left join core.addresses pa on pa.id = o.pickup_address_id
        left join core.recipients rc on rc.id = o.recipient_id
        left join core.addresses ra on ra.id = rc.address_id
       where s.round_id = p_round and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting'),
    zones as materialized (
      select zone, (array_agg(order_id))[1] as order_id from stops group by zone),
    listed as materialized (
      select array_agg(order_id order by n) as orders, array_agg(leg order by n) as legs from stops),
    drivers as (
      select a.id, coalesce(a.full_name, '') as name, coalesce(a.phone_e164, '') as phone, coalesce(u.on_duty, false) as on_duty, v.kind as vehicle_kind,
             (select count(*)::integer from core.missions m
               where m.driver_id = a.id and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null) as active_missions,
             exists (select 1 from gestion.driver_leave_days(a.id, v_day, v_day)) as on_leave,
             coalesce((select jsonb_agg(jsonb_build_object('reason', t.reason, 'stop_count', t.n) order by t.first, t.reason)
                         from (with judged as materialized (
                                 select z.zone, core.driver_block_reasons(a.id, z.order_id, p_at) as reasons from zones z)
                               select x.reason, count(*)::integer as n, min(x.i) as first
                                 from (select q.reason, q.i
                                         from stops s join judged j on j.zone is not distinct from s.zone
                                        cross join lateral unnest(j.reasons) with ordinality as q (reason, i)
                                        union all
                                       -- after the others of the same stop
                                       select c.blocked, cardinality(j.reasons) + 1
                                         from listed l
                                        cross join lateral gestion.cash_round_blocked(a.id, l.orders, l.legs, p_at) c
                                         join stops s on s.n = c.ord
                                         join judged j on j.zone is not distinct from s.zone) x
                                where x.reason is not null and x.reason not in ('positionLost', 'callOnly')
                                group by x.reason) t), '[]'::jsonb) as refusals
        from core.accounts a
        left join core.driver_duty u on u.driver_id = a.id
        left join core.vehicles v on v.driver_id = a.id
       where a.role = 'driver' and a.status = 'active')
    select coalesce(jsonb_agg(jsonb_build_object(
             'driver_id', d.id, 'name', d.name, 'phone', d.phone, 'on_duty', d.on_duty, 'vehicle_kind', d.vehicle_kind,
             'active_missions', d.active_missions, 'eligible', d.refusals = '[]'::jsonb, 'refusals', d.refusals,
             'on_leave', d.on_leave)
           order by (d.refusals = '[]'::jsonb) desc, d.on_duty desc, d.active_missions, d.name, d.id), '[]'::jsonb)
      from drivers d);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- #416 (R105, PRO-01): the claims of a company whose last active member closes ------------------------------------------------------------
-- PROVISIONAL (cahier silent: R105; G-26). Closing erases the name and the phone of the only person staff can answer, so an unresolved claim on
-- an order of the company blocks, whoever opened it, as for a private customer's own orders. With another active member left, nothing changes.
grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- The companies the signed-in person is the only active member of. For `close_account`, which holds their team locks (`team_close_lock`).
create function core.sole_member_companies() returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.company_id from core.company_members m
   where m.account_id = core.app_user_id() and m.removed_at is null
     and not exists (select 1 from core.company_members o join core.accounts a on a.id = o.account_id
                      where o.company_id = m.company_id and o.account_id <> m.account_id and o.removed_at is null and a.status = 'active')
$$;
revoke execute on function core.sole_member_companies() from public;
grant execute on function core.sole_member_companies() to fastgo_account_eraser;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;

-- The eraser reads the orders of those companies, and the claims on them: nothing else of another person.
grant select (owner_company_id) on core.orders to fastgo_account_eraser;
create policy eraser_select_company on core.orders for select to fastgo_account_eraser
  using (owner_company_id in (select core.sole_member_companies()));
create policy eraser_select_company on core.tickets for select to fastgo_account_eraser
  using (order_id is not null and exists (select 1 from core.orders o
                                           where o.id = order_id and o.owner_company_id in (select core.sole_member_companies())));

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- The body of 0088, with the company's claims in the open-claim check.
create or replace function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
  v_last_admin boolean;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- MER6: the company's team lock BEFORE the account row (the one lock order of the team writers above).
  v_last_admin := core.team_close_lock();
  -- B1: the account row first of the person's rows, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor)
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  if core.amount_due(v_actor) > 0 then return 'amountDue'; end if;
  -- GH-24 B3 (lead's ruling, PROVISIONAL until G-26): a claim this person opened that is not resolved blocks the close, like an active order.
  -- A resolved one does not. The messages are kept after the close (business data, G-26 "le reste gardé").
  if exists (select 1 from core.tickets t
              where t.status in ('open', 'to_complete')
                and (t.opened_by = v_actor
                     or (t.category <> 'contact' and exists (select 1 from core.orders o
                                  where o.id = t.order_id
                                    and (o.owner_account_id = v_actor
                                         or o.owner_company_id in (select core.sole_member_companies())))))) then
    return 'openClaim';
  end if;
  -- MER6 (PRO-01, EX12): the last admin of a company that still has other members names another one or removes them first.
  if v_last_admin then return 'lastAdmin'; end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;
  -- MER6: the answer of the invite that created this person belongs to the company's admin and leaves with its 24 h expiry (RV-18, #387).

  -- Q3: the person's own orders keep everything except the delivery instructions.
  update core.orders set delivery_instructions = '' where owner_account_id = v_actor and delivery_instructions <> '';

  -- S1: the saved rows that no order uses (also the ones "deleted" from the book, which only carry archived_at). A recipient used by an
  -- order, and an address used by an order (as its pickup address or as the address of its recipient), stay (Q1).
  update core.recipients r
     set name = null, phone_e164 = null, archived_at = coalesce(r.archived_at, v_at), erased_at = v_at
   where r.owner_account_id = v_actor and r.erased_at is null
     and not exists (select 1 from core.orders o where o.recipient_id = r.id);
  update core.addresses a
     set label = null, line = null, landmark = '', location = null, archived_at = coalesce(a.archived_at, v_at), erased_at = v_at
   where a.owner_account_id = v_actor and a.erased_at is null
     and not exists (select 1 from core.orders o where o.pickup_address_id = a.id)
     and not exists (select 1 from core.recipients r join core.orders o on o.recipient_id = r.id where r.address_id = a.id);

  update core.accounts
     set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
         status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
   where id = v_actor;
  return 'closed';
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;

-- ---- #397 second point (R805): a link is checked where it is written --------------------------------------------------------------------------
-- The worker login inserts into the chain: a link with the highest bigint would stop every later one. Only the link that follows the head
-- passes: the next number, the entry's fingerprint, and the chain value of `gestion.seal_audit_events` (0080: keep the two the same). Two
-- writers at once cannot both pass: both would take the same number, and the primary key refuses the second. Invoker rights: the writer of a
-- link reads the head and the fingerprint itself.
create function gestion.audit_seals_next_link() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  v_seq bigint;
  v_chain text;
  v_fingerprint text;
begin
  select s.seq, s.chain into v_seq, v_chain from gestion.audit_seals s order by s.seq desc limit 1;
  select e.fingerprint into v_fingerprint from gestion.audit_events e where e.id = new.event_id;
  if new.seq is distinct from coalesce(v_seq, 0) + 1
     or new.fingerprint is distinct from v_fingerprint
     or new.chain is distinct from
          encode(sha256(convert_to(coalesce(v_chain, '') || ':' || new.seq || ':' || new.fingerprint, 'UTF8')), 'hex') then
    raise exception 'audit_seals: not the next link of the chain' using errcode = 'check_violation';
  end if;
  new.sealed_at := now();
  return new;
end $$;
create trigger audit_seals_next_link before insert on gestion.audit_seals
  for each row execute function gestion.audit_seals_next_link();
