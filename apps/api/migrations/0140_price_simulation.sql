-- XB5 (BO-14, R204, R206): the past orders that a price simulation prices again.
--
-- * Why a definer: management approves the grids (DR17) and reads the company's figures (DR02), but reads no order under RLS (DR03). The function
--   gives what a price depends on. It names no customer, and it gives the id and the tracking number only to a role that reads orders. It checks the caller
--   itself (42501 = 403). EXECUTE: `fastgo_app` only.
-- * Read only (stable). The API picks the grids and computes the prices with the rule of a quote.
-- * The days are Tunis days, both included (half open in UTC). A canceled order is left out: it brings no freight.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (packaging, surcharges, promo_code_id) on core.orders to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- `p_company`: the orders of one company. Null: every order but those of the companies `p_except` (they have a grid of their own).
create function core.orders_to_simulate(p_from date, p_to date, p_company uuid, p_except uuid[])
  returns table (id uuid, tracking_number text, created_at timestamptz, service text, departure_zone_id uuid, arrival_zone_id uuid,
                 fragile boolean, packaging boolean, surcharges jsonb, promo_code_id uuid, parcel_type text, weights integer[])
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  c_tz constant text := 'Africa/Tunis';
  v_reads_orders boolean := coalesce(core.staff_reads_orders(), false);
begin
  if not coalesce(core.actor_has('management', 'operations', 'admin'), false) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_except is null then
    raise exception 'p_from, p_to and p_except are required' using errcode = '22023';
  end if;
  return query
    select case when v_reads_orders then o.id end, case when v_reads_orders then o.tracking_number end, o.created_at, o.service,
           o.departure_zone_id, o.arrival_zone_id, o.fragile, o.packaging, o.surcharges, o.promo_code_id, p.parcel_type, p.weights
      from core.orders o
      left join lateral (select min(x.size) as parcel_type, array_agg(x.weight_declared_g order by x.position nulls last, x.id) as weights
                           from core.parcels x where x.order_id = o.id) p on true
     where o.created_at >= (p_from::timestamp at time zone c_tz)
       and o.created_at < ((p_to + 1)::timestamp at time zone c_tz)
       and o.status <> 'canceled'
       and case when p_company is null then o.owner_company_id is null or o.owner_company_id <> all (p_except)
                else o.owner_company_id = p_company end
     order by o.created_at desc, o.id desc;
end $$;

revoke execute on function core.orders_to_simulate(date, date, uuid, uuid[]) from public;
grant execute on function core.orders_to_simulate(date, date, uuid, uuid[]) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
