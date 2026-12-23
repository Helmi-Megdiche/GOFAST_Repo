-- RA17 (FIN-02, FIN-03, FIN-07, DR25, screen A19): one function for "late invoice" and one for the receivables.
--
-- * `gestion.invoice_late` (R211): something is still due and today (Africa/Tunis) is after `due_on`. The list filter, the row, the totals, the
--   indicators and `core.customer_overdue` all ask it. `core.credit_balance` (0078) and `gestion.create_cod_payout` (0075) still hold their own
--   copy of the same test: they decide on orders and payouts, and are left as they are here.
-- * `gestion.invoice_receivables`: the figures of the totals and of `gestion.indicators`. SECURITY INVOKER: each caller counts what its RLS shows.
-- * `gestion.indicators` (0102) and `core.customer_overdue` (0095) are replaced to use them; the rest of their bodies is unchanged, and so are
--   their owners and grants.
-- * No new table grant.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- Never NULL: a per-order invoice has no `due_on` and is never late (RV-23). No SET clause, so that it is inlined into the queries.
create function gestion.invoice_late(p_due_millimes bigint, p_due_on date, p_at timestamptz) returns boolean
  language sql stable as $$
  select coalesce(p_due_millimes > 0 and p_due_on < (p_at at time zone 'Africa/Tunis')::date, false)
$$;

-- What is still to pay, and the late part of it.
create function gestion.invoice_receivables(p_at timestamptz)
  returns table (total bigint, invoices bigint, overdue bigint, overdue_invoices bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(sum(i.due_millimes), 0)::bigint, count(*),
         coalesce(sum(i.due_millimes) filter (where gestion.invoice_late(i.due_millimes, i.due_on, p_at)), 0)::bigint,
         count(*) filter (where gestion.invoice_late(i.due_millimes, i.due_on, p_at))
    from gestion.invoices i where i.due_millimes > 0
$$;

-- ---- 0095, the merchant branch asks gestion.invoice_late -----------------------------------------------------------------------------------
create or replace function core.customer_overdue(p_kind text, p_id uuid, p_at timestamptz) returns boolean
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select case when p_kind = 'merchant' then
           exists (select 1 from core.companies c where c.id = p_id and c.status = 'active')
           and exists (select 1 from gestion.invoices v where v.company_id = p_id and v.period is not null
                        and gestion.invoice_late(v.due_millimes, v.due_on, p_at))
         -- the open charge is the cheap test; the balance decides (a fee whose invoice a credit note cleared is not owed)
         else exists (select 1 from core.return_charges r where r.account_id = p_id and r.settled_at is null) and core.return_balance(p_id) > 0
         end
$$;

-- ---- rights ----------------------------------------------------------------------------------------------------------------------------
-- The app reads the list and the totals; fastgo_invoice_writer runs `indicators` and the callers of `customer_overdue`.
revoke execute on function gestion.invoice_late(bigint, date, timestamptz) from public;
grant execute on function gestion.invoice_late(bigint, date, timestamptz) to fastgo_app, fastgo_invoice_writer;
revoke execute on function gestion.invoice_receivables(timestamptz) from public;
grant execute on function gestion.invoice_receivables(timestamptz) to fastgo_app, fastgo_invoice_writer;

-- ---- 0102, its `due` part reads gestion.invoice_receivables (replaced by its owner, at the end of the file) --------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

create or replace function gestion.indicators(p_month date, p_at timestamptz) returns jsonb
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
    select r.total, r.invoices as n, r.overdue as late, r.overdue_invoices as late_n
      from gestion.invoice_receivables(p_at) r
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

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
