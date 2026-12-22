-- BOR9 (BO-17, DR32, T31): the orders report of screen A29.
--
-- * Why a definer: management and the accountant produce reports (DR32) but do not read orders under RLS. The function returns counts and the
--   customer names only: no amount, address or phone. It checks the caller itself (42501 = 403). EXECUTE: `fastgo_app` only.
-- * One statement, so one snapshot: the counts agree with each other.
-- * The days are Tunis days, both included (half open in UTC). Canceled orders count.
-- * A customer is named from the company or the account, never from `orders.sender_name`: a closed account stays without a name (R105).
-- * No new grant: the owner `fastgo_order_writer` already reads every column used here.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.orders_report(p_from date, p_to date, p_customers int) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_customers is null then
    raise exception 'p_from, p_to and p_customers are required' using errcode = '22023';
  end if;

  with o as materialized (
    select status, service, departure_zone_id, arrival_zone_id, owner_account_id, owner_company_id
      from core.orders
     where created_at >= (p_from::timestamp at time zone c_tz)
       and created_at < ((p_to + 1)::timestamp at time zone c_tz)
  ), zones as (
    select s.zone_id, z.name, z.name_ar, z.name_en, sum(s.pickup) as pickup, sum(s.delivery) as delivery
      from (select departure_zone_id as zone_id, 1 as pickup, 0 as delivery from o
            union all
            select arrival_zone_id, 0, 1 from o) s
      left join core.zones z on z.id = s.zone_id
     group by s.zone_id, z.name, z.name_ar, z.name_en
  ), customers as (
    select g.id, g.kind, g.n,
           case when g.kind = 'company' then c.legal_name else a.full_name end as name
      from (select coalesce(owner_company_id, owner_account_id) as id,
                   case when owner_company_id is null then 'person' else 'company' end as kind,
                   count(*) as n
              from o group by 1, 2) g
      left join core.companies c on g.kind = 'company' and c.id = g.id
      left join core.accounts a on g.kind = 'person' and a.id = g.id
  ), ranked as (
    select *, row_number() over (order by n desc, name nulls last, id) as rank from customers
  )
  select jsonb_build_object(
           'total', (select count(*) from o),
           'by_status', coalesce((select jsonb_agg(jsonb_build_object('status', status, 'orders', n))
                                    from (select status, count(*) as n from o group by status) s), '[]'::jsonb),
           'by_service', coalesce((select jsonb_agg(jsonb_build_object('service', service, 'orders', n))
                                     from (select service, count(*) as n from o group by service) s), '[]'::jsonb),
           'by_zone', coalesce((select jsonb_agg(jsonb_build_object(
                                         'zone_id', zone_id, 'name', name, 'name_ar', name_ar, 'name_en', name_en,
                                         'pickup_orders', pickup, 'delivery_orders', delivery)
                                       order by pickup desc, delivery desc, name nulls last, zone_id)
                                  from zones), '[]'::jsonb),
           'by_customer', coalesce((select jsonb_agg(jsonb_build_object(
                                             'customer_id', id, 'kind', kind, 'name', name, 'orders', n) order by rank)
                                      from ranked where rank <= p_customers), '[]'::jsonb),
           'other_customers', (select jsonb_build_object('customers', count(*), 'orders', coalesce(sum(n), 0))
                                 from ranked where rank > p_customers))
    into v_body;
  return v_body;
end $$;

revoke execute on function core.orders_report(date, date, int) from public;
grant execute on function core.orders_report(date, date, int) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
