-- MER3 (PRO-05, R211, T41; numbered 0074: main's highest is 0073): the outstanding balance of a merchant company and the stop of payment on account.
--
-- * R211: payment on account stops while a monthly invoice is unpaid after its `due_on`, and an order on account is refused when the balance plus its
--   total would pass the limit of the approved contract (equal passes). Orders already made are not touched.
-- * The balance is read from what is already there (0004 orders, 0072 drafts and invoices, 0068 contracts): no new table, no stored counter.
-- PROVISIONAL (MER3, cahier silent): what counts in the balance (the three sums below), and late from the day after `due_on` (Africa/Tunis).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The balance of a company, the ONE definition (the read route, the import and the check below). ONE statement, so ONE snapshot: an order that ends
-- moves from the open orders to a draft line, and an issued draft becomes an invoice, each in one commit, so nothing is counted twice or missed.
-- No row for an unknown or closed company, and for a caller who is neither the company's own merchant nor a staff role below (the agent places the
-- phone orders). The limit and the terms are NULL without an approved contract.
create function core.credit_balance(p_company uuid, p_at timestamptz)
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
     and (core.app_role() in ('management', 'operations', 'accountant', 'admin', 'agent')
       or (core.app_role() = 'merchant' and core.app_company_id() = p_company))
$$;

-- The question of the order path: NULL when a payment on account of p_amount is allowed, else the first reason that applies. The lock is per company
-- and held until the commit: two orders at once queue here, and the second reads (a volatile function takes a new snapshot for each statement,
-- READ COMMITTED) what the first wrote, so both cannot pass the limit. A caller who may not read the balance is told `contractRequired`, never NULL.
create function core.account_credit_check(p_company uuid, p_amount bigint, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  b record;
begin
  if p_amount is null or p_at is null then
    raise exception 'p_amount and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('credit:' || p_company::text, 0));
  select * into b from core.credit_balance(p_company, p_at);
  if not found or b.credit_limit_millimes is null then return 'contractRequired'; end if;
  if b.overdue_invoices > 0 then return 'invoiceOverdue'; end if;
  if b.open_orders_millimes + b.unbilled_millimes + b.invoiced_due_millimes + p_amount > b.credit_limit_millimes then
    return 'creditLimitExceeded';
  end if;
  return null;
end $$;

-- The balance reads these; 0063, 0068 and 0072 already give the writer every row and column used.
create index if not exists orders_open_on_account on core.orders (owner_company_id)
  where payment_mode = 'account' and status not in ('delivered', 'partially_delivered', 'returned', 'canceled', 'lost');
create index if not exists invoices_monthly_company on gestion.invoices (company_id) where period is not null;

revoke execute on function core.credit_balance(uuid, timestamptz) from public;
revoke execute on function core.account_credit_check(uuid, bigint, timestamptz) from public;
grant execute on function core.credit_balance(uuid, timestamptz) to fastgo_app;
grant execute on function core.account_credit_check(uuid, bigint, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer;
alter function core.credit_balance(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.account_credit_check(uuid, bigint, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;
