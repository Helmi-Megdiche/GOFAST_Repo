-- XB4 (BO-17, DR32, DR02, T31): the reports "Clients" and "Satisfaction" of screen A29, and the notes in the drivers report.
--
-- * Definers for the reason of 0096: each checks the caller itself (42501 = 403) and is one statement, so one snapshot. EXECUTE: `fastgo_app`
--   only. No new grant: the owner `fastgo_order_writer` already reads every column used here.
-- * Counted as elsewhere, so the figures agree: the orders and the customers are those of core.orders_report (0096); the revenue and the returns are
--   those of core.customer_records (0108); a claim is a ticket that is not a contact request, as in core.drivers_report (0139); a rating is a
--   row of core.delivery_ratings (0145), dated by `rated_at`, as in core.driver_performance.
-- * The revenue is null for a role without DR02, nulled here and not only in the API.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The reports read by date alone, over all drivers and all claims.
create index delivery_ratings_rated_at on core.delivery_ratings (rated_at);
create index tickets_created_at on core.tickets (created_at);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the customers report -----------------------------------------------------------------------------------------------------------------
create function core.customers_report(p_from date, p_to date, p_customers int) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  -- DR02, the roles of `v_finance` in core.customer_records.
  v_finance boolean := core.actor_has('management', 'operations', 'accountant', 'admin');
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_customers is null then
    raise exception 'p_from, p_to and p_customers are required' using errcode = '22023';
  end if;

  with g as (
    select coalesce(o.owner_company_id, o.owner_account_id) as id,
           case when o.owner_company_id is null then 'person' else 'company' end as kind,
           count(*) as n, count(*) filter (where o.status = 'canceled') as canceled, count(*) filter (where o.status = 'returned') as returned,
           coalesce(sum(o.total_millimes) filter (where o.status <> 'canceled'), 0)::bigint as revenue
      from core.orders o
     where o.created_at >= (p_from::timestamp at time zone c_tz) and o.created_at < ((p_to + 1)::timestamp at time zone c_tz)
     group by 1, 2
  ), ranked as (
    -- The order of core.orders_report, so both reports name the same customers.
    select g.*, x.name, row_number() over (order by g.n desc, x.name nulls last, g.id) as rank
      from g
      left join core.companies c on g.kind = 'company' and c.id = g.id
      left join core.accounts a on g.kind = 'person' and a.id = g.id
     cross join lateral (select case when g.kind = 'company' then c.legal_name else a.full_name end as name) x
  ), figures as (
    -- The total (null), the named customers and the rest.
    select r.part, count(r.id) as customers,
           jsonb_build_object('orders', coalesce(sum(r.n), 0), 'canceled', coalesce(sum(r.canceled), 0), 'returned', coalesce(sum(r.returned), 0),
                              'revenue_millimes', case when v_finance then coalesce(sum(r.revenue), 0) end) as counts
      from (select ranked.*, rank > p_customers as part from ranked) r group by grouping sets ((r.part), ())
  )
  select jsonb_build_object(
           'total', (select jsonb_build_object('customers', f.customers) || f.counts from figures f where f.part is null),
           'by_customer', coalesce((select jsonb_agg(jsonb_build_object(
                                             'customer_id', r.id, 'kind', r.kind, 'name', r.name, 'orders', r.n, 'canceled', r.canceled,
                                             'returned', r.returned, 'revenue_millimes', case when v_finance then r.revenue end) order by r.rank)
                                      from ranked r where r.rank <= p_customers), '[]'::jsonb),
           'other_customers', coalesce(
             (select jsonb_build_object('customers', f.customers) || f.counts from figures f where f.part),
             jsonb_build_object('customers', 0, 'orders', 0, 'canceled', 0, 'returned', 0, 'revenue_millimes', case when v_finance then 0 end)))
    into v_body;
  return v_body;
end $$;

-- ---- the satisfaction report --------------------------------------------------------------------------------------------------------------
-- The ratings given and the claims opened in the period. `p_unit` cuts it into weeks (from Monday) or months, each kept inside the period.
create function core.satisfaction_report(p_from date, p_to date, p_at timestamptz, p_unit text) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_after timestamptz := p_from::timestamp at time zone c_tz;
  v_end timestamptz := (p_to + 1)::timestamp at time zone c_tz;
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null or p_unit is null or p_unit not in ('week', 'month') then
    raise exception 'p_from, p_to, p_at and p_unit are required' using errcode = '22023';
  end if;

  with ratings as materialized (
    select r.driver_id, r.rated_by, r.stars, r.tags, date_trunc(p_unit, r.rated_at at time zone c_tz)::date as slice
      from core.delivery_ratings r where r.rated_at >= v_after and r.rated_at < v_end and r.rated_at <= p_at
  ), claims as materialized (
    select t.category, date_trunc(p_unit, t.created_at at time zone c_tz)::date as slice
      from core.tickets t where t.category <> 'contact' and t.created_at >= v_after and t.created_at < v_end and t.created_at <= p_at
  ), slices as (
    select s::date as slice, greatest(s::date, p_from) as first_day,
           least((s + ('1 ' || p_unit)::interval)::date - 1, p_to) as last_day
      from generate_series(date_trunc(p_unit, p_from::timestamp), p_to::timestamp, ('1 ' || p_unit)::interval) s
  ), drivers as (
    select r.driver_id, count(*) as n, sum(r.stars) as stars from ratings r group by r.driver_id
  )
  select jsonb_build_object(
           'total', (select jsonb_build_object('ratings', count(*), 'stars_total', coalesce(sum(r.stars), 0),
                                               'by_customers', count(*) filter (where r.rated_by = 'customer'),
                                               'by_recipients', count(*) filter (where r.rated_by = 'recipient'),
                                               'claims', (select count(*) from claims)) from ratings r),
           'by_stars', (select jsonb_agg(jsonb_build_object('stars', s.stars, 'ratings', (select count(*) from ratings r where r.stars = s.stars))
                                         order by s.stars desc) from generate_series(1, 5) s(stars)),
           'by_tag', coalesce((select jsonb_agg(jsonb_build_object('tag', x.tag, 'ratings', x.n))
                                 from (select t.tag, count(*) as n from ratings r cross join lateral unnest(r.tags) t(tag) group by t.tag) x), '[]'::jsonb),
           'by_category', coalesce((select jsonb_agg(jsonb_build_object('category', x.category, 'claims', x.n))
                                      from (select c.category, count(*) as n from claims c group by c.category) x), '[]'::jsonb),
           'by_period', (select jsonb_agg(jsonb_build_object(
                                            'from', to_char(s.first_day, 'YYYY-MM-DD'), 'to', to_char(s.last_day, 'YYYY-MM-DD'),
                                            'ratings', coalesce(r.n, 0), 'stars_total', coalesce(r.stars, 0), 'claims', coalesce(c.n, 0))
                                          order by s.slice)
                           from slices s
                           left join (select slice, count(*) as n, sum(stars) as stars from ratings group by slice) r on r.slice = s.slice
                           left join (select slice, count(*) as n from claims group by slice) c on c.slice = s.slice),
           'by_driver', coalesce((select jsonb_agg(jsonb_build_object('driver_id', d.driver_id, 'name', a.full_name,
                                                                      'has_page', core.driver_listed(d.driver_id),
                                                                      'ratings', d.n, 'stars_total', d.stars)
                                                   order by d.n desc, a.full_name nulls last, d.driver_id)
                                    from drivers d left join core.accounts a on a.id = d.driver_id), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

-- ---- the notes in the drivers report ------------------------------------------------------------------------------------------------------
-- 0139's function with `ratings` and `stars_total` added, by the day of the rating. A driver rated in the period without a mission finished in it
-- is listed too, so the notes sum to those of the satisfaction report. `create or replace` keeps the owner and the grants.
create or replace function core.drivers_report(p_from date, p_to date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_body jsonb;
begin
  if core.app_role() is null or not core.staff_reads_reports() then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_at is null then
    raise exception 'p_from, p_to and p_at are required' using errcode = '22023';
  end if;

  with r as (
    select m.driver_id, 1 as mission, m.ok, m.kind, m.due_at, m.handed_at,
           m.kind = 'delivery' and exists (select 1 from core.tickets t where t.order_id = m.order_id and t.category <> 'contact') as claimed,
           null::smallint as stars
      from core.mission_results(null, p_from::timestamp at time zone c_tz,
             -- The last microsecond of the last day: the period is half open, the function takes both ends.
             least(((p_to + 1)::timestamp at time zone c_tz) - interval '1 microsecond', p_at)) m
    union all
    select x.driver_id, null, null, null, null, null, null, x.stars
      from core.delivery_ratings x
     where x.rated_at >= p_from::timestamp at time zone c_tz and x.rated_at < (p_to + 1)::timestamp at time zone c_tz and x.rated_at <= p_at
  ), figures as (
    -- One row per driver, and the total with a null driver.
    select r.driver_id,
           jsonb_build_object(
             'missions', count(r.mission), 'succeeded', count(*) filter (where r.ok),
             'deliveries', count(*) filter (where r.kind = 'delivery'),
             'deliveries_timed', count(r.due_at), 'deliveries_on_time', count(*) filter (where r.handed_at <= r.due_at),
             'deliveries_claimed', count(*) filter (where r.claimed),
             'ratings', count(r.stars), 'stars_total', coalesce(sum(r.stars), 0)) as counts,
           count(r.mission) as n
      from r group by grouping sets ((r.driver_id), ())
  )
  select jsonb_build_object(
           'total', (select f.counts from figures f where f.driver_id is null),
           'by_driver', coalesce((select jsonb_agg(jsonb_build_object('driver_id', f.driver_id, 'name', a.full_name,
                                                                      'has_page', core.driver_listed(f.driver_id)) || f.counts
                                                   order by f.n desc, a.full_name nulls last, f.driver_id)
                                    from figures f left join core.accounts a on a.id = f.driver_id
                                   where f.driver_id is not null), '[]'::jsonb))
    into v_body;
  return v_body;
end $$;

revoke execute on function core.customers_report(date, date, int) from public;
revoke execute on function core.satisfaction_report(date, date, timestamptz, text) from public;
grant execute on function core.customers_report(date, date, int) to fastgo_app;
grant execute on function core.satisfaction_report(date, date, timestamptz, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
