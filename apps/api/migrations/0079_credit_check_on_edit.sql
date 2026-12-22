-- #379 (R211, BO-04, DR06; numbered 0079: 0077 and 0078 are kept for MER9 and MER8): `editOrder` checks the credit of an order on account.
--
-- `editOrder` is open to agent, operations, logistics and admin (DR06). `core.credit_balance` (0074) answered no row to logistics, so
-- `core.account_credit_check` would have told them `contractRequired` for every company. Only the list of roles changes; the route
-- `GET /v1/credit-balance` keeps the roles of DR14 (its guard, x-roles).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_invoice_writer;
set local role fastgo_invoice_writer;
create or replace function core.credit_balance(p_company uuid, p_at timestamptz)
  returns table (credit_limit_millimes bigint, payment_terms_days integer, open_orders_millimes bigint, unbilled_millimes bigint,
                 invoiced_due_millimes bigint, overdue_invoices integer)
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select k.credit_limit_millimes, k.payment_terms_days, o.total, d.total, i.due, i.overdue
    from core.companies co
    left join core.contracts k on k.company_id = co.id and k.status = 'approved'
   cross join lateral (select coalesce(sum(x.total_millimes), 0)::bigint as total from core.orders x
                        where x.owner_company_id = co.id and x.payment_mode = 'account'
                          and x.status not in ('delivered', 'partially_delivered', 'returned', 'canceled', 'lost')) o
   cross join lateral (select coalesce(sum(l.net_millimes + coalesce(l.vat_millimes, 0)), 0)::bigint as total
                         from gestion.invoice_drafts r join gestion.invoice_draft_lines l on l.draft_id = r.id
                        where r.company_id = co.id and r.status = 'open') d
   -- `period is not null`: a monthly invoice (0072). `due_on` is never NULL on one (invoices_monthly).
   cross join lateral (select coalesce(sum(v.due_millimes), 0)::bigint as due,
                              (count(*) filter (where v.due_millimes > 0 and v.due_on < (p_at at time zone 'Africa/Tunis')::date))::integer as overdue
                         from gestion.invoices v where v.company_id = co.id and v.period is not null) i
   where co.id = p_company and co.status = 'active'
     -- A NULL company in the session makes the comparison NULL: the row is dropped (RV-23).
     and (core.app_role() in ('management', 'operations', 'accountant', 'admin', 'agent', 'logistics')
       or (core.app_role() = 'merchant' and core.app_company_id() = p_company))
$$;
reset role;
revoke create on schema core from fastgo_invoice_writer;
