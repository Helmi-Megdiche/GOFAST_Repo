-- BOR10 (GES-04, DR02, R708): the basic indicators of screen A30.
--
-- * Why a definer: management and the accountant do not read orders under RLS, and the totals cross both schemas. The function returns totals only:
--   no name, address or phone. It checks the STORED role of the caller itself (DR02; 42501 = 403). EXECUTE: `fastgo_app` only.
-- * One statement, so one snapshot: an order that ends and its invoice, or a draft and the invoice made from it, are never seen halfway.
-- * R708: the COD is in `cod` only; no revenue figure reads a cash entry, a payment or a payout.
-- * PROVISIONAL (BOR10, cahier silent): what counts as volume and revenue, see `getIndicators` in the contract.
-- * No new grant: 0063 to 0094 already give `fastgo_invoice_writer` every column used here.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- `p_month` is the first day of the month. The month before is always the whole month.
create function gestion.indicators(p_month date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_today date;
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
  v_today := (p_at at time zone c_tz)::date;

  with months as (
    select m.day, to_char(m.day, 'YYYY-MM') as period, (m.day::timestamp at time zone c_tz) as t_from,
           ((m.day + interval '1 month') at time zone c_tz) as t_to
      from (values (p_month), ((p_month - interval '1 month')::date)) m (day)
  ), figures as (
    select m.day, m.period,
           (select count(*) from core.orders o where o.created_at >= m.t_from and o.created_at < m.t_to) as created,
           (select count(*) from core.orders o
             where o.status in ('delivered', 'partially_delivered') and o.ended_at >= m.t_from and o.ended_at < m.t_to) as delivered,
           -- `period is null`: the invoice of one order. A monthly invoice (0072) is counted by its draft lines, in the month it bills.
           (select coalesce(sum(i.net_millimes), 0)::bigint from gestion.invoices i
             where i.period is null and i.issued_at >= m.t_from and i.issued_at < m.t_to) as invoiced,
           (select coalesce(sum(l.net_millimes), 0)::bigint from gestion.invoice_drafts d join gestion.invoice_draft_lines l on l.draft_id = d.id
             where d.period = m.period) as monthly,
           (select coalesce(sum(c.total_millimes), 0)::bigint from gestion.credit_notes c
             where c.status = 'issued' and c.issued_at >= m.t_from and c.issued_at < m.t_to) as credited
      from months m
  ), due as (
    select coalesce(sum(i.due_millimes), 0)::bigint as total, count(*) as n,
           -- An invoice of one order has no `due_on`: the comparison is NULL and leaves it out (RV-23).
           coalesce(sum(i.due_millimes) filter (where i.due_on < v_today), 0)::bigint as late, count(*) filter (where i.due_on < v_today) as late_n
      from gestion.invoices i where i.due_millimes > 0
  ), cod as (
    select -- Tomorrow 00:00 (Tunis) as the limit takes every session counted so far; the rule of a payable entry stays the one of 0077.
           (select coalesce(sum(e.collected_millimes), 0)::bigint from gestion.cod_eligible_entries(v_today + 1) e) as to_prepare,
           (select coalesce(sum(k.net_millimes), 0)::bigint from gestion.cod_payouts k where k.status = 'prepared') as to_transfer,
           -- As in `gestion.cod_balance` (0077).
           (select coalesce(sum(e.collected_millimes), 0)::bigint
              from gestion.cash_entries e
              join gestion.cash_sessions s on s.id = e.session_id
              join core.orders o on o.id = e.order_id
             where e.kind = 'cod' and e.collected_millimes > 0 and s.counted_at is null and o.owner_company_id is not null) as with_drivers
  )
  select jsonb_build_object(
    'volumes', jsonb_build_object('orders_created', f.created, 'orders_delivered', f.delivered),
    'revenue', jsonb_build_object(
      'total_millimes', f.invoiced + f.monthly - f.credited, 'order_invoices_millimes', f.invoiced,
      'monthly_billing_millimes', f.monthly, 'credit_notes_millimes', f.credited),
    'previous', jsonb_build_object(
      'month', b.period, 'orders_created', b.created, 'orders_delivered', b.delivered, 'revenue_millimes', b.invoiced + b.monthly - b.credited),
    'receivables', jsonb_build_object(
      'total_millimes', due.total, 'invoices', due.n, 'overdue_millimes', due.late, 'overdue_invoices', due.late_n),
    'cod', jsonb_build_object(
      'to_pay_out_millimes', cod.to_prepare + cod.to_transfer, 'to_prepare_millimes', cod.to_prepare,
      'to_transfer_millimes', cod.to_transfer, 'with_drivers_millimes', cod.with_drivers))
    into v_result
    from figures f cross join figures b cross join due cross join cod
   where f.day = p_month and b.day < p_month;
  return v_result;
end $$;

revoke execute on function gestion.indicators(date, timestamptz) from public;
grant execute on function gestion.indicators(date, timestamptz) to fastgo_app;

-- ---- ownership (at the end of the file) --------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.indicators(date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
