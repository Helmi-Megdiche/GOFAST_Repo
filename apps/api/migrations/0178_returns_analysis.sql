-- PRO-09 (YC2): the returns of a merchant's company by reason, city of delivery and product.
--
-- A definer of the same owner as `gestion.merchant_dashboard` (0079), whose parcels and reasons it counts: over the same days the two agree. The
-- company is the session's, never a parameter. The days are days in Africa/Tunis. PROVISIONAL (cahier silent): GOFAST stores no product, so a
-- product is the content the merchant wrote on the order, compared without capitals, accents or repeated spaces.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (content) on core.orders to fastgo_invoice_writer;
select set_config('role', 'fastgo_account_writer', true);
grant execute on function gestion.search_key(text) to fastgo_invoice_writer;
select set_config('role', 'none', true);

-- ONE statement, so ONE snapshot: the total, the reasons and the two tables always add up.
create function gestion.returns_analysis(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  -- `\s` leaves the no-break spaces out.
  c_space constant text := '[\s\u00A0\u2007\u202F]+';
  c_rows constant integer := 20;
  v_company uuid := core.app_company_id();
  v_from timestamptz := p_from::timestamp at time zone c_tz;
  v_to timestamptz := (p_to + 1)::timestamp at time zone c_tz;
  v_body jsonb;
begin
  -- A NULL role or company is refused too (RV-23).
  if core.app_role() is distinct from 'merchant' or v_company is null then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = 'null_value_not_allowed';
  end if;

  with ended as (
    -- As 0079: a return can start again after a parcel was lost and found, so its first start in the period counts once.
    select e.subject_id as parcel_id, e.to_status, min(e.occurred_at) as at
      from core.status_events e join core.orders o on o.id = e.order_id
     where o.owner_company_id = v_company and e.subject_type = 'parcel' and e.to_status in ('handed_over', 'returning')
       and e.occurred_at >= v_from and e.occurred_at < v_to and e.occurred_at <= p_at
     group by e.subject_id, e.to_status
  ), counted as (
    select e.to_status = 'returning' as is_return, f.reason_code, o.arrival_zone_id as zone_id, o.id as order_id, o.created_at,
           nullif(gestion.search_key(btrim(regexp_replace(o.content, c_space, ' ', 'g'))), '') as product,
           nullif(regexp_replace(o.content, '^' || c_space || '|' || c_space || '$', '', 'g'), '') as content
      from ended e
      join core.parcels p on p.id = e.parcel_id
      join core.orders o on o.id = p.order_id
      left join lateral (select x.reason_code from core.mission_failures x
                          where e.to_status = 'returning' and x.parcel_id = e.parcel_id and x.occurred_at <= e.at
                          order by x.occurred_at desc, x.id desc limit 1) f on true
  ), reason as (
    select reason_code, count(*) as n from counted where reason_code is not null group by reason_code
  ), city as (
    select c.zone_id, count(*) filter (where not c.is_return) as delivered, count(*) filter (where c.is_return) as returned,
           -- The most frequent reason; `mode` skips the nulls and keeps the first code in order when two are equal.
           mode() within group (order by c.reason_code collate "C") as main_reason
      from counted c group by c.zone_id
  ), city_ranked as (
    select c.*, z.name, z.name_ar, z.name_en,
           row_number() over (order by c.returned desc, c.delivered, z.name nulls last, c.zone_id) as place
      from city c left join core.zones z on z.id = c.zone_id
     where c.returned > 0
  ), product as (
    select c.product, count(*) filter (where not c.is_return) as delivered, count(*) filter (where c.is_return) as returned,
           (array_agg(c.content order by c.created_at desc, c.order_id desc))[1] as content,
           mode() within group (order by c.reason_code collate "C") as main_reason
      from counted c group by c.product
  ), product_ranked as (
    select p.*, row_number() over (order by p.returned desc, p.delivered, p.product collate "C" nulls last) as place
      from product p
     where p.returned > 0
  )
  select jsonb_build_object(
    'total', (select jsonb_build_object('delivered', count(*) filter (where not is_return),
                                        'returned', count(*) filter (where is_return)) from counted),
    'reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason_code', reason_code, 'count', n) order by n desc, reason_code), '[]'::jsonb)
                  from reason),
    'without_reason', (select count(*) from counted where is_return and reason_code is null),
    'cities', (select jsonb_build_object(
        'rows', coalesce(jsonb_agg(jsonb_build_object('zone_id', zone_id, 'name', name, 'name_ar', name_ar, 'name_en', name_en,
                  'delivered', delivered, 'returned', returned, 'main_reason', main_reason) order by place) filter (where place <= c_rows),
                  '[]'::jsonb),
        'others', jsonb_build_object('count', count(*) filter (where place > c_rows),
                                     'returned', coalesce(sum(returned) filter (where place > c_rows), 0)))
        from city_ranked),
    'products', (select jsonb_build_object(
        'rows', coalesce(jsonb_agg(jsonb_build_object('content', content, 'delivered', delivered, 'returned', returned,
                  'main_reason', main_reason) order by place) filter (where place <= c_rows), '[]'::jsonb),
        'others', jsonb_build_object('count', count(*) filter (where place > c_rows),
                                     'returned', coalesce(sum(returned) filter (where place > c_rows), 0)))
        from product_ranked))
    into v_body;
  return v_body;
end $$;

revoke execute on function gestion.returns_analysis(date, date, timestamptz) from public;
grant execute on function gestion.returns_analysis(date, date, timestamptz) to fastgo_app;

-- ---- ownership of the definer (at the end of the file) -----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.returns_analysis(date, date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
