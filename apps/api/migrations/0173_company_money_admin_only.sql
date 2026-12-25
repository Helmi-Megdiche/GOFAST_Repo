-- GH-600 (ruling H5, EX09, EX11): a company's invoices, statements and COD payouts are read by its ADMINS only. A `user` creates, tracks and
-- cancels orders. The service refuses first (src/merchants/company-money.ts); these policies are the second line.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The caller's company when the caller is an active admin member of it NOW (the stored membership, not the session: RV-19, EX12), else NULL.
-- No lock and no exception: a policy calls it, and a NULL matches no row (RV-23).
create function core.app_money_company_id() returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.company_id from core.company_members m join core.accounts a on a.id = m.account_id
   where core.app_role() = 'merchant' and m.company_id = core.app_company_id() and m.account_id = core.app_user_id()
     and m.role = 'admin' and m.removed_at is null and a.status = 'active' and a.role = 'merchant'
$$;

-- 0133's policy, with the merchant arm replaced. The lines, the payments, the issued credit notes and the TTN state of an invoice are read
-- with their invoice, so they follow.
alter policy invoices_select on gestion.invoices
  using ((select core.staff_reads_finance())
         or (company_id is not null and company_id = (select core.app_money_company_id()))
         or (company_id is null and customer_id = (select core.app_user_id())));

-- 0075's policy, the same way. The lines and deductions are read with their payout.
alter policy cod_payouts_select on gestion.cod_payouts
  using (company_id = (select core.app_money_company_id()) or core.actor_has('management', 'operations', 'accountant', 'admin'));

revoke execute on function core.app_money_company_id() from public;
grant execute on function core.app_money_company_id() to fastgo_app;

-- ---- ownership of the definer (at the end of the file) -----------------------------------------------------------------------------
grant create on schema core to fastgo_account_writer;
alter function core.app_money_company_id() owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;
