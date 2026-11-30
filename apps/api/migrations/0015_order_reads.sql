-- GH-120a: what the order read needs that a customer cannot read. The order says what cancelling would do right now (`cancel_option`), and
-- that depends on whether the driver has arrived at the pickup, which lives in core.missions (staff read only, 0004). One definer answers
-- with the arrival time and nothing else of the mission: never the driver, the position or the offer.
--
-- The rule for WHICH mission counts is the one of core.lock_order (0012): the latest pickup mission that is not refused, not expired and
-- not ended early. The rule for what the arrival MEANS is not here: the API gives the arrival to packages/domain (`cancelOption`).
--
-- Who may ask (RV-19, RV-20): read from the STORED account, never from the session claim. An active account, and an order that is its own
-- (or its company's), or a staff role that reads orders (the roles of core.staff_reads_orders). An order of someone else and an id that does not
-- exist give the same answer: no row, no error (no existence leak).
--
-- The array is capped at the maximum page of listOrders (the `limit` maximum of packages/contract/parameters.yaml, 100): the API passes one
-- page at most, so the cap cannot be reached from input; it only stops a caller from handing in an unbounded list.

create function core.pickup_arrivals(p_orders uuid[]) returns table (order_id uuid, arrived_at timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if cardinality(p_orders) > 100 then
    raise exception 'too many orders (at most 100)' using errcode = 'program_limit_exceeded';
  end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found then return; end if;
  return query
    select o.id,
           (select m.arrived_at from core.missions m
             where m.order_id = o.id and m.kind = 'pickup' and m.status not in ('refused', 'expired') and m.end_reason is null
             order by m.offered_at desc, m.created_at desc limit 1)
      from core.orders o
     where o.id = any (p_orders)
       and (o.owner_account_id = v_actor
            or o.owner_company_id = core.app_company_id()
            or v_role in ('agent', 'operations', 'logistics', 'customer_service', 'admin'));
end $$;

-- Execute rights first, while the migrator still owns the function; then the ownership (as in 0005, 0011 and 0012). The same owner as
-- lock_order, which already reads core.missions: no new role.
revoke execute on function core.pickup_arrivals(uuid[]) from public;
grant execute on function core.pickup_arrivals(uuid[]) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.pickup_arrivals(uuid[]) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
