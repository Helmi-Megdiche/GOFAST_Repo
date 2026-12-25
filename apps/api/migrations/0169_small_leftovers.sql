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
