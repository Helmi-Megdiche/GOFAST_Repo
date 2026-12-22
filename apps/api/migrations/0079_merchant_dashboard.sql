-- MER7 (PRO-04, PRO-05, EX11, P01, P04): the figures of the merchant space home.
--
-- One read, one definer owned by the NOLOGIN role of the invoices and the COD payouts: the cash of the drivers is not readable by a merchant (RLS of
-- 0035), so only sums leave this function, and only the caller's own company's (the session names it, never a parameter).
-- Every day is a day in Africa/Tunis. PROVISIONAL (MER7, cahier silent on what P01 counts): the definitions, written in the contract.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ONE statement, so ONE snapshot: a cash session counted or a payout prepared meanwhile moves money from one figure to another, never out of both.
create function gestion.merchant_dashboard(p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_company uuid := core.app_company_id();
  v_today date := (p_at at time zone c_tz)::date;
  v_first timestamptz;
  v_month timestamptz;
  v_tuesday date;
  v_body jsonb;
begin
  -- A NULL role or company is refused too (RV-23).
  if core.app_role() is distinct from 'merchant' or v_company is null then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_first := (v_today - 13)::timestamp at time zone c_tz;
  v_month := (v_today - 29)::timestamp at time zone c_tz;
  -- Days to the next Tuesday (isodow 2); today counts while the company has no payout for today.
  v_tuesday := v_today + ((9 - extract(isodow from v_today)::integer) % 7);
  if exists (select 1 from gestion.cod_payouts k where k.company_id = v_company and k.payout_on = v_tuesday) then
    v_tuesday := v_tuesday + 7;
  end if;

  with parcel as (
    select p.id, p.status, o.pickup_slot_start
      from core.orders o join core.parcels p on p.order_id = o.id
     where o.owner_company_id = v_company
  ), ended as (
    -- `handed_over` is final; a return can start again after a parcel was lost and found, so its first start in the span counts once.
    select e.subject_id as parcel_id, e.to_status, min(e.occurred_at) as at
      from core.status_events e join core.orders o on o.id = e.order_id
     where o.owner_company_id = v_company and e.subject_type = 'parcel' and e.to_status in ('handed_over', 'returning')
       and e.occurred_at >= v_month and e.occurred_at <= p_at
     group by e.subject_id, e.to_status
  ), reason as (
    select f.reason_code, count(*) as n
      from ended r
      cross join lateral (select x.reason_code from core.mission_failures x
                           where x.parcel_id = r.parcel_id and x.occurred_at <= r.at order by x.occurred_at desc, x.id desc limit 1) f
     where r.to_status = 'returning'
     group by f.reason_code
  ), cash as (
    select e.collected_millimes, e.collected_at, s.counted_at, p.status,
           exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id) as on_payout
      from gestion.cash_entries e
      join gestion.cash_sessions s on s.id = e.session_id
      join core.orders o on o.id = e.order_id
      join core.parcels p on p.id = e.parcel_id
     where e.kind = 'cod' and o.owner_company_id = v_company
  )
  select jsonb_build_object(
    'parcels', (select jsonb_build_object(
        'in_progress', count(*) filter (where status in ('to_collect', 'taken', 'at_depot', 'in_transit', 'delivery_failed', 'returning')),
        'to_collect_today', count(*) filter (where status = 'to_collect' and (pickup_slot_start at time zone c_tz)::date = v_today),
        'delivery_failed', count(*) filter (where status = 'delivery_failed')) from parcel),
    'deliveries_by_day', (select jsonb_agg(jsonb_build_object('date', to_char(d.day, 'YYYY-MM-DD'), 'delivered',
          (select count(*) from ended e where e.to_status = 'handed_over' and e.at >= v_first and (e.at at time zone c_tz)::date = d.day)) order by d.day)
        from (select v_today - g as day from generate_series(0, 13) g) d),
    'results_30d', (select jsonb_build_object('delivered', count(*) filter (where to_status = 'handed_over'),
                                              'returned', count(*) filter (where to_status = 'returning')) from ended),
    'return_reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason_code', reason_code, 'count', n) order by n desc, reason_code), '[]'::jsonb)
                         from reason),
    'cod', jsonb_build_object(
        'next_payout_on', to_char(v_tuesday, 'YYYY-MM-DD'),
        'to_prepare_millimes', (select coalesce(sum(collected_millimes), 0) from cash
                                 where counted_at is not null and status = 'handed_over' and not on_payout),
        'to_transfer_millimes', (select coalesce(sum(k.net_millimes), 0) from gestion.cod_payouts k
                                  where k.company_id = v_company and k.status = 'prepared'),
        'with_drivers_millimes', (select coalesce(sum(collected_millimes), 0) from cash where counted_at is null),
        'collected_week_millimes', (select coalesce(sum(collected_millimes), 0) from cash
                                     where collected_at >= ((v_tuesday - 7)::timestamp at time zone c_tz))))
    into v_body;
  return v_body;
end $$;

-- What the figures are made of (read only); 0063 and 0075 give the rest.
grant select (pickup_slot_start) on core.orders to fastgo_invoice_writer;
grant select (order_id, subject_type, subject_id, to_status, occurred_at) on core.status_events to fastgo_invoice_writer;
create policy invoice_writer_select on core.status_events for select to fastgo_invoice_writer using (true);
grant select (id, parcel_id, reason_code, occurred_at) on core.mission_failures to fastgo_invoice_writer;
create policy invoice_writer_select on core.mission_failures for select to fastgo_invoice_writer using (true);

revoke execute on function gestion.merchant_dashboard(timestamptz) from public;
grant execute on function gestion.merchant_dashboard(timestamptz) to fastgo_app;

-- ---- ownership of the definer (at the end of the file) -----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.merchant_dashboard(timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
