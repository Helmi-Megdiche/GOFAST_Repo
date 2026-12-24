-- QB1 (GES-08 first half, DR02): what a month did by delivery zone and by offer, for screen A30. Cost and margin are not here: they wait for the
-- pay rule of the drivers.
--
-- * Each figure keeps the rule of the screen it sits beside, so they agree: the orders and the revenue are those of `gestion.indicators` (0102),
--   the outcomes those of `core.promised_results` (0144), read by the delays report and by "Réussite et échecs".
-- * The zone is the delivery zone and the offer the one of the order, both as they are now, for all the figures.
-- * A credit note takes its order from its invoice, or from its claim when the invoice is a monthly one. With neither, no zone can be named: it
--   lowers the total only and is given apart, so the lines and that amount always add up to the revenue of `gestion.indicators`.
-- * Why a definer: as 0102. It returns totals only and checks the STORED role of the caller itself (DR02; 42501 = 403). One statement, so one
--   snapshot. EXECUTE: `fastgo_app` only.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- What the owner did not read yet: the place of an order, the names of the zones, and the rule of the outcomes.
grant select (arrival_zone_id, delivery_slot_end) on core.orders to fastgo_invoice_writer;
grant select (name, name_ar, name_en) on core.zones to fastgo_invoice_writer;
select set_config('role', 'fastgo_order_writer', true);
grant execute on function core.promised_results(timestamptz, timestamptz) to fastgo_invoice_writer;
select set_config('role', 'none', true);

-- `p_month` is the first day of the month.
create function gestion.indicators_breakdown(p_month date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_from timestamptz := p_month::timestamp at time zone c_tz;
  v_to timestamptz := (p_month + interval '1 month') at time zone c_tz;
  v_result jsonb;
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'accountant', 'admin')) then
    raise exception 'forbidden: not a reader of the indicators' using errcode = 'insufficient_privilege';
  end if;
  if p_month is null or p_at is null or extract(day from p_month) <> 1 then
    raise exception 'p_month (the first of a month) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;

  with credited as (
    select coalesce(i.source_order_id, k.order_id) as order_id, c.total_millimes
      from gestion.credit_notes c
      join gestion.invoices i on i.id = c.invoice_id
      left join core.tickets k on k.id = c.ticket_id
     where c.status = 'issued' and c.issued_at >= v_from and c.issued_at < v_to
  ), facts as (
    -- One row per thing counted, each about one order.
    select o.id as order_id, 'created' as kind, 0::bigint as millimes from core.orders o where o.created_at >= v_from and o.created_at < v_to
    union all
    select o.id, 'ended', 0 from core.orders o
     where o.status in ('delivered', 'partially_delivered') and o.ended_at >= v_from and o.ended_at < v_to
    union all
    select i.source_order_id, 'money', i.net_millimes from gestion.invoices i
     where i.period is null and i.issued_at >= v_from and i.issued_at < v_to
    union all
    select l.order_id, 'money', l.net_millimes from gestion.invoice_drafts d join gestion.invoice_draft_lines l on l.draft_id = d.id
     where d.period = to_char(p_month, 'YYYY-MM')
    union all
    select c.order_id, 'money', -c.total_millimes from credited c where c.order_id is not null
    union all
    -- The bounds of core.delays_report and core.results_report_orders.
    select p.order_id, p.result, 0 from core.promised_results(v_from, least(v_to, p_at)) p where p.result is not null
  ), apart as (
    select coalesce(sum(c.total_millimes), 0)::bigint as millimes from credited c where c.order_id is null
  ), lines as (
    -- The total, the zones and the offers in one pass: `grouping` tells the three apart, as a zone can be null.
    select o.arrival_zone_id as zone_id, o.service, grouping(o.arrival_zone_id) as no_zone, grouping(o.service) as no_service,
           coalesce(sum(f.millimes), 0)::bigint as revenue, count(*) filter (where f.kind = 'created') as created,
           count(*) filter (where f.kind = 'ended') as ended, count(*) filter (where f.kind = 'on_time') as on_time,
           count(*) filter (where f.kind = 'late') as late, count(*) filter (where f.kind = 'failed') as failed,
           count(*) filter (where f.kind = 'awaited') as awaited
      from facts f join core.orders o on o.id = f.order_id
     group by grouping sets ((o.arrival_zone_id), (o.service), ())
  ), written as (
    select l.zone_id, l.service, l.no_zone, l.no_service, l.revenue, l.created,
           jsonb_build_object(
             'orders_created', l.created, 'orders_delivered', l.ended,
             'revenue_millimes', l.revenue - case when l.no_zone = 1 and l.no_service = 1 then a.millimes else 0 end,
             'outcomes', jsonb_build_object('on_time', l.on_time, 'late', l.late, 'failed', l.failed, 'awaited', l.awaited)) as figures
      from lines l cross join apart a
  )
  select jsonb_build_object(
           'total', (select w.figures from written w where w.no_zone = 1 and w.no_service = 1),
           'unassigned_credit_notes_millimes', (select a.millimes from apart a),
           'by_zone', coalesce((select jsonb_agg(jsonb_build_object('zone_id', w.zone_id, 'name', z.name, 'name_ar', z.name_ar, 'name_en', z.name_en)
                                                   || w.figures
                                                 order by w.revenue desc, w.created desc, z.name nulls last, w.zone_id)
                                  from written w left join core.zones z on z.id = w.zone_id where w.no_zone = 0), '[]'::jsonb),
           'by_service', coalesce((select jsonb_agg(jsonb_build_object('service', w.service) || w.figures
                                                    order by w.revenue desc, w.created desc, w.service)
                                     from written w where w.no_service = 0), '[]'::jsonb))
    into v_result;
  return v_result;
end $$;

revoke execute on function gestion.indicators_breakdown(date, timestamptz) from public;
grant execute on function gestion.indicators_breakdown(date, timestamptz) to fastgo_app;

-- ---- ownership (at the end of the file) --------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.indicators_breakdown(date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
